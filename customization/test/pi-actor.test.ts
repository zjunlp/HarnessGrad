import { checkTrace, failingCommand } from './trace-fixture.ts'
import assert from 'node:assert/strict'
import { nativeFixture, pinnedLauncher } from './native-fixture.ts'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Skill } from '../contract.ts'
import { projectInstructions } from '../src/project-instructions.ts'
import type { ActorInput } from '../src/actor.ts'
import { deliverBundle } from '../src/delivery.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { piVersions, runPiActor, verifyPiInstall } from '../src/pi-actor.ts'
import { ActorUnavailable } from '../src/trial-failure.ts'
import { UnconfirmedArtifacts } from '../src/unconfirmed-artifacts.ts'

const native = nativeFixture('pi')
const apiKey = 'local-model-fixture-key'
const skill = {
  name: 'sum-report',
  summary: '生成报告',
  markdown: '---\nname: "sum-report"\ndescription: "生成合计报告。"\n---\n\n用 scripts/sum.py 计算总量。\n',
  files: {
    'scripts/sum.py': `from pathlib import Path
import os
assert not Path('/run/model.sock').exists() and not Path('/opt/pi').exists()
assert not os.getenv('HG_HARNESS_INSTALL_ROOT')
assert not os.getenv('HG_CONSOLE_HARNESS_INSTALL_ROOT')
for path in ('data/input.csv', __file__):
    assert not os.access(path, os.W_OK)
total = sum(map(int,Path('data/input.csv').read_text().splitlines()))
Path('sum.txt').write_text(f'合计 {total}')
Path('/tmp/sum').write_text(str(total))
print(f'计算完成 {total}')
`,
  },
}

type Request = { path?: string; authorization?: string; payload: string }

async function fixture(t: TestContext, respond: (res: ServerResponse, n: number) => void) {
  const requests: Request[] = []
  const activities: string[] = []
  const server = createServer(async (req, res) => {
    const payload = await text(req)
    const index = requests.push({ path: req.url, authorization: req.headers.authorization, payload })
    respond(res, index)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const input: ActorInput = {
    model: { model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1:' + address.port + '/api/v1/', apiKey },
    prompt: '按本店规则输出报告。',
    signal: AbortSignal.timeout(20_000),
    onActivity: (text) => activities.push(text),
  }
  return { input, requests, activities }
}

function reply(res: ServerResponse, n: number, tool?: { name: string; args: object }, output = '已完成。', reportUsage = false) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function push(delta: object, finish_reason: string | null = null) {
    const chunk = {
      id: 'req' + n,
      object: 'chat.completion.chunk',
      model: 'glm-5.3-flash',
      created: 123,
      choices: [{ index: 0, delta, finish_reason }],
    }
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
  }
  push({ role: 'assistant', reasoning_content: 'private-thinking-' + n })
  if (tool) {
    push({
      tool_calls: [
        {
          index: 0,
          id: 'tc' + n,
          type: 'function',
          function: { name: tool.name, arguments: JSON.stringify(tool.args) },
        },
      ],
    })
    push({}, 'tool_calls')
  } else {
    push({ content: output })
    push({}, 'stop')
  }
  if (reportUsage)
    res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }) + '\n\n')
  res.end('data: [DONE]\n\n')
}

