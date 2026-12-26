import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TaskComponentReport, TaskReport } from '../contract.ts'
import { sha256 } from '../src/environments/store.ts'
import { beforeGrading, observedEnvironment, restoredChecks } from '../src/field/observed-environment.ts'
import { publicTaskReport } from '../src/task-environment-context.ts'

const item = (type: string, details: TaskComponentReport['details']): TaskComponentReport =>
  ({ id: type, type, status: 'pass', reason: 'private-grading', calls: [], details })
const report = (...components: TaskComponentReport[]): TaskReport => ({ id: 'profile', digest: 'env', components })

test('first look preserves actual calls and readings while withholding all provider judgments', () => {
  const service = item('web', { requests: 4, blocked: 1, total: 5, passed: 3 })
  service.calls.push({ tool: 'fill', ok: true, digest: 'private', sequence: 1, facts: { effect: 'rejected' } })
  const environment = report(service,
    item('audit', { missing: 3, prohibited: true }),
    item('runtime', { matched: true, probe: 'pass' }),
    item('simulation', { firstSuccessStep: 3, steps: 4, nonzeroSteps: 1, ended: false }),
    item('extension', { measurements: { value: 'private' }, changes: [{ text: 'private' }] }))
  const original = observedEnvironment(environment, true)
  const view = beforeGrading(original)
  assert.deepEqual(view[0].measurements, { requests: 4, blocked: 1 })
  assert.deepEqual(view[0].calls, [{ tool: 'fill', ok: true, sequence: 1, facts: { effect: 'rejected' } }])
  assert.deepEqual(view[3].measurements, { steps: 4, nonzeroSteps: 1, ended: false })
  assert.doesNotMatch(JSON.stringify(view), /private|pass|missing|checks|prohibited|probe|matched|firstSuccessStep/)
  assert.equal(original[0].checks?.failed, 2)
  assert.equal(original[3].measurements?.firstSuccessStep, 3)
})

test('review-only changes are a closed projection of complete, safe recorded bytes', () => {
  const file = (path: string, text: string) => {
    const bytes = Buffer.from(text)
    return { path, kind: 'add', mode: '100755', sha256: sha256(bytes), base64: bytes.toString('base64'), extra: 'hidden' }
  }
  function environment(changes: unknown[]) {
    return report(item('repository', {
      commit: '0'.repeat(40), baseDigest: '1'.repeat(64), finalDigest: '2'.repeat(64), changes,
      files: { protected: 'hidden' }, tests: ['hidden'],
    }))
  }
  const safe = file('src/app.py', 'print(1)')
  const removed = { path: 'old', kind: 'delete' }
  const env = environment([safe, { ...removed, extra: 'hidden' }, file('asset', 'A\0B'), file('doc', '/home/private/path')])
  const view = observedEnvironment(env, true)[0].repository!
  assert.ok('changes' in view && view.changes)
  assert.partialDeepStrictEqual(view.changes[0], { path: safe.path, mode: safe.mode, sha256: safe.sha256, text: 'print(1)' })
  assert.deepEqual(view.changes[1], removed)
  assert.partialDeepStrictEqual(view.changes[2], { binary: true, bytes: 3 })
  assert.partialDeepStrictEqual(view.changes[3], { withheld: true })
  assert.doesNotMatch(JSON.stringify(view), /extra|private|protected|base64|hidden/)
  assert.doesNotMatch(JSON.stringify(publicTaskReport(env)), /app\.py|print|changes|commit|baseDigest|hidden/)
  for (const bad of [safe, file('../invalid', 'x'), file('other', 'Bearer private-token'),
    { ...safe, path: 'wrong', sha256: '0'.repeat(64) }, { path: 'credentials', kind: 'delete' }])
    assert.deepEqual(observedEnvironment(environment([safe, bad]), true)[0].repository, { withheld: true })
  assert.deepEqual(observedEnvironment(report(item('repository', undefined)), true)[0].repository, { withheld: true })
})

test('restored workspace counts are consistent, aggregate and separate from the agent command log', () => {
  const checks = { total: 4, executed: 3, failed: 2 }
  const programs = { total: 3, executed: 2, failed: 1, changedEntryRuns: 1 }
  const provider = (details: object) => item('repository', { checks, ...details })
  assert.deepEqual(restoredChecks(report(provider({ programs: { ...programs, id: 'secret' } }))), {
    restoredChecks: [{ component: 'repository', programs, files: { total: 1, executed: 1, failed: 1 } }],
  })
  assert.deepEqual(restoredChecks(report(item('web', { checks, programs }))), {})
  for (const bad of [undefined, null, [], { ...programs, total: 4 }, { ...programs, failed: 0 },
    { ...programs, executed: 1 }, { ...programs, changedEntryRuns: 3 }, { ...programs, total: NaN }])
    assert.deepEqual(restoredChecks(report(provider({ programs: bad }))), {})
})
