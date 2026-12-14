import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { ActorInput } from '../src/actor.ts'
import { deliverBundle } from '../src/delivery.ts'
import { piVersions, runPiActor, verifyPiInstall } from '../src/pi-actor.ts'

const native = {
  skip: process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT
    ? false
    : 'Set HG_CONSOLE_HARNESS_INSTALL_ROOT to the base-harnesses store',
}
const apiKey = 'local-model-fixture-key'
const skill = {
  name: 'sum-report',
  summary: '生成报告',
  markdown: '---\nname: "sum-report"\ndescription: "生成合计报告。"\n---\n\n用 scripts/sum.py 计算总量。\n',
  files: {
    'scripts/sum.py': `from pathlib import Path
import os
assert not Path('/run/model.sock').exists() and not Path('/opt/pi').exists()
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

function reply(res: ServerResponse, n: number, tool?: { name: string; args: object }, output = '已完成。') {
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
  res.end('data: [DONE]\n\n')
}

test('Pi uses native Skill discovery, a private terminal and read-only file inputs', native, async (t) => {
  const calls = [
    { name: 'read', args: { path: '.agents/skills/sum-report/SKILL.md' } },
    { name: 'bash', args: { command: 'python3 .agents/skills/sum-report/scripts/sum.py' } },
    {
      name: 'bash',
      args: { command: 'test $(cat /tmp/sum) = 32 || exit 1; echo PRIVATE_TERMINAL_CONTENT; exit 13' },
    },
  ]
  const { input, activities, requests } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
  const result = await runPiActor({
    ...input,
    skills: [skill],
    files: { inputs: { 'data/input.csv': '7\n25\n' }, outputs: ['sum.txt'] },
  })
  assert.equal(requests.length, 4)
  for (const { path, authorization, payload } of requests) {
    assert.equal(path, '/api/v1/chat/completions')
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
  const project = await mkdtemp('/tmp/hg-pi-verify-')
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
    decision: '重装自检',
    checked: 0,
    passed: 0,
    limitations: [],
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

test('Pi refuses sensitive text in model output or file content', native, async (t) => {
  const { input, activities } = await fixture(t, (res, n) => {
    if (n === 1) reply(res, n, undefined, apiKey)
    else
      reply(
        res,
        n,
        n === 2 ? { name: 'write', args: { path: 'out', content: '<think>private</think>' } } : undefined,
      )
  })
  await assert.rejects(runPiActor(input), /敏感信息/)
  await assert.rejects(runPiActor({ ...input, files: { inputs: {}, outputs: ['out'] } }), /敏感信息/)
  assert.doesNotMatch(JSON.stringify(activities), /local-model-fixture-key|private/)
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
  assert.equal(requests.length, 1)
})
