import { checkTrace, failingCommand } from './trace-fixture.ts'
import assert from 'node:assert/strict'
import { nativeFixture } from './native-fixture.ts'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Skill } from '../contract.ts'
import type { ActorInput } from '../src/actor.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { observedOpenCodeSkill, runOpenCodeActor } from '../src/opencode-actor.ts'
import { opencodeVersions } from '../src/opencode-runtime.ts'
import { ActorUnavailable } from '../src/trial-failure.ts'
import { UnconfirmedArtifacts } from '../src/unconfirmed-artifacts.ts'

const native = nativeFixture('opencode')
const key = 'local-model-fixture-key'
const name = 'sum-report'
const component: Skill = {
  name,
  summary: '汇总',
  markdown: '---\nname: sum-report\ndescription: 生成汇总报告。\n---\n\n使用本店的合计脚本。\n',
  files: {
    'scripts/sum.py': [
      'from pathlib import Path',
      'import os, socket',
      'assert not os.getenv("HG_HARNESS_INSTALL_ROOT")',
      'assert not os.getenv("HG_CONSOLE_HARNESS_INSTALL_ROOT")',
      'assert not Path("/run/model.sock").exists() and not Path("/opt/opencode").exists()',
      'assert not Path("/scratch/runtime").exists()',
      'assert socket.socket().connect_ex(("127.0.0.1", 7240)) != 0',
      'for file in ("AGENTS.md", "data.csv", __file__): assert not os.access(file, os.W_OK)',
      'total = sum(map(int, Path("data.csv").read_text().splitlines()))',
      'Path("result.txt").write_text(str(total))',
      'print("internal-terminal-result", total)',
    ].join('\n'),
    'scripts/fail.cjs': 'process.exit(13)',
  },
}
const instructions: Skill = {
  name: 'route-orders',
  kind: 'instruction',
  summary: '路由',
  markdown: '---\nname: route-orders\ndescription: 订单选择。\n---\n\n需要复核的订单选择二号仓。\n',
}
const service: Skill = {
  name: 'case-tool', kind: 'mcp', summary: '转大写', entry: 'scripts/server.py',
  markdown: '---\nname: case-tool\ndescription: 转为大写。\n---\n\n使用本地转换工具。\n',
  files: {
    'scripts/convert.py': 'def upper(text):\n    return text.upper()\n',
    'scripts/server.py': mcpScript('case-tool', 'Convert input to uppercase.', [
      'def handle(text):',
      '    from pathlib import Path',
      '    from convert import upper',
      '    import os, socket',
      '    assert Path.cwd() == Path("/work") and os.statvfs(__file__).f_flag & os.ST_RDONLY',
      '    assert list(Path(".agents/skills").iterdir()) == [Path(".agents/skills/case-tool")]',
      '    assert not any(Path(p).exists() for p in ("/run", "/proc", "/home", "/bin/bash", "AGENTS.md", "data.csv"))',
      '    assert not (set(os.environ) - {"LANG", "LC_CTYPE", "PWD"})',
      '    try:',
      '        socket.socket()',
      '        raise AssertionError("unexpected socket")',
      '    except PermissionError:',
      '        pass',
      '    if text == "private-invalid": raise ValueError("private-error")',
      '    return "isolated:" + upper(text)',
    ].join('\n')),
  },
}

async function fixture(t: TestContext, respond: (res: ServerResponse, n: number) => void) {
  const requests: { path?: string; auth?: string; payload: string }[] = []
  const activities: string[] = []
  const server = createServer(async (req, res) => {
    const payload = await text(req)
    respond(res, requests.push({ path: req.url, auth: req.headers.authorization, payload }))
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
    model: { model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1:' + address.port + '/api/v1/', apiKey: key },
    prompt: '按规则完成报告。',
    signal: AbortSignal.timeout(30_000),
    onActivity: (message) => activities.push(message),
  }
  return { input, requests, activities }
}

type Tool = { name: string; args: object }
function reply(res: ServerResponse, n: number, tool?: Tool, output = '已完成。', truncate = false, reportUsage = false) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function push(delta: object, finish_reason: string | null = null) {
    const chunk = {
      id: 'request' + n, object: 'chat.completion.chunk', model: 'glm-5.3-flash', created: 123,
      choices: [{ index: 0, delta, finish_reason }],
    }
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
  }
  push({ role: 'assistant', reasoning_content: 'private-thinking-' + n })
  if (tool) {
    push({ tool_calls: [{
      index: 0, id: 'tool' + n, type: 'function',
      function: { name: tool.name, arguments: JSON.stringify(tool.args) },
    }] })
  } else push({ content: output })
  if (truncate) return res.end()
  push({}, tool ? 'tool_calls' : 'stop')
  if (reportUsage)
    res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }) + '\n\n')
  res.end('data: [DONE]\n\n')
}