test('Pi uses native Skill discovery, a private terminal and read-only file inputs', native, async (t) => {
  const calls = [
    { name: 'read', args: { path: '.agents/skills/sum-report/SKILL.md' } },
    { name: 'bash', args: { command: '/usr/bin/python3 .agents/skills/sum-report/scripts/sum.py' } },
    {
      name: 'bash',
      args: { command: 'test $(cat /tmp/sum) = 32 || exit 1; echo PRIVATE_TERMINAL_CONTENT; exit 13' },
    },
  ]
  const { input, activities, requests } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
  const result = await runPiActor({
    ...input,
    model: { ...input.model, thinkingLevel: 'low' },
    skills: [skill],
    files: { inputs: { 'data/input.csv': '7\n25\n' }, outputs: ['sum.txt'] },
  })
  assert.equal(requests.length, 4)
  for (const { path, authorization, payload } of requests) {
    assert.equal(path, '/api/v1/chat/completions')
    assert.equal(JSON.parse(payload).reasoning_effort, 'low')
    assert.equal(authorization, 'Bearer ' + apiKey)
    assert.ok(!payload.includes(apiKey))
  }
  const first = JSON.parse(requests[0].payload)
  assert.equal(first.model, 'glm-5.3-flash')
  assert.equal(first.thinking.type, 'enabled')
  assert.match(first.messages[0].content, /\.agents\/skills\/sum-report\/SKILL\.md/)
  assert.doesNotMatch(requests[0].payload, /计算总量/)
  assert.match(requests[1].payload, /计算总量/)
  assert.equal(JSON.parse(requests[1].payload).messages.at(-2).reasoning_content, 'private-thinking-1')
  assert.match(JSON.parse(requests[2].payload).messages.at(-1).content, /计算完成 32/)
  assert.deepEqual(result, {
    output: '已完成。',
    skillRead: true,
    skillReads: ['sum-report'],
    executions: [{ kind: 'python', component: 'sum-report', entry: 'scripts/sum.py', status: 'succeeded' }],
    commands: [
      { command: 'python3 sum-report/scripts/sum.py', exitCode: 0 },
      { command: 'shell', exitCode: 13 },
    ],
    artifacts: { 'sum.txt': '合计 32' },
  })
  assert.doesNotMatch(
    JSON.stringify([activities, result]),
    /private-thinking|PRIVATE_TERMINAL_CONTENT|local-model-fixture-key/,
  )
})

test('Pi file tools and bash share only task scratch and can deliver without a prose answer', native, async (t) => {
  const calls = [
    { name: 'write', args: { path: '/tmp/rows', content: 'A,42' } },
    {
      name: 'bash',
      args: {
        command: [
          'test ! -e /scratch/runtime && test ! -e /run/model.sock && test ! -e "$HOME/.pi"',
          'mkdir -p reports',
          'cat /tmp/rows > reports/data.csv',
          'printf scratch-only > /tmp/receipt',
        ].join(' && '),
      },
    },
    { name: 'read', args: { path: '/tmp/receipt' } },
  ]
  const { input, requests, activities } = await fixture(t, (res, n) => {
    const fresh = { name: 'bash', args: { command: 'test ! -e /tmp/rows && test ! -e /tmp/receipt && echo clean' } }
    reply(res, n, n === 5 ? fresh : calls[n - 1], '')
  })
  const result = await runPiActor({ ...input, files: { inputs: {}, outputs: ['reports/data.csv'] } })
  assert.equal(result.output, '')
  assert.deepEqual(result.artifacts, { 'reports/data.csv': 'A,42' })
  assert.equal(result.extraArtifactCount ?? 0, 0)
  assert.equal(result.commands?.[0].exitCode, 0)
  assert.equal(JSON.parse(requests[3].payload).messages.at(-1).content.trim(), 'scratch-only')
  assert.doesNotMatch(JSON.stringify([activities, result]), /scratch-only|\/tmp\/rows|\/tmp\/receipt/)
  const textOnly = await runPiActor(input)
  assert.equal(textOnly.output, '')
  assert.equal(textOnly.commands?.[0].exitCode, 0)
  assert.doesNotMatch(JSON.stringify(textOnly), /private-thinking|clean/)
  assert.equal(JSON.parse(requests[5].payload).messages.at(-1).content.trim(), 'clean')
})

