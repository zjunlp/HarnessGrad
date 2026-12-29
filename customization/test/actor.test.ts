import { checkTrace, failingCommand } from './trace-fixture.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { runActor, type ActorInput } from '../src/actor.ts'
import { UnconfirmedArtifacts } from '../src/unconfirmed-artifacts.ts'
import { readSkill } from '../src/catalog.ts'
import { bubblewrap, installations } from '../src/codex.ts'
import { pinnedLauncher } from './native-fixture.ts'

const native = { skip: process.env.HG_CODEX_BIN ? false : 'Set HG_CODEX_BIN to the native Codex executable' }
const skill = {
  name: 'colour-report',
  markdown: '---\nname: "colour-report"\ndescription: "给报告分配颜色。"\n---\n\n本店的报告颜色是琥珀色。\n',
}
const apiKey = 'local-model-fixture-key'
const prompt = '请按本店规则给报告分配颜色。'

type Request = { path?: string, authorization?: string, payload: string }

async function fixture(t: TestContext, respond: (res: ServerResponse, payload: string) => void) {
  const requests: Request[] = []
  const activities: string[] = []
  const server = createServer(async (req, res) => {
    const payload = await text(req)
    requests.push({ path: req.url, authorization: req.headers.authorization, payload })
    respond(res, payload)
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
    prompt, signal: AbortSignal.timeout(20_000), onActivity: text => activities.push(text),
  }
  return { input, requests, activities }
}

type Command = string | { cmd: string, workdir: string }

function reply(res: ServerResponse, answer: string, cmd?: Command, keepOpen = false, index = 1) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const event = (type: string, fields: object) => {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  }
  const id = cmd ? 'resp_cmd_' + index : 'resp_message'
  const item = cmd ? {
    type: 'function_call', name: 'exec_command', status: 'completed', id: 'fc_' + index,
    call_id: 'call_' + index, arguments: JSON.stringify(typeof cmd === 'string' ? { cmd } : cmd),
  } : {
    type: 'message', role: 'assistant', status: 'completed', id: 'msg_1',
    content: [{ type: 'output_text', text: answer, annotations: [] }],
  }
  event('response.created', { response: { id } })
  event('response.output_item.added', { output_index: 0, item })
  if (!cmd) event('response.output_text.delta', { output_index: 0, content_index: 0, delta: answer })
  event('response.output_item.done', { output_index: 0, item })
  event('response.completed', { response: {
    id, model: 'glm-5.3-flash', status: 'completed', object: 'response', output: [item],
    usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 },
  } })
  if (!keepOpen) res.end()
}

function setEnv(t: TestContext, key: string, value: string) {
  const original = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  })
}

test('invalid names, insecure endpoints and missing sandbox never fall back to host execution', async t => {
  const { input, requests } = await fixture(t, () => assert.fail())
  await assert.rejects(runActor({ ...input, signal: AbortSignal.abort() }), { name: 'AbortError' })
  if (process.platform !== 'linux') return
  setEnv(t, 'HG_CODEX_BIN', '/missing/codex')
  setEnv(t, 'HG_BWRAP_BIN', '/missing/bwrap')
  await assert.rejects(runActor({ ...input, skill: { ...skill, name: '../secret' } }), /技能名称/)
  for (const baseUrl of ['http://example.invalid', 'https://user:pass@example.invalid', 'https://example.invalid/?key=x']) {
    await assert.rejects(runActor({ ...input, model: { ...input.model, baseUrl } }), /答题模型/)
  }
  await assert.rejects(runActor(input), /隔离环境启动失败/)
  assert.equal(requests.length, 0)
})

