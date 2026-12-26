import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Skill } from '../contract.ts'
import type { ExecutionTrace, TrialCall } from '../src/diagnosis-contract.ts'
import { observedTools } from '../src/field/observed-tools.ts'
import type { Harness } from '../src/harness.ts'

const script = { component: 'scheduler', entry: 'scripts/plan.mjs', kind: 'node', status: 'succeeded' } as const
const remote = { component: 'catalog', entry: 'lookup', kind: 'mcp', status: 'failed' } as const
const skills: Skill[] = [
  { name: 'scheduler', summary: 'private', markdown: 'private',
    files: { 'scripts/plan.mjs': 'private', 'scripts/private.py': 'private' } },
  { name: 'catalog', kind: 'mcp', summary: 'private', markdown: 'private' },
]
const ticket = { status: 'completed', at: 10, endedAt: 25 } as const
const answer = { durationMs: 12, executions: [script] }
const event = { ...script, id: 1, startedAt: 11, endedAt: 15, command: '/private', issue: 'private' }
const trace = (...calls: TrialCall[]): ExecutionTrace => ({
  source: 'pi', capture: 'complete', gaps: [], reads: [{ component: 'private', status: 'notObserved' }], calls,
})

test('field timing names only matched, installed calls and keeps only allowlisted command labels', () => {
  const seen = observedTools({ ...ticket, trace: trace(event,
    { ...remote, id: 2, startedAt: 15, endedAt: 15 },
    { kind: 'shell', id: 3, status: 'succeeded', command: 'python3', startedAt: 15, endedAt: 17 },
    { kind: 'shell', id: 4, status: 'succeeded', command: 'python3 /private', startedAt: 17, endedAt: 18 },
    { kind: 'read', id: 5, status: 'succeeded', entry: 'private', startedAt: 18, endedAt: 20 },
  ) }, { ...answer, executions: [script, remote] }, skills, 'pi')
  assert.deepEqual(seen, { capture: 'complete', basis: 'events', timeSource: 'measured', calls: [
    { ...script, observedMs: 4 }, { ...remote, observedMs: 0 },
    { kind: 'shell', status: 'succeeded', program: 'python3', observedMs: 2 },
    { kind: 'shell', status: 'succeeded', observedMs: 1 },
    { kind: 'read', status: 'succeeded', observedMs: 2 },
  ] })
})

test('a missing or inconsistent start does not become a speed claim', () => {
  for (const startedAt of [undefined, 9, 16, Number.NaN, 11.5]) {
    const seen = observedTools({ ...ticket, trace: trace({ ...event, startedAt }) }, answer, skills, 'pi')
    assert.equal(seen.capture, 'partial')
    assert.deepEqual(seen.calls, [{ ...script, gaps: [startedAt === undefined ? 'missing_start' : 'invalid_interval'] }])
  }
  const late = observedTools({ ...ticket, trace: trace({ ...event, endedAt: 26 }) }, answer, skills, 'pi')
  assert.deepEqual(late.calls, [{ kind: 'shell', status: 'unknown', gaps: ['invalid_interval', 'unknown_status', 'entry_unverified'] }])
  const over = observedTools({ ...ticket, trace: trace(event) }, { ...answer, durationMs: 3 }, skills, 'pi')
  assert.deepEqual(over.calls, [{ ...script, gaps: ['invalid_interval'] }])
})

test('ambiguous event counts, absent packages and mismatched statuses cannot name a script', () => {
  for (const events of [trace(event, { ...event, id: 2 }), trace({ ...event, status: 'failed' }),
    trace({ ...event, entry: 'scripts/private.py', kind: 'python' })]) {
    const seen = observedTools({ ...ticket, trace: events }, answer, skills, 'pi')
    assert.equal(seen.capture, 'partial')
    assert.ok(seen.gaps?.includes('invocation_mismatch'))
    assert.ok(seen.calls.every(call => call.kind === 'shell' && !call.entry && !call.component))
  }
  const absent = observedTools({ ...ticket, trace: trace(event) }, answer, [], 'pi')
  assert.deepEqual(absent.calls, [{ kind: 'shell', status: 'succeeded', observedMs: 4, gaps: ['entry_unverified'] }])
})

test('reused or uninstrumented answers have no new timing and foreign captures disclose nothing', () => {
  const reused = observedTools({ ...ticket, trace: trace(event), reusedFrom: { runId: 'private', id: 'private' } },
    answer, skills, 'pi')
  assert.deepEqual(reused, { capture: 'unavailable', basis: 'answer', timeSource: 'reused', calls: [script], gaps: ['reused'] })
  const uninstrumented = observedTools(ticket, answer, skills, 'pi')
  assert.deepEqual(uninstrumented, { ...reused, timeSource: 'measured', gaps: ['not_recorded'] })
  for (const harness of ['codex', 'unknown' as Harness] as const) {
    assert.deepEqual(observedTools({ ...ticket, trace: trace(event) }, answer, skills, harness).calls, [])
  }
  const interrupted = { ...trace(event), interruption: 'timeout' as const }
  assert.deepEqual(observedTools({ ...ticket, trace: interrupted }, answer, skills, 'pi').calls, [])
})

test('partial evidence keeps verified calls, omits unsafe gap text and distinguishes missing data from zero calls', () => {
  const noisy = trace(event, { id: 2, startedAt: 16, kind: 'shell', status: 'unknown',
    gaps: ['private-note' as never, 'constructor' as never] })
  noisy.capture = 'partial'
  noisy.gaps = ['private-text']
  const seen = observedTools({ ...ticket, trace: noisy }, answer, skills, 'pi')
  assert.deepEqual(seen.calls[0], { ...script, observedMs: 4 })
  assert.deepEqual(seen.calls[1], { kind: 'shell', status: 'unknown', gaps: ['unspecified', 'missing_end', 'unknown_status'] })
  assert.equal(seen.capture, 'partial')
  assert.doesNotMatch(JSON.stringify(seen), /private|constructor/)
  const empty = { durationMs: 12 }
  assert.equal(observedTools({ ...ticket, trace: trace() }, empty, skills, 'pi').capture, 'complete')
  const absent = observedTools({ ...ticket, trace: { ...trace(), capture: 'partial' } }, empty, skills, 'pi')
  assert.deepEqual(absent.gaps, ['unspecified'])
  assert.deepEqual(absent.calls, [])
})
