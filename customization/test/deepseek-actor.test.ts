import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { ActorInput } from '../src/actor.ts'
import { runDeepSeekActor } from '../src/deepseek-actor.ts'
import { answerCommands } from '../src/answer-commands.ts'
import { observedTools } from '../src/field/observed-tools.ts'
import type { ExecutionTrace } from '../src/diagnosis-contract.ts'
import type { ActorWire } from '../src/harness.ts'
import { UnconfirmedArtifacts } from '../src/unconfirmed-artifacts.ts'
import { nativeFixture } from './native-fixture.ts'

const native = nativeFixture('deepseek-harness')
const apiKey = 'host-only-key-never-forward'
const skill = {
  name: 'sum-report', summary: '生成报告',
  markdown: '---\nname: sum-report\ndescription: 生成合计报告。\n---\n\n用 scripts/sum.py 计算总量。\n',
  files: {
    'scripts/sum.py': `from pathlib import Path
import os
assert not Path('/run/model.sock').exists() and not Path('/opt/deepseek-harness').exists()
assert not Path('/run/deepseek-policy.mjs').exists() and not Path('/home/actor/.dsh').exists()
assert not os.getenv('DSH_ACTOR_KEY') and not os.getenv('HG_HARNESS_INSTALL_ROOT')
assert not os.access('input.csv', os.W_OK) and not os.access(__file__, os.W_OK)
total = sum(map(int, Path('input.csv').read_text().splitlines()))
Path('sum.txt').write_text(f'合计 {total}')
print('private output', total)
print('[exit code: 31]')
`,
  },
}
const rules = {
  name: 'report-rules', kind: 'instruction' as const, summary: '输出格式',
  markdown: '---\nname: report-rules\ndescription: 控制输出格式。\n---\n\n只输出总数。\n',
}

type Call = { name: string; args: object }