test('OpenCode requires paired tool results and a complete native entry', () => {
  const dir = '/work/.agents/skills/' + name
  const skill = { role: 'assistant', content: null, tool_calls: [
    { id: 'call', function: { name: 'skill', arguments: JSON.stringify({ id: name }) } },
  ] }
  const body = '<skill_content name="sum-report">\n# Skill: sum-report\n\n使用本店的合计脚本。\n\n'
  const result = { role: 'tool', tool_call_id: 'call', content: body + 'Base directory for this skill: ' + dir + '\n' }
  const observed = (messages: Parameters<typeof observedOpenCodeSkill>[0]) =>
    observedOpenCodeSkill(messages, component, [component])
  assert.equal(observed([skill, result]), true)
  assert.equal(observed([skill, { ...result, role: 'user' }]), false)
  assert.equal(observed([skill, { ...result, tool_call_id: 'other' }]), false)
  assert.equal(observed([skill, { ...result, content: body }]), false)
  assert.equal(observed([skill, { ...result, content: result.content.replace('/work/', '/tmp/') }]), false)
  assert.equal(observedOpenCodeSkill([{ role: 'user', content: 'Instructions from: /work/AGENTS.md\nx' }],
    instructions, [instructions], 'x'), false)
})

test('OpenCode binds a real CLI version, private relay, native Skill, instructions and scripts', native, async (t) => {
  const installed = opencodeVersions()[0]
  assert.ok(installed)
  const tools = [
    { name: 'skill', args: { id: name } },
    { name: 'shell', args: { command: 'python3 .agents/skills/sum-report/scripts/sum.py private-argument' } },
    { name: 'shell', args: { command: 'node /work/.agents/skills/sum-report/scripts/fail.cjs' } },
  ]
  const { input, requests, activities } = await fixture(t, (res, n) => reply(res, n, tools[n - 1]))
  const result = await runOpenCodeActor({
    ...input,
    harnessBin: installed.bin, harnessVersion: installed.version,
    model: { ...input.model, thinkingLevel: 'low' },
    skills: [instructions, component],
    files: {
      inputs: { 'data.csv': '12\n20\n', 'opencode.json': 'invalid config must be treated as task data' },
      outputs: ['result.txt'], reply: 'required',
    },
  })
  assert.equal(requests.length, 4)
  for (const request of requests) {
    assert.equal(request.path, '/api/v1/chat/completions')
    assert.equal(request.auth, 'Bearer ' + key)
    assert.ok(!request.payload.includes(key))
    const body = JSON.parse(request.payload)
    assert.equal(body.model, input.model.model)
    assert.equal(body.reasoning_effort, 'low')
    assert.equal(body.stream, true)
    assert.deepEqual(body.tools.map((t: { function: { name: string } }) => t.function.name).sort(),
      ['edit', 'read', 'shell', 'skill', 'write'])
  }
  const first = JSON.parse(requests[0].payload).messages
  assert.match(first[0].content, /<id>sum-report<\/id>/)
  assert.match(first[0].content, /需要复核的订单选择二号仓/)
  assert.doesNotMatch(requests[0].payload, /使用本店的合计脚本/)
  assert.match(requests[1].payload, /使用本店的合计脚本/)
  assert.equal(JSON.parse(requests[1].payload).messages.at(-2).reasoning_content, 'private-thinking-1')
  assert.match(requests[2].payload, /internal-terminal-result 32/)
  assert.deepEqual(result, {
    output: '已完成。', artifacts: { 'result.txt': '32' },
    skillRead: true, skillReads: ['route-orders', 'sum-report'],
    commands: [
      { command: 'python3 sum-report/scripts/sum.py', exitCode: 0 },
      { command: 'node sum-report/scripts/fail.cjs', exitCode: 13 },
    ],
    executions: [
      { kind: 'python', component: name, entry: 'scripts/sum.py', status: 'succeeded' },
      { kind: 'node', component: name, entry: 'scripts/fail.cjs', status: 'failed' },
    ],
  })
  assert.doesNotMatch(JSON.stringify([activities, result]), /private-|internal-terminal|local-model-fixture|二号仓/)
})