test('Pi records direct Node module executions separately from reads and checks', native, async (t) => {
  const path = '.agents/skills/sum-report/scripts/'
  const calls = [
    { name: 'read', args: { path: path + 'check.mjs' } },
    { name: 'bash', args: { command: 'node --check ' + path + 'check.mjs' } },
    { name: 'bash', args: { command: 'node ' + path + 'check.mjs private-argument' } },
    { name: 'bash', args: { command: '/bin/node /work/' + path + 'fail.cjs' } },
  ]
  const { input, activities, requests } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
  const files = {
    'scripts/check.mjs': 'import { answer } from "./data.mjs"; console.log("private-result", answer)',
    'scripts/data.mjs': 'export const answer = 42',
    'scripts/fail.cjs': 'process.exit(17)',
  }
  const result = await runPiActor({ ...input, skills: [{ ...skill, files }] })
  assert.match(requests[3].payload, /private-result 42/)
  assert.deepEqual(result.executions, [
    { kind: 'node', component: skill.name, entry: 'scripts/check.mjs', status: 'succeeded' },
    { kind: 'node', component: skill.name, entry: 'scripts/fail.cjs', status: 'failed' },
  ])
  assert.doesNotMatch(JSON.stringify([activities, result]), /private-|local-model-fixture-key/)
})

test('Pi reports a script consuming stdin independently of Skill reads', native, async (t) => {
  const path = '.agents/skills/sum-report/scripts/sum.py'
  const calls = [
    { name: 'read', args: { path } },
    { name: 'bash', args: { command: `python3 ${path} <<'JSON'\n{"value": "private-stdin"}\nJSON` } },
  ]
  const { input, activities } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
  const script = 'import json, sys\nassert json.load(sys.stdin)["value"] == "private-stdin"\nprint("private-output")'
  const result = await runPiActor({ ...input, skills: [{ ...skill, files: { 'scripts/sum.py': script } }] })
  assert.deepEqual(result.skillReads, [])
  assert.deepEqual(result.executions, [
    { kind: 'python', component: 'sum-report', entry: 'scripts/sum.py', status: 'succeeded' },
  ])
  assert.doesNotMatch(JSON.stringify([activities, result]), /private-|local-model-fixture-key|json\.load/)
})

test(
  'Pi distinguishes a baseline, metadata discovery and explicit native Skill expansion',
  native,
  async (t) => {
    const { input, requests } = await fixture(t, (res, n) => reply(res, n))
    const baseline = await runPiActor(input)
    assert.equal(baseline.skillRead, null)
    assert.deepEqual(baseline.skillReads, [])
    assert.doesNotMatch(requests[0].payload, /sum-report/)
    const discovery = await runPiActor({ ...input, skill })
    assert.equal(discovery.skillRead, false)
    assert.match(requests[1].payload, /sum-report/)
    assert.doesNotMatch(requests[1].payload, /计算总量/)
    const explicit = await runPiActor({ ...input, skill, prompt: '/skill:sum-report 请输出报告' })
    assert.deepEqual(explicit.skillReads, ['sum-report'])
    assert.match(requests[2].payload, /计算总量/)
  },
)

test('Pi verifies freshly installed project Skills without a provider or a task', native, async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'hg-pi-verify-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const { version, bin } = piVersions()[0]
  const folder = join(project, '.agents/skills', skill.name)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'SKILL.md'), skill.markdown)
  const options = { name: skill.name, project, version, harnessBin: bin, signal: AbortSignal.timeout(20_000) }
  await verifyPiInstall(options)
  const also = {
    ...skill,
    name: 'daily-report',
    markdown: skill.markdown.replace('sum-report', 'daily-report'),
  }
  const archive = await deliverBundle([skill, also], version, options.signal, verifyPiInstall, {
    harness: 'pi',
    harnessBin: bin,
  })
  assert.ok(archive.length > 0)
  await assert.rejects(
    verifyPiInstall({ ...options, names: [skill.name, 'absent'] }),
    /重装后的技能与清单不符/,
  )
  await assert.rejects(verifyPiInstall({ ...options, harnessBin: '/bin/sh' }), /未安装/)
  await assert.rejects(verifyPiInstall({ ...options, version: 'not-installed' }), /未安装/)
})