test('concurrent native Codex runs isolate the same prompt, exposing only the installed Skill', native, async t => {
  setEnv(t, 'HG_ACTOR_SENTINEL', 'secret-on-host')
  const { input, requests, activities } = await fixture(t, (res, payload) => {
    const items = JSON.parse(payload).input as { type: string, output?: string }[]
    const result = items.find(item => item.type === 'function_call_output')
    if (result) return reply(res, result.output?.includes('琥珀色') ? '琥珀色' : '未知')
    const cmd = [
      'test "$HOME" = /home/actor && test ! -d /mnt && test ! -e /run/docker.sock && echo isolated-home',
      'env', 'cat /proc/net/dev',
      `node -e 'require("node:net").connect("/run/model.sock").on("error", e => console.log(e.code)).on("connect", () => process.exit(1))'`,
      'if test -e .agents/skills; then test ! -x .agents/skills/colour-report/SKILL.md && cat .agents/skills/colour-report/SKILL.md; else echo no-skill; fi',
    ].join('\n')
    reply(res, '', cmd)
  })
  input.model.thinkingLevel = 'max'
  const [baseline, candidate] = await Promise.all([runActor(input), runActor({ ...input, skill })])
  const usage = { input: 14, output: 4, reportedRequests: 2, requests: 2 }
  assert.deepEqual(baseline, { output: '未知', skillRead: null, usage })
  // This compound shell script returns the body but does not provide a
  // verifiable single-file read receipt.
  assert.deepEqual(candidate, { output: '琥珀色', skillRead: false, usage })
  assert.equal(requests.length, 4)
  const first = requests.filter(({ payload }) => !payload.includes('function_call_output'))
  assert.equal(first.length, 2)
  assert.equal(first.filter(({ payload }) => payload.includes('给报告分配颜色。') && payload.includes('colour-report')).length, 1)
  assert.equal(first.filter(({ payload }) => payload.includes('SKILL.md')).length, 1)
  for (const { payload } of first) assert.doesNotMatch(payload, /琥珀色/)
  for (const { path, authorization, payload } of requests) {
    assert.equal(path, '/api/v1/responses')
    assert.equal(JSON.parse(payload).reasoning.effort, 'max')
    assert.equal(authorization, 'Bearer ' + apiKey)
    assert.ok(payload.includes(prompt))
    assert.doesNotMatch(payload, /secret-on-host|local-model-fixture-key|hg-actor-|skill-installer/)
    const result = JSON.parse(payload).input.find((item: { type: string }) => item.type === 'function_call_output')
    if (result) {
      assert.match(result.output, /isolated-home/)
      assert.match(result.output, /EPERM/)
      assert.match(result.output, /lo:/)
      assert.match(result.output, /no-skill|琥珀色/)
    }
  }
  assert.ok(activities.some(row => row.includes('答题模型请求 2，等待响应')))
  assert.ok(activities.some(row => row.includes('答题模型请求 1，已开始接收数据')))
  assert.doesNotMatch(activities.join(''), /琥珀色|secret-on-host|EPERM|local-model-fixture-key/)
})

test('metadata alone does not count as a read, explicit native expansion does', native, async t => {
  const { input } = await fixture(t, res => reply(res, '未使用工具'))
  const implicit = await runActor({ ...input, skill })
  const explicit = await runActor({ ...input, skill, prompt: '$colour-report ' + prompt })
  assert.equal(implicit.skillRead, false)
  assert.equal(explicit.skillRead, true)
})

test('model HTTP errors remain diagnosable without response bodies or credentials', native, async t => {
  const { input, requests } = await fixture(t, res => res.writeHead(401).end('sensitive: ' + apiKey))
  await assert.rejects(runActor(input), (error: Error) => {
    assert.match(error.message, /HTTP 401/)
    assert.doesNotMatch(error.message, /sensitive|local-model-fixture-key/)
    return true
  })
  assert.equal(requests.length, 1)
})

test('model redirects do not receive prompts or credentials', native, async t => {
  const { input, requests } = await fixture(t, res => res.writeHead(307, { location: '/other' }).end())
  await assert.rejects(runActor(input), /模型连接/)
  assert.equal(requests.length, 1)
})

test('cancellation reaps the actor and closes any in-flight upstream request', native, async t => {
  const stop = new AbortController()
  const closed = Promise.withResolvers<void>()
  const { input } = await fixture(t, res => {
    res.on('close', () => closed.resolve())
    stop.abort()
  })
  await assert.rejects(runActor({ ...input, signal: AbortSignal.any([input.signal, stop.signal]) }), { name: 'AbortError' })
  await closed.promise
})

test('Codex preserves literal tags and JSON in answer text and rejects the model credential', native, async t => {
  const answers = ['<think>example-tag</think>answer', '{"reasoning_details":"example-field"}']
  let index = 0
  const { input, activities } = await fixture(t, res => reply(res, answers[index++] ?? apiKey))
  for (const answer of answers) assert.equal((await runActor(input)).output, answer)
  await assert.rejects(runActor(input), /敏感信息/)
  assert.doesNotMatch(activities.join(''), /example-tag|example-field|local-model-fixture-key/)
})