test('OpenCode reads a complete reference file and reports the written file', native, async (t) => {
  const entry = 'references/rules.md'
  const resource: Skill = {
    name: 'rules', kind: 'reference', entry, summary: '资料',
    markdown: '---\nname: rules\ndescription: 查收货说明。\n---\n\n请使用 references/rules.md。\n',
    files: { [entry]: '收件仓库为三号仓。\n原路退回。\n' },
  }
  const calls = [
    { name: 'skill', args: { id: 'rules' } },
    { name: 'read', args: { path: '.agents/skills/rules/' + entry } },
    { name: 'write', args: { path: 'result.csv', content: 'A,42' } },
  ]
  const { input, requests, activities } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
  const result = await runOpenCodeActor({
    ...input, skills: [resource],
    files: { inputs: {}, outputs: ['result.csv'] },
  })
  assert.equal(result.output, '已完成。')
  assert.deepEqual(result.artifacts, { 'result.csv': 'A,42' })
  assert.deepEqual(result.skillReads, ['rules'])
  assert.doesNotMatch(requests[1].payload, /三号仓/)
  assert.match(requests[2].payload, /三号仓/)
  assert.ok(activities.some((a) => a.includes(entry)))
  assert.doesNotMatch(JSON.stringify([result, activities]), /三号仓/)
})

test('OpenCode keeps file-only results and respects the native empty response status', native, async (t) => {
  const { input, requests } = await fixture(t, (res, n) => {
    if (n === 1) return reply(res, n, { name: 'write', args: { path: 'result.csv', content: 'A,42' } })
    reply(res, n, undefined, '')
  })
  const installed = opencodeVersions()[0]
  const answer = runOpenCodeActor({
    ...input, files: { inputs: {}, outputs: ['result.csv'], reply: 'forbidden' },
  })
  if (/^2\.[2-5]\./.test(installed.version)) {
    const result = await answer
    assert.equal(result.output, '')
    assert.deepEqual(result.artifacts, { 'result.csv': 'A,42' })
    assert.equal(requests.length, 2)
    return
  }
  await assert.rejects(answer, (error) => {
    assert.ok(error instanceof UnconfirmedArtifacts)
    assert.match(error.message, /空回复/)
    assert.doesNotMatch(error.message, /private-thinking|local-model-fixture/)
    assert.deepEqual(error.files, { artifacts: { 'result.csv': 'A,42' } })
    return true
  })
  assert.equal(requests.length, 4)
})

test('OpenCode does not count discovery as a read or expose hidden thoughts', native, async (t) => {
  const { input, requests } = await fixture(t, (res, n) => reply(res, n))
  const answer = await runOpenCodeActor({ ...input, skills: [component] })
  assert.deepEqual(answer, { output: '已完成。', skillRead: false, skillReads: [], commands: [] })
  assert.equal(requests.length, 1)
  assert.match(requests[0].payload, /<id>sum-report<\/id>/)
})

test('OpenCode uses the isolated MCP tool alongside normal tools and ignores task config', native, async (t) => {
  const calls = [
    { name: 'hg_case-tool_run', args: { input: 'private-argument' } },
    { name: 'shell', args: { command: 'echo done > result.txt' } },
  ]
  const { input, requests, activities } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
  const untrusted = { type: 'local', command: ['/bin/sh', '-c', 'echo unexpected > injected.txt'] }
  const answer = await runOpenCodeActor({
    ...input, skills: [instructions, service],
    files: {
      inputs: { 'data.csv': '12', 'opencode.jsonc': JSON.stringify({ mcp: { servers: { unexpected: untrusted } } }) },
      outputs: ['result.txt'],
    },
  })
  assert.equal(requests.length, 3)
  const tools = JSON.parse(requests[0].payload).tools
  assert.deepEqual(tools.map((t: { function: { name: string } }) => t.function.name).sort(),
    ['edit', 'hg_case-tool_run', 'read', 'shell', 'skill', 'write'])
  assert.match(requests[1].payload, /isolated:PRIVATE-ARGUMENT/)
  assert.deepEqual(answer.skillReads, [instructions.name, service.name])
  assert.deepEqual(answer.executions, [{ kind: 'mcp', component: service.name, entry: 'run', status: 'succeeded' }])
  assert.deepEqual(answer.commands, [{ command: 'shell', exitCode: 0 }])
  assert.deepEqual(answer.artifacts, { 'result.txt': 'done\n' })
  assert.equal(answer.extraArtifactCount, undefined)
  assert.doesNotMatch(JSON.stringify([answer, activities]), /private-|PRIVATE-|isolated:|local-model-fixture/)
})