test('Pi refuses invalid model URLs before creating a workspace', async (t) => {
  const { input, requests, activities } = await fixture(t, () => assert.fail())
  for (const baseUrl of [
    'http://example.org',
    'https://secret@localhost/',
    'https://localhost/?token=sensitive',
  ]) {
    await assert.rejects(runPiActor({ ...input, model: { ...input.model, baseUrl } }), /答题模型地址/)
  }
  assert.deepEqual([requests, activities], [[], []])
})

test('Pi rejects an unsafe output path before exposing it', native, async (t) => {
  const { input } = await fixture(t, (res, n) =>
    reply(
      res,
      n,
      n === 1
        ? { name: 'bash', args: { command: `python3 -c "import os; os.symlink('/proc/self/status','out')"` } }
        : undefined,
    ),
  )
  await assert.rejects(runPiActor({ ...input, files: { inputs: {}, outputs: ['out'] } }), /交付文件不安全/)
})

test('Pi exports only requested artifacts and the count of other files', native, async (t) => {
  const { input, activities } = await fixture(t, (res, n) =>
    reply(res, n, n === 1 ? {
      name: 'bash',
      args: { command: "echo done > out; echo '<think>sensitive-work</think>' > hidden" },
    } : undefined),
  )
  const result = await runPiActor({ ...input, files: { inputs: {}, outputs: ['out'] } })
  assert.deepEqual(result.artifacts, { out: 'done\n' })
  assert.equal(result.extraArtifactCount, 1)
  assert.doesNotMatch(JSON.stringify([activities, result]), /hidden|sensitive-work/)
})

test('Pi refuses credentials in model output or file content', native, async (t) => {
  const { input, activities } = await fixture(t, (res, n) => {
    if (n === 1) reply(res, n, undefined, apiKey)
    else
      reply(
        res,
        n,
        n === 2 ? { name: 'write', args: { path: 'out', content: 'sk-synthetic-secret-12345' } } : undefined,
      )
  })
  await assert.rejects(runPiActor(input), /敏感信息/)
  await assert.rejects(runPiActor({ ...input, files: { inputs: {}, outputs: ['out'] } }), /敏感信息/)
  assert.doesNotMatch(JSON.stringify(activities), /local-model-fixture-key|synthetic-secret|private-thinking/)
})

test('Pi preserves literal tags and JSON and keeps provider reasoning out of the answer', native, async (t) => {
  const content = '<think>example</think>'
  const output = '{"reasoning_content":"example"}'
  const { input, activities } = await fixture(t, (res, n) =>
    reply(res, n, n === 1 ? { name: 'write', args: { path: 'out', content } } : undefined, output))
  const result = await runPiActor({ ...input, files: { inputs: {}, outputs: ['out'] } })
  assert.equal(result.output, output)
  assert.deepEqual(result.artifacts, { out: content })
  assert.doesNotMatch(JSON.stringify([result, activities]), /private-thinking-/)
})

test('Pi does not silently substitute a different version when a pinned runtime disappears', native, async (t) => {
  const { input, requests } = await fixture(t, (res) => res.writeHead(500).end())
  await assert.rejects(
    runPiActor({ ...input, harnessBin: piVersions()[0].bin, harnessVersion: 'not-installed' }),
    ActorUnavailable,
  )
  assert.equal(requests.length, 0)
})

test('Pi discards upstream error details and makes a single attempt', native, async (t) => {
  const { input, requests, activities } = await fixture(t, (res) =>
    res.writeHead(401).end('sensitive provider error'),
  )
  await assert.rejects(runPiActor(input), { message: '答题模型接口返回 HTTP 401，请检查模型配置。' })
  assert.equal(requests.length, 1)
  assert.doesNotMatch(JSON.stringify(activities), /sensitive|local-model-fixture-key/)
})