test('an already completed response does not depend on transport shutdown order', native, async t => {
  const { input } = await fixture(t, res => reply(res, '终稿', undefined, true))
  assert.equal((await runActor(input)).output, '终稿')
})

test('a completed Codex turn without final text keeps the answer and tool evidence', native, async t => {
  const { input, requests } = await fixture(t, (res, payload) => {
    const usedTool = JSON.parse(payload).input.some((item: { type: string }) => item.type === 'function_call_output')
    reply(res, '', usedTool ? undefined : 'echo internal-result')
  })
  const result = await runActor({ ...input, skills: [] })
  assert.equal(result.output, '')
  assert.equal(result.commands?.[0].exitCode, 0)
  assert.equal(requests.length, 2)
  assert.doesNotMatch(JSON.stringify(result), /internal-result/)
})

test('a Codex connection closed without a completed turn is not an empty submission', native, async t => {
  const { input } = await fixture(t, res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('event: response.created\ndata: {"type":"response.created","response":{"id":"partial"}}\n\n')
  })
  await assert.rejects(runActor(input), /未返回完整答复|连接/)
})

test('a stream interrupted before response.completed cannot supply an answer', native, async t => {
  const { input } = await fixture(t, res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n')
  })
  await assert.rejects(runActor(input), /未返回完整答复|连接/)
})

test('Codex keeps a declared file as unconfirmed when the final stream is interrupted', native, async t => {
  const { input } = await fixture(t, (res, payload) => {
    if (!payload.includes('function_call_output')) return reply(res, '', 'printf 42 > report.txt')
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('event: response.created\ndata: {"type":"response.created","response":{"id":"partial"}}\n\n')
  })
  const traces: import('../src/diagnosis-contract.ts').ExecutionTrace[] = []
  await assert.rejects(runActor({
    ...input, files: { inputs: {}, outputs: ['report.txt'] }, onTrace: trace => traces.push(trace),
  }), error => {
    assert.ok(error instanceof UnconfirmedArtifacts)
    assert.deepEqual(error.files.artifacts, { 'report.txt': '42' })
    assert.ok(!('output' in error))
    return true
  })
  assert.equal(traces[0].capture, 'partial')
  assert.deepEqual(traces[0].usage, { input: 7, output: 2, reportedRequests: 1, requests: 2 })
})

test('reject ambiguous bundles, unsafe attachments and arbitrary binary overrides before acting', async t => {
  if (process.platform !== 'linux') return
  const { input, requests } = await fixture(t, () => assert.fail())
  setEnv(t, 'HG_CODEX_BIN', '/missing/codex')
  setEnv(t, 'HG_HARNESS_INSTALL_ROOT', '/missing/root')
  const full = { ...skill, summary: '颜色' }
  await assert.rejects(runActor({ ...input, skill, skills: [] }), /一组技能/)
  await assert.rejects(runActor({ ...input, skills: [full, full] }), /重复/)
  await assert.rejects(runActor({ ...input, harnessBin: '/unregistered/bin/codex' }), /未安装/)
  for (const name of ['../unsafe', 'scripts/../runner.py', 'references/.env', 'SKILL.md']) {
    await assert.rejects(runActor({ ...input, skills: [{ ...full, files: { [name]: 'fixture' } }] }), /附件/)
  }
  assert.equal(requests.length, 0)
})

test('empty bundle is a clean baseline and exact answer whitespace is preserved', native, async t => {
  const answer = '  0042 A  \n0420 B \n'
  const { input, requests } = await fixture(t, res => reply(res, answer))
  assert.deepEqual(await runActor({ ...input, skills: [] }), {
    output: answer, skillRead: null, skillReads: [], commands: [],
    usage: { input: 7, output: 2, reportedRequests: 1, requests: 1 },
  })
  assert.doesNotMatch(requests[0].payload, /SKILL\.md/)
})