function chat(res: ServerResponse, model: string, id: string, call?: Call) {
  const delta = call
    ? { reasoning_content: 'private-thinking', tool_calls: [{ type: 'function', index: 0, id,
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
    : { content: '已处理。' }
  const chunk = {
    id, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: call ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
  }
  res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
}

function responses(res: ServerResponse, model: string, id: string, call?: Call) {
  function emit(type: string, data: object) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  }
  const item = call ? {
    id: 'fc_' + id, type: 'function_call', call_id: id, name: call.name,
    arguments: JSON.stringify(call.args), status: 'completed',
  } : {
    id: 'msg_' + id, type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: '已处理。', annotations: [] }],
  }
  emit('response.created', { response: { id, model } })
  emit('response.output_item.added', { output_index: 0, item: { ...item, ...(call ? { arguments: '' } : { content: [] }) } })
  if (call) emit('response.function_call_arguments.delta', { output_index: 0, delta: item.arguments })
  else {
    emit('response.content_part.added', { output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
    emit('response.output_text.delta', { output_index: 0, content_index: 0, delta: '已处理。' })
  }
  emit('response.output_item.done', { output_index: 0, item })
  emit('response.completed', { response: {
    id, model, status: 'completed', object: 'response', output: [item],
    usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 },
  } })
  res.end()
}

async function fixture(t: TestContext, calls: Call[], wireApi?: ActorWire, finalResponse?: (res: ServerResponse) => void) {
  const requests: { path?: string; auth?: string; payload: string }[] = []
  const activities: string[] = []
  const traces: ExecutionTrace[] = []
  const server = createServer(async (req, res) => {
    const body = await json(req) as { model: string }
    const index = requests.push({ path: req.url, auth: req.headers.authorization, payload: JSON.stringify(body) })
    if (finalResponse && index > calls.length) return finalResponse(res)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const reply = wireApi === 'openai-responses' ? responses : chat
    reply(res, body.model, 'call_' + index, calls[index - 1])
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const input: ActorInput = {
    prompt: '请按规则输出报告。', signal: AbortSignal.timeout(40_000),
    model: { model: 'org/qwen3.5-27b:local', baseUrl: 'http://127.0.0.1:' + address.port + '/api/v1/', apiKey, wireApi },
    onActivity: text => activities.push(text),
    onTrace: trace => traces.push(trace),
  }
  return { input, requests, activities, traces }
}

for (const wire of [undefined, 'openai-responses'] as const) {
  test('DSH runs a native Skill and a private terminal with ' + (wire ?? 'default Chat'), native, async t => {
    const { input, requests, activities, traces } = await fixture(t, [
      { name: 'skill', args: { name: skill.name } },
      { name: 'bash', args: { description: '生成报告', command: 'python3 .agents/skills/sum-report/scripts/sum.py' } },
      { name: 'bash', args: { description: '检查错误', command: 'exit 13' } },
    ], wire)
    if (wire) input.model = { ...input.model, model: 'gpt-5.4', thinkingLevel: 'high' }
    const at = Date.now()
    const answer = await runDeepSeekActor({
      ...input, skills: [rules, skill], files: { inputs: { 'input.csv': '21\n34\n' }, outputs: ['sum.txt'] },
    })
    const endedAt = Date.now()
    assert.equal(requests.length, 4)
    for (const { path, payload, auth } of requests) {
      assert.equal(path, wire ? '/api/v1/responses' : '/api/v1/chat/completions')
      assert.equal(auth, 'Bearer ' + apiKey)
      assert.doesNotMatch(payload, /host-only-key|hg-deepseek-harness-answer-/)
      const body = JSON.parse(payload)
      assert.equal(body.model, input.model.model)
      if (wire) {
        assert.equal(body.store, false)
        assert.equal(body.reasoning.effort, 'high')
      }
      assert.deepEqual(body.tools.map((tool: { function?: { name: string }; name?: string }) =>
        wire ? tool.name : tool.function?.name).sort(), ['bash', 'edit', 'read', 'skill', 'write'])
    }
    assert.match(requests[0].payload, /只输出总数/)
    assert.match(requests[0].payload, /生成合计报告/)
    assert.doesNotMatch(requests[0].payload, /计算总量/)
    assert.match(requests[1].payload, /计算总量/)
    assert.match(requests[2].payload, /private output 55/)
    assert.equal(answer.output, '已处理。')
    assert.deepEqual(answer.skillReads, ['report-rules', 'sum-report'])
    assert.deepEqual(answer.artifacts, { 'sum.txt': '合计 55' })
    assert.deepEqual(answer.usage, { input: 28, output: 8, requests: 4, reportedRequests: 4 })
    assert.deepEqual(answer.commands, [
      { command: 'python3 sum-report/scripts/sum.py', exitCode: 0 },
      { command: 'shell', exitCode: 13 },
    ])
    assert.deepEqual(answer.executions, [
      { kind: 'python', component: 'sum-report', entry: 'scripts/sum.py', status: 'succeeded' },
    ])
    assert.equal(traces[0].source, 'deepseek-harness')
    assert.equal(traces[0].capture, 'complete')
    const projection = observedTools({ at, endedAt, trace: traces[0], status: 'completed' },
      { ...answer, durationMs: endedAt - at }, [rules, skill], 'deepseek-harness')
    assert.equal(projection.calls[1].entry, 'scripts/sum.py')
    assert.equal(projection.calls[1].status, 'succeeded')
    assert.ok(Number.isSafeInteger(projection.calls[1].observedMs))
    assert.doesNotMatch(JSON.stringify(projection), /private|command|host-only-key|计算总量|exit 13/)
    assert.deepEqual(traces[0].calls.map(c => [c.kind, c.status]), [
      ['skill', 'succeeded'], ['python', 'succeeded'], ['shell', 'failed'],
    ])
    assert.doesNotMatch(JSON.stringify([activities, answer, traces]), /host-only-key|private output|private-thinking|计算总量|exit 13/)
  })
}

test('DSH shares task scratch across terminal calls and starts each call in the work directory', native, async t => {
  const script = `import shutil
from pathlib import Path
assert all(shutil.which(name) for name in ${JSON.stringify(answerCommands)})
assert Path.cwd() == Path('/work')
Path('/tmp/rows').write_text(Path('input.csv').read_text())`
  const { input } = await fixture(t, [
    { name: 'write', args: { file_path: '/tmp/prepare.py', content: script } },
    { name: 'bash', args: { description: '读取输入', command: 'python3 /tmp/prepare.py && cd /tmp' } },
    { name: 'bash', args: { description: '写入报告', command: 'mkdir out && cat /tmp/rows > out/report.csv' } },
  ])
  const answer = await runDeepSeekActor({
    ...input, files: { inputs: { 'input.csv': 'A,42' }, outputs: ['out/report.csv'] },
  })
  assert.deepEqual(answer.artifacts, { 'out/report.csv': 'A,42' })
  assert.equal(answer.extraArtifactCount ?? 0, 0)
  assert.deepEqual(answer.commands?.map(c => c.exitCode), [0, 0])
})

test('DSH distinguishes catalog-only discovery, explicit /name and a full native read', native, async t => {
  const { input, requests } = await fixture(t, [])
  const baseline = await runDeepSeekActor(input)
  assert.equal(baseline.skillRead, null)
  assert.doesNotMatch(requests[0].payload, /sum-report/)
  const discovery = await runDeepSeekActor({ ...input, skills: [skill] })
  assert.deepEqual(discovery.skillReads, [])
  assert.match(requests[1].payload, /sum-report/)
  assert.doesNotMatch(requests[1].payload, /计算总量/)
  const named = await runDeepSeekActor({ ...input, skills: [skill], prompt: '/sum-report 请帮我汇总。' })
  assert.deepEqual(named.skillReads, [skill.name])
  assert.equal(requests.length, 3)
  const file_path = '.agents/skills/sum-report/SKILL.md'
  const read = await fixture(t, [{ name: 'read', args: { file_path } }])
  const loaded = await runDeepSeekActor({ ...read.input, skills: [skill] })
  assert.deepEqual(loaded.skillReads, [skill.name])
})

test('DSH cannot read the model patch or escalate its terminal permissions', native, async t => {
  const command = 'echo not-permitted > leaked.txt'
  const { input, requests, traces } = await fixture(t, [
    { name: 'read', args: { file_path: '/run/model.yml' } },
    { name: 'bash', args: { command, description: 'check', sandbox_permissions: 'danger-full-access', justification: 'test' } },
    { name: 'write', args: { file_path: 'report.txt', content: '已完成' } },
  ])
  const result = await runDeepSeekActor({
    ...input, files: { inputs: {}, outputs: ['report.txt', 'leaked.txt'] },
  })
  assert.equal(requests.length, 4)
  assert.doesNotMatch(requests[1].payload, /DSH_ACTOR_KEY|local-bridge/)
  assert.deepEqual(result.artifacts, { 'report.txt': '已完成' })
  assert.deepEqual(traces[0].calls.map(c => [c.kind, c.status]), [
    ['read', 'failed'], ['shell', 'failed'], ['write', 'succeeded'],
  ])
})

test('DSH preserves DeepSeek reasoning across Chat tool calls without publishing it', native, async t => {
  const { input, requests, activities, traces } = await fixture(t, [{ name: 'skill', args: { name: skill.name } }])
  const model = { ...input.model, model: 'deepseek-flash', thinkingLevel: 'high' as const }
  const answer = await runDeepSeekActor({ ...input, model, skills: [skill] })
  const body = JSON.parse(requests[1].payload)
  assert.deepEqual(body.thinking, { type: 'enabled' })
  assert.equal(body.reasoning_effort, 'high')
  assert.equal(body.messages.at(-2).reasoning_content, 'private-thinking')
  assert.doesNotMatch(JSON.stringify([activities, answer, traces]), /private-thinking/)
})

test('DSH treats a token-limited answer as incomplete and keeps safe declared files separately', native, async t => {
  const { input, requests, activities, traces } = await fixture(t, [
    { name: 'write', args: { file_path: 'report.txt', content: '草稿' } },
  ], undefined, res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = {
      id: 'truncated', object: 'chat.completion.chunk', created: 1, model: input.model.model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'private-incomplete' }, finish_reason: 'length' }],
    }
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
  })
  await assert.rejects(runDeepSeekActor({ ...input, files: { inputs: {}, outputs: ['report.txt'] } }), error => {
    assert.ok(error instanceof UnconfirmedArtifacts)
    assert.deepEqual(error.files, { artifacts: { 'report.txt': '草稿' } })
    assert.doesNotMatch(error.message, /private-incomplete/)
    return true
  })
  assert.equal(requests.length, 2)
  assert.doesNotMatch(JSON.stringify([activities, traces]), /private-incomplete/)
})

test('DSH never falls back to a host command on invalid configuration or cancellation', async t => {
  const { input, activities, requests } = await fixture(t, [])
  for (const wireApi of ['openai-responses', 'openai-completions'] as const)
    await assert.rejects(runDeepSeekActor({
      ...input, model: { ...input.model, wireApi, baseUrl: 'http://example.invalid' },
    }), /答题模型/)
  await assert.rejects(runDeepSeekActor({ ...input, signal: AbortSignal.abort() }), { name: 'AbortError' })
  await assert.rejects(runDeepSeekActor({ ...input, harnessBin: '/bin/sh' }), /未安装|校验失败|不可用/)
  assert.deepEqual([requests, activities], [[], []])
})