test('Pi cancellation closes the host relay and propagates the original abort', native, async (t) => {
  const cancel = new AbortController()
  const closed = Promise.withResolvers<void>()
  const reason = new Error('取消试用')
  const { input, requests } = await fixture(t, (res) => {
    res.once('close', () => closed.resolve())
    cancel.abort(reason)
  })
  await assert.rejects(
    runPiActor({ ...input, signal: AbortSignal.any([cancel.signal, input.signal]) }),
    (err) => err === reason,
  )
  await closed.promise
  await assert.rejects(runPiActor({ ...input, signal: cancel.signal }), (err) => err === reason)
  assert.equal(requests.length, 1)
})

test('Pi does not follow model endpoint redirects', native, async (t) => {
  const { input, requests } = await fixture(t, (res) => res.writeHead(307, { Location: '/redirected' }).end())
  await assert.rejects(runPiActor(input), /答题模型连接中断/)
  assert.equal(requests.length, 1)
})

test('a normal Pi stop without final text yields an empty submission', native, async (t) => {
  const { input, requests } = await fixture(t, (res, n) => reply(res, n, undefined, ''))
  assert.deepEqual(await runPiActor(input), { output: '', commands: [], skillRead: null, skillReads: [] })
  assert.equal(requests.length, 1)
})

test('a Pi connection closed before a stop is not an empty submission', native, async (t) => {
  const { input } = await fixture(t, (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: [DONE]\n\n')
  })
  await assert.rejects(runPiActor(input), /未返回完整答复/)
})

test('Pi preserves a safe unconfirmed file after a write followed by an interrupted stream', native, async t => {
  const { input } = await fixture(t, (res, n) => {
    if (n === 1) return reply(res, n, { name: 'write', args: { path: 'report.txt', content: '42' } })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: [DONE]\n\n')
  })
  await assert.rejects(runPiActor({ ...input, files: { inputs: {}, outputs: ['report.txt'] } }), error => {
    assert.ok(error instanceof UnconfirmedArtifacts)
    assert.deepEqual(error.files.artifacts, { 'report.txt': '42' })
    assert.ok(!('output' in error))
    return true
  })
})

test('Pi does not accept an incomplete answer stream', native, async (t) => {
  const { input, requests } = await fixture(t, (res) => {
    const chunk = {
      id: 'truncated',
      object: 'chat.completion.chunk',
      model: 'glm-5.3-flash',
      created: 123,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'halfway' }, finish_reason: null }],
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify(chunk) + '\n\n')
  })
  await assert.rejects(runPiActor(input), /未返回完整答复/)
  await assert.rejects(
    runPiActor({ ...input, files: { inputs: {}, outputs: ['report'] } }),
    /未返回完整答复/,
  )
  assert.equal(requests.length, 2)
})

function component(name: string, kind: 'instruction' | 'reference' | 'template', body: string): Skill {
  const entry = kind === 'reference' ? 'references/rules.md' : 'assets/form.txt'
  const guide = kind === 'instruction' ? body : '请使用 ' + entry + '。\n' + body
  return {
    name,
    kind,
    summary: '票据处理',
    markdown: '---\nname: ' + name + '\ndescription: 处理票据。\n---\n\n' + guide + '\n',
    ...(kind !== 'instruction' && { entry, files: { [entry]: body + '\n' } }),
  }
}

