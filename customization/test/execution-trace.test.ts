import { bindTrial, publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import type { ExecutionTrace } from '../src/diagnosis-contract.ts'
import { consoleExecutions } from '../src/console-executions.ts'
import { inspectTrialExecution } from '../src/diagnosis.ts'
import { digest, taskInput } from '../src/execution.ts'
import { executionRecorder } from '../src/execution-trace.ts'
import { experimentSummary } from '../src/experiment-summary.ts'
import { deepseekDecoder } from '../src/deepseek-actor.ts'
import { observedTools } from '../src/field/observed-tools.ts'
import { openCodeDecoder } from '../src/opencode-actor.ts'
import type { Execution } from '../src/project-contract.ts'
import { Records, terminal } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { Workflow } from '../src/workflow.ts'
import { makeEngines, makeRuntime } from './workflow-fixture.ts'
import { failingCommand } from './trace-fixture.ts'

const skill = {
  name: 'zone-check', summary: 'time zone', markdown: 'read me',
  files: { 'scripts/zone.py': 'print("ok")' },
}
function capture(source: ExecutionTrace['source'], signal = new AbortController().signal, captureDiagnostics = false) {
  const traces: ExecutionTrace[] = []
  const recorder = executionRecorder(source, {
    prompt: 'private-prompt', model: { model: 'test', baseUrl: 'offline', apiKey: 'private-key' },
    signal, captureDiagnostics, onActivity() {}, onTrace(trace) { traces.push(trace) },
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
  assert.equal(trace.calls[2].command, 'shell')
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
  assert.equal(compound.program, undefined)
  assert.equal(compound.entry, undefined)
  for (const gap of ['truncated_input', 'unmatched_exit', 'unmatched_result'] as const)
    assert.ok(seen.gaps?.includes(gap))
  assert.doesNotMatch(JSON.stringify([trace, seen]), /private-/)
})

test('command events and component invocations stay separate across replay, unknown exits and MCP', () => {
  const { recorder, finish } = capture('pi')
  const command = 'python3 zone-check/scripts/zone.py'
  const event = { command, cwd: '/work' as const, exitCode: 0 }
  recorder.start('one', 'shell', command)
  recorder.shell('one', event)
  recorder.shell('one', event)
  recorder.start('one', 'shell', command)
  recorder.shell('one', { ...event, exitCode: null })
  const candidate = { output: 'OK', skillRead: false, durationMs: 1, ...recorder.evidence() }
  recorder.meter.begin()
  const trace = finish()
  assert.equal(trace.calls.length, 2)
  assert.equal(trace.requests, 1)
  assert.equal(trace.usage, undefined)
  const row: Comparison = {
    candidateOnly: true, kind: 'development', source: 'user', candidate,
    check: { label: 'demo', purpose: 'check', prompt: 'demo', expected: 'OK', match: 'exact' },
    candidateVerdict: { status: 'pass', reason: 'ok' },
  }
  const comparisons: Comparison[] = [
    row,
    { ...row, reusedExecutions: { candidate: { sourceRunId: 'old', executionId: 'x', reusedAt: 1, conditions: {} } } },
    { ...row, candidate: { ...candidate, commands: [], executions: [
      { kind: 'mcp', component: 'service', entry: 'save', status: 'failed' },
    ] } },
  ]
  const { executionFacts: facts } = experimentSummary({ comparisons } as Run).candidate
  assert.equal(facts.withCommands, 1)
  assert.equal(facts.withComponents, 2)
  assert.equal(facts.commandSuccesses, 1)
  assert.equal(facts.commandUnknown, 1)
  assert.equal(facts.commandFailures, 0)
  assert.equal(facts.commandFailedButVerdictPassed, 0)
  assert.equal(facts.componentSuccesses, 1)
  assert.equal(facts.componentFailures, 1)
  assert.equal(facts.componentUnknown, 1)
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
  const { recorder, finish } = capture('codex', t.signal, true)
  recorder.stderr('process-detail')
  recorder.shell('id', { command: 'shell', request: { cmd: 'command-detail' }, cwd: 'unknown', exitCode: 127 }, 'tool-detail')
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
  assert.match(JSON.stringify(call), /command-detail/)
  assert.match(JSON.stringify(call), /tool-detail/)
  assert.match(JSON.stringify(detail), /process-detail/)
  const exported = consoleExecutions(restored, true, new Set())
  assert.match(JSON.stringify(exported), /127/)
  assert.doesNotMatch(JSON.stringify(exported), /command-detail|tool-detail|process-detail/)
  assert.doesNotMatch(JSON.stringify([list, detail, call]), /private-/)
  await assert.rejects(inspect({ execution: 'private-case' }), /有效的执行编号/)
  await assert.rejects(inspect({ execution: 'first', artifact: 'out.txt' }), /已提交/)
  const artifact = { execution: 'second', artifact: 'out.txt' }
  assert.deepEqual(await inspect(artifact), { execution: 'second', artifacts: { 'out.txt': 'confirmed' } })
  row.original!.artifacts!['out.txt'] = 'altered'
  await assert.rejects(inspect(artifact), /已提交/)
  assert.deepEqual(restored.executionHistory, records.get(run.id)?.executionHistory)
})

test('an authorized public failure can be diagnosed until its material is revoked', async t => {
  const records = new Records(':memory:')
  const engines = makeEngines({
    async session(session) {
      await dispatchTool(session, { kind: 'tool', name: 'prepare_trial', args: { baseline: true } })
      await dispatchTool(session, { kind: 'tool', name: 'finish', args: { stop: true, reason: 'Missing data.' } })
    },
  })
  engines.actors.codex!.answer = async input => {
    const recorder = executionRecorder('codex', input, [])
    recorder.shell('x', { command: 'python3', exitCode: 1, cwd: '/work' }, 'ValueError: missing units')
    recorder.shell('y', { command: 'python3', exitCode: 1, cwd: '/work' }, input.model.apiKey)
    recorder.publish(true, true)
    return { output: 'unknown', skillRead: false }
  }
  const flow = new Workflow(makeRuntime(), records, engines)
  t.after(async () => { await flow.close(); records.close() })
  const { id } = flow.start({ policy: 'specified', goal: 'Convert units', trial: 'Convert 100', expected: '100 m', exact: true })
  if (!terminal(records.get(id)!.stage)) await new Promise<void>(resolve => {
    const off = records.watch(id, row => { if (terminal(row.stage)) { off(); resolve() } })
  })
  const run = records.get(id)!
  const inspector = inspectTrialExecution(run, run.comparisons!, [], records.environmentRoot, records)
  const execution = run.comparisons?.[0]?.executionIds?.original
  assert.ok(execution, run.error)
  const view = await inspector.execute({ execution }) as ExecutionTrace
  assert.equal(view.calls[0].output, 'ValueError: missing units')
  assert.equal(view.calls[1].output, undefined)
  const args = { execution, call: view.calls[0].id }
  assert.match(JSON.stringify(await inspector.execute(args)), /missing units/)
  flow.updateRunControls(id, { action: 'revoke_material', groupId: 'development-inputs' })
  await assert.rejects(async () => inspector.execute(args))
})

test('withholding the trace preserves the host request count without inventing token usage', t => {
  let observed: ExecutionTrace | undefined
  const input = {
    prompt: 'public', model: { model: 'test', baseUrl: 'offline', apiKey: 'synthetic-credential' },
    signal: t.signal, onActivity() {}, onTrace(trace: ExecutionTrace) { observed = trace },
  }
  const recorder = executionRecorder('codex', input, [{ ...skill, name: input.model.apiKey }])
  recorder.meter.begin()
  recorder.publish(true, true)
  assert.equal(observed?.capture, 'unavailable')
  assert.equal(observed.requests, 1)
  assert.equal(observed.usage, undefined)
  assert.doesNotMatch(JSON.stringify(observed), /synthetic-credential/)
})

test('diagnostics preserve both successful warnings and errors only on authorized executions', t => {
  for (const enabled of [false, true]) {
    const { recorder, finish } = capture('codex', t.signal, enabled)
    const processWarning = 'column mismatch\n'.repeat(10_000)
    recorder.stderr(processWarning)
    const request = { command: 'python3 check.py --input input.csv' }
    const warning = 'row conflict\n'.repeat(300)
    recorder.start('succeeded', 'shell', 'python3', request)
    recorder.shell('succeeded', { command: 'python3', exitCode: 0, cwd: '/work' }, warning)
    for (const [id, output] of [['public', 'ValueError: bad date'], ['restricted', 'private-key ' + 'x'.repeat(4096)]]) {
      recorder.start(id, 'shell', 'python3')
      recorder.shell(id, { command: 'python3', exitCode: 1, failed: true, cwd: '/work' }, output)
    }
    const trace = finish()
    assert.equal(trace.stderr, enabled ? processWarning : undefined)
    assert.deepEqual(trace.calls[0].request, enabled ? request : undefined)
    assert.deepEqual(trace.calls.map(c => c.output), [enabled ? warning : undefined,
      enabled ? 'ValueError: bad date' : undefined, undefined])
    assert.equal(trace.calls[1].issue, 'ValueError')
  }
})