test('a temporary path too long for a relay reports the setting before launch', async t => {
  if (process.platform !== 'linux') return
  const root = await mkdtemp(join(tmpdir(), '临时'.repeat(20)))
  t.after(() => rm(root, { recursive: true, force: true }))
  setEnv(t, 'TMPDIR', root)
  setEnv(t, 'HG_CODEX_BIN', '/missing/codex')
  const { input } = await fixture(t, () => assert.fail())
  await assert.rejects(runActor({ ...input, launcher: '/missing/launcher' }), /TMPDIR/)
  assert.deepEqual(await readdir(root), [])
})

test('Codex uses the configured launcher outside and its own verified helper inside', native, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hg-actor-launcher-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const launcher = root + '/launch'
  await symlink(bubblewrap(process.env.HG_CODEX_BIN!), launcher + '.real')
  await writeFile(launcher, '#!/bin/sh\nprintf used > "$0.used"\nexec "$0.real" "$@"\n', { mode: 0o700 })
  setEnv(t, 'HG_BWRAP_BIN', launcher)
  const { input } = await fixture(t, (res, payload) => {
    if (!payload.includes('function_call_output')) return reply(res, '', 'mkdir -p out && printf done > out/report')
    reply(res, '已提交')
  })
  const result = await runActor({ ...input, files: { inputs: {}, outputs: ['out/report'] } })
  assert.ok((await readdir(root)).includes('launch.used'))
  assert.deepEqual(result.artifacts, { 'out/report': 'done' })
  assert.equal(result.commands?.[0].exitCode, 0)
})

test('selected native Codex reads multiple Skills and runs an isolated Python helper', native, async t => {
  const choices = installations()
  assert.equal(choices[0]?.bin, process.env.HG_CODEX_BIN)
  assert.equal(new Set(choices.map(c => c.version)).size, choices.length)
  const chosen = choices[1] ?? choices[0]
  setEnv(t, 'HG_ACTOR_SENTINEL', 'host-only')
  const host = await mkdtemp(join(tmpdir(), 'hg-private-fixture-'))
  t.after(() => rm(host, { recursive: true, force: true }))
  const skills = [
    { ...skill, summary: '颜色' },
    {
      name: 'sum-reports', summary: '总量',
      markdown: '---\nname: sum-reports\ndescription: 汇总报告数值。\n---\n\n使用 scripts/sum.py 读取参考材料。\n',
      files: {
        'references/data/rows.csv': 'label,number\n红,5\n蓝,4\n',
        'scripts/rows.json': '[5, 4]',
        'lib/rows.py': 'values = [5, 4]',
        'scripts/rows.mjs': 'export const values = [5, 4]',
        'scripts/sum.py': `#!/usr/bin/python3
import csv, errno, os, socket, stat, sys
from pathlib import Path
assert sys.argv[1] == 'private-argument'
assert os.environ['CODEX_VERSION'] == '${chosen.version}'
assert 'HG_ACTOR_SENTINEL' not in os.environ
assert not Path('/mnt').exists()
for family, address in [(socket.AF_UNIX, '/run/model.sock'), (socket.AF_INET, ('127.0.0.1', 7240))]:
    try:
        socket.socket(family).connect(address)
    except OSError as error:
        assert error.errno in [errno.EPERM, errno.EACCES, errno.ECONNREFUSED]
    else:
        raise RuntimeError('unexpected socket access')
host = Path(${JSON.stringify(host)})
assert not host.exists()
scratch = Path('/tmp') / host.name
scratch.mkdir()
(scratch / 'sandbox-only').write_text('isolated')
root = Path(__file__).parent.parent
data = root / 'references/data/rows.csv'
for file in (root / 'SKILL.md', data, root / 'scripts/rows.json', root / 'lib/rows.py', root / 'scripts/rows.mjs', Path(__file__)):
    assert stat.S_IMODE(file.stat().st_mode) == (0o500 if file == Path(__file__) else 0o400)
    assert os.statvfs(file).f_flag & os.ST_RDONLY
with data.open(encoding='utf-8') as f:
    print('private-output', sum(int(r['number']) for r in csv.DictReader(f)))
`,
      },
    },
  ]
  const commands = [
    'cat .agents/skills/colour-report/SKILL.md .agents/skills/sum-reports/SKILL.md',
    '/usr/bin/python3 .agents/skills/sum-reports/scripts/sum.py private-argument',
    "python3 -c 'import sys; print(\"private-inline\"); sys.exit(7)'",
  ]
  const { input, requests, activities } = await fixture(t, (res, payload) => {
    const items = JSON.parse(payload).input as { type: string, output?: string }[]
    const outputs = items.filter(item => item.type === 'function_call_output')
    if (outputs.length < commands.length) return reply(res, '', commands[outputs.length], false, outputs.length + 1)
    reply(res, outputs[1].output?.includes('private-output 9') ? '琥珀色 9' : '执行失败')
  })
  const result = await runActor({
    ...input, skills, harnessBin: chosen.bin, harnessVersion: chosen.version,
    launcher: pinnedLauncher(t, 'codex', chosen.version),
  })
  assert.deepEqual(await readdir(host), [])
  assert.equal(result.output, '琥珀色 9')
  assert.equal(result.skillRead, true)
  assert.deepEqual(result.skillReads, ['colour-report', 'sum-reports'])
  assert.deepEqual(result.executions, [
    { kind: 'python', component: 'sum-reports', entry: 'scripts/sum.py', status: 'succeeded' },
  ])
  assert.deepEqual(result.commands, [
    { command: 'cat', exitCode: 0 },
    { command: 'python3 sum-reports/scripts/sum.py', exitCode: 0 },
    { command: 'python3', exitCode: 7 },
  ])
  assert.doesNotMatch(JSON.stringify([result, activities]), /private-|host-only|local-model-fixture-key/)
  assert.doesNotMatch(requests[0].payload, /scripts\/sum\.py|private-|琥珀色/)
  for (const { payload } of requests) assert.doesNotMatch(payload, /host-only|local-model-fixture-key/)
})