test(
  'Pi loads all project instructions natively in the first system message and keeps AGENTS.md read-only',
  native,
  async (t) => {
    const instructions = [
      component('routing-guide', 'instruction', '退货送至文星仓，\n补寄送至星柳仓。'),
      component('exception-guide', 'instruction', '复核时使用 B-52。'),
    ]
    const assembled = projectInstructions(instructions)!
    const { input, requests, activities } = await fixture(t, (res, n) =>
      reply(
        res,
        n,
        n === 1
          ? {
              name: 'bash',
              args: {
                command: 'test -r /work/AGENTS.md && test ! -w /work/AGENTS.md && echo done > summary.txt',
              },
            }
          : undefined,
      ),
    )
    const result = await runPiActor({
      ...input,
      skills: instructions,
      files: { inputs: {}, outputs: ['summary.txt'] },
    })
    const [system, user] = JSON.parse(requests[0].payload).messages
    assert.equal(system.role, 'system')
    assert.ok(system.content.includes('<project_instructions path="/work/AGENTS.md">\n' + assembled))
    assert.match(system.content, /\.agents\/skills\/routing-guide\/SKILL\.md/)
    assert.doesNotMatch(JSON.stringify(user), /文星仓|B-52/)
    assert.equal(result.skillRead, true)
    assert.deepEqual(result.skillReads, ['routing-guide', 'exception-guide'])
    assert.equal(result.commands?.[0].exitCode, 0)
    assert.deepEqual(result.artifacts, { 'summary.txt': 'done\n' })
    assert.equal(result.extraArtifactCount ?? 0, 0)
    assert.equal(activities.filter((message) => message.includes('AGENTS.md')).length, 2)
    assert.doesNotMatch(JSON.stringify(activities), /文星仓|B-52/)
  },
)

test(
  'Pi attributes resource use to the matching tool result, even when files and prompts share the same text',
  native,
  async (t) => {
    const contents = '保留编号的前导零。\n处理地点 17 号仓。'
    const reference = component('report-guide', 'reference', contents)
    const template = component('report-form', 'template', contents)
    const unused = component('copy-form', 'template', contents)
    const calls = [
      { name: 'read', args: { path: '.agents/skills/copy-form/SKILL.md' } },
      { name: 'read', args: { path: '.agents/skills/copy-form/assets/form.txt', limit: 1 } },
      { name: 'read', args: { path: '/work/.agents/skills/report-guide/references/rules.md' } },
      { name: 'bash', args: { command: "cat './.agents/skills/report-form/assets/form.txt'" } },
    ]
    const { input, requests, activities } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
    const result = await runPiActor({ ...input, skills: [reference, template, unused], prompt: contents })
    assert.equal(requests.length, 5)
    assert.equal(result.skillRead, true)
    assert.deepEqual(result.skillReads, ['report-guide', 'report-form'])
    assert.ok(activities.some((message) => message.includes('答题模型请求 1，等待响应')))
    assert.ok(activities.some((message) => message.includes('答题模型请求 1，已开始接收数据')))
    assert.ok(activities.some((message) => message.includes('report-guide/references/rules.md')))
    assert.ok(activities.some((message) => message.includes('report-form/assets/form.txt')))
    assert.doesNotMatch(JSON.stringify(activities), /copy-form|前导零|17 号仓/)
  },
)

test('Pi counts only complete single-resource head, tail and sed reads', native, async (t) => {
  const commands = ['head -n 20', 'tail', "sed -n '1,2p'", 'head -n1', 'cat']
  const skills = commands.map((_, i) => component('guide-' + i, 'reference', '相同内容\n第二行'))
  const calls = commands.map((cmd, i) => ({
    name: 'bash',
    args: { command: cmd + ' .agents/skills/' + skills[i].name + '/' + skills[i].entry + (i === 4 ? ' | cat' : '') },
  }))
  const { input } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
  const result = await runPiActor({ ...input, skills })
  assert.deepEqual(result.skillReads, ['guide-0', 'guide-1', 'guide-2'])
})

test('Pi does not count resource metadata or user-supplied file text as a read', native, async (t) => {
  const contents = '示例标记 2026-HG-MATCH'
  const template = component('receipt-form', 'template', contents)
  const { input } = await fixture(t, (res, n) => reply(res, n))
  const replyOnly = await runPiActor({
    ...input,
    prompt: '/skill:receipt-form ' + contents,
    skills: [template],
  })
  assert.equal(replyOnly.skillRead, false)
  assert.deepEqual(replyOnly.skillReads, [])
})