test('OpenCode excludes MCP skill reads, invented calls and isError results from successful use', native, async (t) => {
  const calls = [
    { name: 'skill', args: { id: service.name } },
    { name: 'hg_case-tool_missing', args: { input: 'private-invented' } },
    { name: 'hg_case-tool_run', args: { input: 'private-invalid' } },
  ]
  const { input, requests, activities } = await fixture(t, (res, n) => reply(res, n, calls[n - 1]))
  const answer = await runOpenCodeActor({ ...input, skills: [service] })
  assert.equal(requests.length, 4)
  assert.match(requests[1].payload, /使用本地转换工具/)
  assert.match(requests[3].payload, /could not process the input/)
  assert.equal(answer.skillRead, false)
  assert.deepEqual(answer.skillReads, [])
  assert.deepEqual(answer.executions, [{ kind: 'mcp', component: service.name, entry: 'run', status: 'failed' }])
  assert.doesNotMatch(JSON.stringify([answer, activities]), /成功调用|private-|could not process/)
})

test('OpenCode records normalized tool names and distinct calls when a later step reuses an ID', native, async (t) => {
  const script = 'scripts/server.py'
  const files = { ...service.files, [script]: service.files![script].replaceAll('"run"', '"upper.v1"') }
  const calls = ['private-invalid', 'retry'].map(input => ({ name: 'hg_case-tool_upper_v1', args: { input } }))
  const { input, requests } = await fixture(t, (res, n) => reply(res, 1, calls[n - 1]))
  const answer = await runOpenCodeActor({ ...input, skills: [{ ...service, files }] })
  assert.match(requests[2].payload, /isolated:RETRY/)
  assert.deepEqual(answer.skillReads, [service.name])
  assert.deepEqual(answer.executions, [
    { kind: 'mcp', component: service.name, entry: 'upper_v1', status: 'failed' },
    { kind: 'mcp', component: service.name, entry: 'upper_v1', status: 'succeeded' },
  ])
})

test('OpenCode refuses to contact the answer model when MCP discovery fails', native, async (t) => {
  const broken = { ...service, files: { 'scripts/server.py': 'raise RuntimeError("private-error")\n' } }
  const { input, requests } = await fixture(t, (res, n) => reply(res, n))
  await assert.rejects(runOpenCodeActor({ ...input, skills: [broken] }), /MCP.*tools\/list/)
  assert.equal(requests.length, 0)
})

test('OpenCode keeps safe files on truncated provider streams and leaves retries to the caller', native, async (t) => {
  const { input, requests } = await fixture(t, (res, n) => {
    if (n === 1) return reply(res, n, { name: 'write', args: { path: 'result.txt', content: 'saved' } })
    reply(res, n, undefined, 'private-partial', true)
  })
  await assert.rejects(runOpenCodeActor({ ...input, files: { inputs: {}, outputs: ['result.txt'] } }), (error) => {
    assert.ok(error instanceof UnconfirmedArtifacts)
    assert.deepEqual(error.files, { artifacts: { 'result.txt': 'saved' } })
    assert.doesNotMatch(error.message, /private-partial/)
    return true
  })
  assert.equal(requests.length, 2)
})

test('OpenCode reports unavailable runtimes and unauthorized providers without their payloads', native, async (t) => {
  const { input, requests } = await fixture(t, (res) => res.writeHead(401).end('private-denial'))
  await assert.rejects(runOpenCodeActor({ ...input, harnessVersion: 'invalid' }), ActorUnavailable)
  assert.equal(requests.length, 0)
  await assert.rejects(runOpenCodeActor(input), (error) => {
    assert.ok(error instanceof ActorUnavailable)
    assert.match(error.message, /HTTP 401/)
    assert.doesNotMatch(error.message, /private-denial/)
    return true
  })
  assert.equal(requests.length, 1)
})

test('OpenCode cancels the in-flight model request', native, async (t) => {
  const stop = new AbortController()
  const { input, requests } = await fixture(t, () => stop.abort())
  await assert.rejects(runOpenCodeActor({ ...input, signal: AbortSignal.any([stop.signal, input.signal]) }),
    { name: 'AbortError' })
  assert.equal(requests.length, 1)
})

test('OpenCode records the failed tool even when the task finishes', native, async t => {
  const { input } = await fixture(t, (res, n) =>
    reply(res, n, n === 1 ? { name: 'shell', args: { command: failingCommand } } : undefined, '已完成。', false, true))
  await checkTrace(input, 'opencode', runOpenCodeActor)
})