test('the catalog water-level helper can process a private scratch CSV', native, async t => {
  const script = 'scripts/inspect_levels.py'
  setEnv(t, 'HG_CUSTOMIZATION_CATALOG_DIR', import.meta.dirname + '/../examples/catalog')
  const water = readSkill('harnessgrad/ocean-water-level-qc@0.1.0')
  const commands = [
    'cat .agents/skills/ocean-water-level-qc/SKILL.md',
    "printf 'observed_at,water_level\\n2026-01-01T00:00Z,1\\n2026-01-01T01:00Z,\\n' > observations.csv",
    'python3 .agents/skills/ocean-water-level-qc/scripts/inspect_levels.py observations.csv --time-column observed_at --level-column water_level',
  ]
  const { input } = await fixture(t, (res, payload) => {
    const items = JSON.parse(payload).input as { type: string, output?: string }[]
    const outputs = items.filter(item => item.type === 'function_call_output')
    if (outputs.length < commands.length) return reply(res, '', commands[outputs.length], false, outputs.length + 1)
    reply(res, /"missing_level":\s*\[\s*2\s*\]/.test(outputs[2].output ?? '') ? '第 2 条缺测' : '未读到数据')
  })
  const result = await runActor({ ...input, skills: [water], prompt: '检查示例水位记录。' })
  assert.equal(result.output, '第 2 条缺测')
  assert.deepEqual(result.skillReads, [water.name])
  assert.deepEqual(result.commands?.at(-1), { command: 'python3 ocean-water-level-qc/' + script, exitCode: 0 })
})

async function observeCommands(t: TestContext, commands: Command[]) {
  const { input, activities } = await fixture(t, (res, payload) => {
    const items = JSON.parse(payload).input as { type: string }[]
    const index = items.filter(item => item.type === 'function_call_output').length
    if (index < commands.length) return reply(res, '', commands[index], false, index + 1)
    reply(res, '完成')
  })
  const result = await runActor({
    ...input, prompt: '测试参数为 private-prompt-value，请勿输出。',
    skills: [{
      ...skill, summary: '颜色',
      files: { 'scripts/check.py': 'print("private-script-output")\n' },
    }],
  })
  assert.doesNotMatch(JSON.stringify([activities, result]), /private-|prompt-value|local-model-fixture-key/)
  return { labels: result.commands?.map(item => item.command), activities, result }
}

const relative = '.agents/skills/colour-report/scripts/check.py'
const helper = '/work/' + relative

