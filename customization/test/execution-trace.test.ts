import { bindTrial, publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import type { ExecutionTrace } from '../src/diagnosis-contract.ts'
import { inspectTrialExecution } from '../src/diagnosis.ts'
import { digest, taskInput } from '../src/execution.ts'
import { executionRecorder } from '../src/execution-trace.ts'
import { deepseekDecoder } from '../src/deepseek-actor.ts'
import { observedTools } from '../src/field/observed-tools.ts'
import { openCodeDecoder } from '../src/opencode-actor.ts'
import type { Execution } from '../src/project-contract.ts'
import { Records } from '../src/records.ts'
import { failingCommand } from './trace-fixture.ts'

const skill = {
  name: 'zone-check', summary: 'time zone', markdown: 'read me',
  files: { 'scripts/zone.py': 'print("ok")' },
}
function capture(source: ExecutionTrace['source'], signal = new AbortController().signal, captureOutputExcerpt = false) {
  const traces: ExecutionTrace[] = []
  const recorder = executionRecorder(source, {
    prompt: 'private-prompt', model: { model: 'test', baseUrl: 'offline', apiKey: 'private-key' },
    signal, captureOutputExcerpt, onActivity() {}, onTrace(trace) { traces.push(trace) },
  }, [skill])
  return {
    recorder,
    finish(started = true, complete = true) {
      recorder.publish(started, complete)
      return traces[0]
    },
  }
}

test('OpenCode keeps shell errors, uncertain exits and distinct calls using the same native ID', () => {
  const { recorder, finish } = capture('opencode')
  const decoder = openCodeDecoder([skill], recorder)
  function attempt(messageID: string, status: string, command: string) {
    const part = {
      messageID, id: 'private-call', tool: 'shell', text: '',
      state: { status, input: { command }, ...(status === 'error' && {
        error: 'Permission denied: private-key, private-input, <think>private-text</think>',
      }) },
    }
    const sessionID = 'private-session'
    decoder.accept({ sessionID, type: 'step_start', part })
    decoder.accept({ sessionID, type: 'tool_use', part })
    decoder.accept({ sessionID, type: 'tool_use', part })
  }
  attempt('first', 'error', failingCommand)
  attempt('second', 'completed', failingCommand)
  attempt('third', 'error', failingCommand + ' && private-other')
  assert.deepEqual(recorder.evidence().executions?.map(e => e.status), ['failed', 'unknown'])
  const trace = finish()
  assert.equal(trace.capture, 'complete')
  assert.deepEqual(trace.calls.map(c => [c.id, c.kind, c.status, c.exitCode]), [
    [1, 'python', 'failed', null], [2, 'python', 'unknown', null], [3, 'shell', 'failed', null],
  ])
  assert.equal(trace.calls[0].issue, 'permission denied')
  assert.doesNotMatch(JSON.stringify(trace), /private-|<think>/)
})

test('lost terminal events, capture defects and unavailable sessions remain distinct from failed commands', () => {
  const controller = new AbortController()
  const { recorder, finish } = capture('pi', controller.signal)
  recorder.start('private-first', 'shell', 'python3 zone-check/scripts/zone.py')
  recorder.start('private-second', 'shell')
  recorder.shell('private-second', { command: 'shell', cwd: '/work', exitCode: 127 }, 'private-error')
  recorder.gap()
  controller.abort()
  const trace = finish(true, false)
  assert.equal(trace.interruption, 'cancelled')
  assert.equal(trace.capture, 'partial')
  assert.equal(trace.reads[0].status, 'unobservable')
  assert.equal(trace.calls[0].status, 'unknown')
  assert.equal(trace.calls[0].endedAt, undefined)
  assert.equal(trace.calls[0].component, 'zone-check')
  assert.equal(recorder.evidence().executions, undefined)
  assert.equal(trace.calls[1].status, 'failed')
  assert.equal(trace.calls[1].component, undefined)
  assert.doesNotMatch(JSON.stringify(trace), /private-/)
  assert.equal(capture('pi').finish(false, false).capture, 'unavailable')
})

test('partial DeepSeek events distinguish truncation, unknown exits and unlinked results without inferring script use', () => {
  const at = Date.now()
  const { recorder, finish } = capture('deepseek-harness')
  const decoder = deepseekDecoder([skill], recorder)
  const tool = 'bash'
  for (const callId of ['private-output', 'private-no-exit', 'private-compound', 'private-input']) {
    const command = callId === 'private-compound' ? failingCommand + ' && true' : failingCommand
    decoder.accept({ type: 'tool_call', callId, tool, input: { command }, truncated: callId === 'private-input' })
    if (callId !== 'private-no-exit') decoder.accept({ type: 'shell_exit', callId, tool, exitCode: 0 })
    decoder.accept({ type: 'tool_result', callId, tool, status: 'completed',
      truncated: callId === 'private-output', result: 'private-output' })
  }
  const evidence = recorder.evidence()
  const trace = finish()
  const endedAt = Date.now()
  const seen = observedTools({ at, endedAt, status: 'completed', trace },
    { ...evidence, durationMs: endedAt - at }, [skill], 'deepseek-harness')
  assert.equal(seen.capture, 'partial')
  assert.equal(seen.calls.length, 3)
  const [truncated, uncertain, compound] = seen.calls
  assert.equal(truncated.status, 'succeeded')
  assert.equal(truncated.entry, 'scripts/zone.py')
  assert.deepEqual(truncated.gaps, ['truncated_result'])
  assert.equal(uncertain.status, 'unknown')
  assert.equal(uncertain.entry, 'scripts/zone.py')
  assert.deepEqual(uncertain.gaps, ['missing_exit', 'unknown_status'])
  assert.equal(compound.kind, 'shell')
  assert.equal(compound.entry, undefined)
  for (const gap of ['truncated_input', 'unmatched_exit', 'unmatched_result'] as const)
    assert.ok(seen.gaps?.includes(gap))
  assert.doesNotMatch(JSON.stringify([trace, seen]), /private-/)
})

test('conflicting DeepSeek event links cannot credit the first script with a successful exit', () => {
  const { recorder, finish } = capture('deepseek-harness')
  const decoder = deepseekDecoder([skill], recorder)
  for (const callId of ['duplicate', 'conflict', 'verified']) {
    const call = { callId, tool: 'bash' }
    decoder.accept({ ...call, type: 'tool_call', input: { command: failingCommand } })
    if (callId === 'duplicate') decoder.accept({ ...call, type: 'tool_call', input: { command: 'true' } })
    decoder.accept({ ...call, type: 'shell_exit', exitCode: 0 })
    if (callId === 'conflict') decoder.accept({ ...call, type: 'shell_exit', exitCode: 2 })
    decoder.accept({ ...call, type: 'tool_result', status: 'completed' })
  }
  const trace = finish()
  assert.equal(trace.capture, 'partial')
  assert.deepEqual(trace.calls[0].gaps, ['ambiguous_call', 'missing_end'])
  assert.deepEqual(trace.calls[1].gaps, ['unmatched_exit'])
  assert.deepEqual(trace.calls.map(c => c.status), ['unknown', 'unknown', 'succeeded'])
  assert.deepEqual(recorder.evidence().executions?.map(e => e.status), ['unknown', 'succeeded'])
})

test('trial queries use the run journal only, keep failed attempts and verify public artifacts by digest', async t => {
  const { recorder, finish } = capture('codex')
  recorder.shell('id', { command: 'shell', cwd: 'unknown', exitCode: 127 })
  const ticket: Execution = {
    id: 'first', at: 1, scope: 'development', revision: 1, input: 'i', environment: 'e', components: 'c',
    task: 'public', version: 'v', side: 'original', status: 'failed', trace: finish(true, false),
    unconfirmed: { artifacts: { 'out.txt': 'private-unconfirmed' } },
  }
  const original = { output: 'ok', durationMs: 2, skillRead: null, artifacts: { 'out.txt': 'confirmed' } }
  const row: Comparison = {
    kind: 'development', publicCase: publicRef(), source: 'user', executionIds: { original: 'second' }, original,
    check: { label: 'test', prompt: 'test', expected: '', match: 'exact', purpose: 'test',
      fileTask: { inputs: {}, outputs: { 'out.txt': 'private-reference' } } },
  }
  const run: Run = {
    id: 'run', title: 'trial', goal: 'public', createdAt: 1, updatedAt: 2, planner: 'offline',
    actor: 'offline', harnessVersion: 'fixture', stage: 'planning', mode: 'offline', activities: [],
    executionHistory: [
      ticket,
      { ...ticket, id: 'private-case', task: 'private-task', scope: 'validation' },
      { ...ticket, id: 'second', retryOf: ticket.id, trace: undefined,
        status: 'completed', input: taskInput(row.check), answerDigest: digest(original) },
    ],
  }
  bindTrial(run, row, run.executionHistory![2])
  const records = new Records(':memory:')
  t.after(() => records.close())
  records.put(run)
  const restored = records.get(run.id)!
  const inspect = inspectTrialExecution(restored, [row], []).execute
  const list = await inspect({})
  const detail = await inspect({ execution: 'first' })
  const call = await inspect({ execution: 'first', call: 1 })
  assert.match(JSON.stringify(detail), /partial/)
  assert.match(JSON.stringify(call), /127/)
  assert.doesNotMatch(JSON.stringify([list, detail, call]), /private-/)
  await assert.rejects(inspect({ execution: 'private-case' }), /有效的执行编号/)
  await assert.rejects(inspect({ execution: 'first', artifact: 'out.txt' }), /已提交/)
  const artifact = { execution: 'second', artifact: 'out.txt' }
  assert.deepEqual(await inspect(artifact), { execution: 'second', artifacts: { 'out.txt': 'confirmed' } })
  row.original!.artifacts!['out.txt'] = 'altered'
  await assert.rejects(inspect(artifact), /已提交/)
  assert.deepEqual(restored.executionHistory, records.get(run.id)?.executionHistory)
})

test('failure excerpts require opt-in and omit sensitive output without dropping other calls', t => {
  for (const enabled of [false, true]) {
    const { recorder, finish } = capture('codex', t.signal, enabled)
    recorder.stderr('column mismatch')
    for (const [id, output] of [['public', 'ValueError: bad date'], ['restricted', 'private-key ' + 'x'.repeat(4096)]]) {
      recorder.start(id, 'shell', 'python3')
      recorder.shell(id, { command: 'python3', exitCode: 1, failed: true, cwd: '/work' }, output)
    }
    const trace = finish()
    assert.equal(trace.stderrExcerpt, enabled ? 'column mismatch' : undefined)
    assert.deepEqual(trace.calls.map(c => c.outputExcerpt), [enabled ? 'ValueError: bad date' : undefined, undefined])
    assert.equal(trace.calls[0].issue, 'ValueError')
  }
})