test(
  'Pi installation checks require exact AGENTS.md bytes and removal leaves no instructions',
  native,
  async (t) => {
    const instruction = component('project-rule', 'instruction', '按白名单处理标记。')
    const project = await mkdtemp(join(tmpdir(), 'hg-pi-instructions-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const folder = join(project, '.agents/skills', instruction.name)
    const path = join(project, 'AGENTS.md')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'SKILL.md'), instruction.markdown)
    const options = {
      project,
      name: instruction.name,
      skills: [instruction],
      signal: AbortSignal.timeout(20_000),
    }
    await assert.rejects(verifyPiInstall(options), /AGENTS\.md/)
    await writeFile(path, 'unexpected')
    await assert.rejects(verifyPiInstall(options), /AGENTS\.md/)
    await writeFile(path, projectInstructions([instruction])!)
    await verifyPiInstall(options)
    await rm(folder, { recursive: true })
    await assert.rejects(verifyPiInstall.verifyRemoved(options), /AGENTS\.md/)
    await rm(path)
    await verifyPiInstall.verifyRemoved(options)
  },
)

test('Pi refuses a Codex-only MCP component before any model request', async (t) => {
  const { input, requests, activities } = await fixture(t, () => assert.fail())
  const mcp: Skill = { ...skill, kind: 'mcp', entry: 'scripts/sum.py', runtime: { harness: 'codex' } }
  await assert.rejects(runPiActor({ ...input, skills: [mcp] }), /MCP|Codex/i)
  assert.deepEqual([requests, activities], [[], []])
})

const script = 'scripts/server.py'
const service: Skill = {
  name: 'case-tool', kind: 'mcp', summary: '大写', entry: script,
  markdown: '---\nname: case-tool\ndescription: Convert text to uppercase.\n---\n\nUse the native service.\n',
  files: {
    [script]: mcpScript('case-tool', 'Convert text to uppercase.', `def handle(text):
    import os, socket
    from pathlib import Path
    from convert import upper
    if text == "bad":
        raise ValueError("private-detail")
    assert not any(Path(p).exists() for p in ["/proc", "/home", "/run", "/bin/bash", "/opt/pi", "input.txt"])
    assert not (set(os.environ) - {"LANG", "LC_CTYPE", "PWD"})
    assert os.statvfs(__file__).f_flag & os.ST_RDONLY
    assert list(Path(".agents/skills").iterdir()) == [Path(".agents/skills/case-tool")]
    try:
        with socket.socket():
            raise AssertionError("socket creation allowed")
    except PermissionError:
        pass
    return "isolated:" + upper(text)`),
    'scripts/convert.py': 'def upper(text):\n    return text.upper()\n',
  },
}
const runTool = 'mcp__hg_case_tool__run'