test('Codex executes installed Node modules and rejects relative lookalikes outside the project root', native, async t => {
  const entry = 'scripts/check.mjs'
  const path = '.agents/skills/' + skill.name + '/' + entry
  const commands: Command[] = [
    'node ' + path + ' private-argument',
    './' + path + ' private-argument',
    `python3 - <<'PY'
from pathlib import Path
path = Path('nested/${path}')
path.parent.mkdir(parents=True)
path.write_text('console.log("private-decoy")')
PY`,
    { cmd: 'node ' + path, workdir: '/work/nested' },
  ]
  const { input, requests, activities } = await fixture(t, (res, payload) => {
    const index = JSON.parse(payload).input.filter((item: { type: string }) => item.type === 'function_call_output').length
    reply(res, '完成', commands[index], false, index + 1)
  })
  const files = { [entry]: '#!/usr/bin/env node\nimport { answer } from "./data.mjs"; console.log("private-result", answer)', 'scripts/data.mjs': 'export const answer = 42' }
  const result = await runActor({ ...input, skills: [{ ...skill, summary: '颜色', files }] })
  assert.match(requests[1].payload, /private-result 42/)
  assert.match(requests[4].payload, /private-decoy/)
  const invocation = { kind: 'node', component: skill.name, entry, status: 'succeeded' }
  assert.deepEqual(result.executions, [invocation, invocation])
  assert.deepEqual(result.commands?.at(-1), { command: 'node', exitCode: 0 })
  assert.doesNotMatch(JSON.stringify([activities, result]), /private-|local-model-fixture-key/)
})

test('Codex distinguishes a direct script using stdin from a read and inline Python', native, async t => {
  const { result } = await observeCommands(t, [
    'cat .agents/skills/colour-report/SKILL.md',
    'cat ' + helper,
    `python3 - <<'PY'\nprint("python3 ${helper}")\nPY`,
    `python3 ${relative} private-argument <<'JSON'\n{"value": "private-stdin"}\nJSON\n`,
  ])
  assert.deepEqual(result.skillReads, ['colour-report'])
  assert.deepEqual(result.executions, [
    { kind: 'python', component: 'colour-report', entry: 'scripts/check.py', status: 'succeeded' },
  ])
  assert.deepEqual(result.commands?.at(-1), { command: 'python3 colour-report/scripts/check.py', exitCode: 0 })
})

test('Codex cannot attribute a same-named script in another workdir to an installed component', native, async t => {
  const { activities, result } = await observeCommands(t, [
    `python3 - <<'PY'
from pathlib import Path
path = Path('nested/${relative}')
path.parent.mkdir(parents=True)
path.write_text('print("private-decoy")')
PY`,
    { cmd: `python3 ${relative} <<'DATA'\nprivate-input\nDATA`, workdir: '/work/nested' },
  ])
  assert.deepEqual(result.commands?.at(-1), { command: 'python3', exitCode: 0 })
  assert.equal(result.executions, undefined)
  assert.doesNotMatch(activities.join(''), /check\.py/)
})

test('only the direct Python script operand is public, never the prompt or arguments', native, async t => {
  const { labels, activities } = await observeCommands(t, [
    'python3 -u ' + helper + ' --input private-prompt-value',
    'python3 "' + helper + '" --value=private-argument',
    '/bin/python3 ./.agents/skills/colour-report/scripts/check.py private-argument',
  ])
  const label = 'python3 colour-report/scripts/check.py'
  assert.deepEqual(labels, [label, label, label])
  assert.equal(activities.filter(text => text.includes(label)).length, 3)
})

test('reading or mentioning a script cannot count as running it', native, async t => {
  const { labels, activities } = await observeCommands(t, [
    'echo python3 ' + helper,
    'cat ' + helper,
    'python3 -c "print(123)" ' + helper,
    "python3 -c 'print(\"" + helper + "\")'",
    'python3 ' + helper + '.other',
    'python3 /tmp' + helper,
    'python3 ' + helper.replace('colour-report', 'other-colour-report'),
    'python3 ' + helper + ' && echo private-argument',
  ])
  assert.deepEqual(labels, ['shell', 'cat', 'python3', 'python3', 'python3', 'python3', 'python3', 'shell'])
  assert.doesNotMatch(activities.join(''), /check\.py/)
})

test('Codex records the failed tool even when the task finishes', native, async t => {
  const { input } = await fixture(t, (res, payload) =>
    reply(res, '已完成。', payload.includes('function_call_output') ? undefined : failingCommand))
  await checkTrace(input, 'codex', runActor)
})