test('Pi lists, calls and removes a private native MCP service alongside its ordinary tools', native, async (t) => {
  const calls = [
    { name: runTool, args: { input: 'private-argument' } },
    { name: 'read', args: { path: '.agents/skills/sum-report/SKILL.md' } },
    { name: 'bash', args: { command: 'cat input.txt > result.txt' } },
  ]
  const { input, requests, activities } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
  const { version, bin } = piVersions()[0]
  const launcher = pinnedLauncher(t, 'pi', version)
  const checks: string[] = []
  await deliverBundle([service, skill], version, input.signal, verifyPiInstall, {
    harness: 'pi', harnessBin: bin,
    checkedLauncher: () => launcher,
    onCheck: (step, status) => checks.push(step + '-' + status),
    async smoke(skills) {
      const files = { inputs: { 'input.txt': 'report' }, outputs: ['result.txt'] }
      const result = await runPiActor({ ...input, harnessBin: bin, harnessVersion: version, launcher, skills, files })
      assert.deepEqual(result.skillReads, [skill.name])
      assert.deepEqual(result.executions, [{ kind: 'mcp', component: service.name, entry: 'run', status: 'succeeded' }])
      assert.deepEqual(result.artifacts, { 'result.txt': 'report' })
      assert.doesNotMatch(JSON.stringify([activities, result]), /private-|PRIVATE-|isolated:|local-model-fixture-key/)
      return { status: 'pass', reason: '核对调用记录和交付文件' }
    },
  })
  assert.deepEqual(checks, ['install-pass', 'smoke-pass', 'remove-pass'])
  assert.equal(requests.length, 4)
  const first = JSON.parse(requests[0].payload)
  assert.deepEqual(first.tools.map((tool: { function: { name: string } }) => tool.function.name).sort(),
    ['bash', 'edit', runTool, 'read', 'write'])
  assert.doesNotMatch(requests[0].payload, /local-model-fixture-key|bwrap|def handle/)
  assert.match(JSON.parse(requests[1].payload).messages.at(-1).content, /isolated:PRIVATE-ARGUMENT/)
})

test('Pi records MCP documentation reads separately from invented calls and server errors', native, async (t) => {
  const calls = [
    { name: 'read', args: { path: '.agents/skills/case-tool/SKILL.md' } },
    { name: 'mcp__hg_case_tool__invented', args: {} },
    { name: runTool, args: { input: 'bad' } },
  ]
  const { input, requests, activities } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
  const result = await runPiActor({ ...input, prompt: '/skill:case-tool check', skills: [service] })
  assert.match(requests[1].payload, /Use the native service/)
  assert.match(JSON.parse(requests[3].payload).messages.at(-1).content, /could not process/)
  assert.equal(result.skillRead, true)
  assert.deepEqual(result.skillReads, [service.name])
  assert.deepEqual(result.executions, [{ kind: 'mcp', component: service.name, entry: 'run', status: 'failed' }])
  assert.doesNotMatch(JSON.stringify([activities, result]), /private-|成功调用|invented/)
})

test('Pi blocks a missing service before contacting the model', native, async (t) => {
  const { input, requests } = await fixture(t, () => assert.fail())
  const broken = { ...service, files: { [script]: 'raise RuntimeError("private-detail")' } }
  await assert.rejects(runPiActor({ ...input, skills: [broken] }), /MCP.*tools\/list/)
  assert.deepEqual(requests, [])
})

test('Pi reinstalls an instruction and a template, runs them together and verifies removal', native, async (t) => {
  const rule = component('ticket-rule', 'instruction', '按照金卡规则处理换货。')
  const form = component('ticket-form', 'template', '单号 {{id}} 换货标记 {{mark}}')
  const { input, requests } = await fixture(t, (res, n) =>
    reply(res, n, n === 1 ? { name: 'read', args: { path: '.agents/skills/ticket-form/assets/form.txt' } } : undefined),
  )
  const { version, bin } = piVersions()[0]
  const checks: string[] = []
  await deliverBundle([rule, form], version, input.signal, verifyPiInstall, {
    harness: 'pi',
    harnessBin: bin,
    onCheck: (step, status) => checks.push(step + '-' + status),
    async smoke(skills) {
      const answer = await runPiActor({ ...input, harnessBin: bin, skills })
      const used = answer.skillReads?.join(',') === 'ticket-rule,ticket-form'
      return { status: used ? 'pass' : 'fail', reason: '检查项目指令和模板的读取记录' }
    },
  })
  assert.equal(requests.length, 2)
  assert.deepEqual(checks, ['install-pass', 'smoke-pass', 'remove-pass'])
})

test('Pi records the failed tool even when the task finishes', native, async t => {
  const { input } = await fixture(t, (res, n) =>
    reply(res, n, n === 1 ? { name: 'bash', args: { command: failingCommand } } : undefined, '已完成。', true))
  await checkTrace(input, 'pi', runPiActor)
})
