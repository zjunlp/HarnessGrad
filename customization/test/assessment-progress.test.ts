import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import {
  addConditions,
  assessConditions,
  proofIndex,
  workspace,
  conditionView,
  acceptanceCoverage,
} from '../src/acceptance-evidence.ts'
import type { AcceptanceProof } from '../src/acceptance-contract.ts'

function fixture() {
  const run: Run = {
    id: 'run',
    title: 'synthetic',
    createdAt: 1,
    updatedAt: 1,
    mode: 'offline',
    stage: 'validating',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: '1',
    activities: [],
    selectedAttempt: 1,
    goal: '查阅并保留原文。提供可离线运行的工具。',
    comparisons: [
      {
        kind: 'development',
        source: 'agent',
        check: { label: 'test', purpose: 'example', prompt: 'input', expected: 'output', match: 'exact' },
      },
    ],
  }
  const space = workspace(run)
  const item = { scope: 'required', requirement: '查阅并保留原文。', description: '同一份材料', method: '核对留存内容和操作' }
  addConditions(run, space, [
    { ...item, kind: 'source' },
    { ...item, kind: 'research' },
    { ...item, kind: 'source' },
    { ...item, kind: 'artifact', artifactScope: 'required', requirement: '提供可离线运行的工具。' },
  ])
  const proof = (kind: string, conditionIds: string[], more: Partial<AcceptanceProof> = {}) => {
    const id = crypto.randomUUID()
    space.proofs.push({ id, kind, summary: 'checked', at: 1, status: 'uncertain', conditionIds, ...more })
    return id
  }
  const citation = proof('inspect_citation', ['C1', 'C2'])
  proof('inspect_records', ['C2'], { comparison: 1 })
  proof('check_evidence', ['C1', 'C2'])
  proof('inspect_component', ['C3'], { status: 'pass' })
  return { run, space, proof, citation }
}
function pass(id: string, ...proofIds: string[]) {
  return { id, status: 'passed', proofIds, reason: 'checked separately' }
}

test('a failed submission keeps valid opinions across a restart and accepts just the repaired item', () => {
  const { run, space, proof, citation } = fixture()
  assert.equal(space.conditions.length, 3)
  assert.deepEqual(
    proofIndex(run, space).map((p) => p.usableFor),
    [['C1'], [], ['C1'], ['C3']],
  )
  const partial = assessConditions(
    run,
    space,
    [pass('C1', 'V1P1'), pass('C2', 'V1P1', 'V1P2', 'V1P3'), pass('C3', 'V1P4')],
    'complete',
  )
  assert.match(partial.error!, /C2 .*查阅记录/)
  assert.deepEqual(partial.saved, ['C1', 'C3'])
  assert.deepEqual(partial.pending, ['C2'])
  assert.deepEqual(space.conditions[0].proofIds, [citation])
  assert.deepEqual(conditionView(space, space.conditions[0]).proofIds, ['V1P1'])
  assert.equal(acceptanceCoverage(run, space)[0].status, 'unverified')
  const receipt = proof('inspect_research', ['C2'], { authorActivity: true })
  const restored = JSON.parse(JSON.stringify(run)) as Run
  const resumed = workspace(restored)
  assert.deepEqual(assessConditions(restored, resumed, [pass('C2', 'V1P5')], 'complete'), {
    saved: ['C2'],
    pending: [],
  })
  assert.deepEqual(resumed.conditions[1].proofIds, [receipt])
  assert.ok(acceptanceCoverage(restored, resumed).every((row) => row.status === 'passed'))
  assert.deepEqual(assessConditions(restored, resumed, [], 'complete'), { saved: [], pending: [] })
})

test('a later failed script check reopens only the delivery condition it actually tests', () => {
  const { run, space, proof } = fixture()
  proof('inspect_research', ['C2'], { authorActivity: true })
  const saved = assessConditions(
    run,
    space,
    [pass('C1', 'V1P1'), pass('C2', 'V1P5'), pass('C3', 'V1P4')],
    'record',
  )
  assert.deepEqual(saved.pending, [])
  proof('inspect_component', ['C1', 'C3'], { status: 'fail' })
  const later = assessConditions(run, space, [], 'complete')
  assert.match(later.error!, /C3 有未通过/)
  assert.deepEqual(later.pending, ['C3'])
  assert.deepEqual(
    space.conditions.map((c) => c.status),
    ['passed', 'passed', 'missing'],
  )
  assert.equal(space.conditions[2].reason, undefined)
  assert.deepEqual(
    assessConditions(
      run,
      space,
      [pass('C1', 'V1P1'), { ...pass('C3', 'V1P6'), status: 'failed' }],
      'complete',
    ).pending,
    [],
  )
  assert.equal(space.conditions[2].status, 'failed')
})

test('an unrelated document cannot approve or reject an artifact or the execution of a command', () => {
  const { run, space, proof } = fixture()
  run.comparisons![0].candidate = { output: 'ok', durationMs: 1, skillRead: true }
  const [execution] = addConditions(run, space, [
    {
      scope: 'required', kind: 'execution',
      requirement: '提供可离线运行的工具。',
      method: '查执行记录',
      description: '运行工具',
    },
  ])
  const ids = ['C3', execution.id]
  const citation = proof('inspect_citation', ids)
  const catalog = proof('inspect_component', ids, { authorActivity: true })
  const computation = proof('recompute_records', ids, { comparison: 1, status: 'pass' })
  for (const id of ids) {
    const item = pass(id, citation, catalog, computation)
    assert.ok(assessConditions(run, space, [item], 'record').error)
    assert.ok(assessConditions(run, space, [{ ...item, status: 'failed' }], 'record').error)
  }
  const compared = proof('inspect_component', ids, { authorActivity: true, comparedDelivery: true })
  const executed = proof('inspect_records', ids, { comparison: 1 })
  assert.deepEqual(
    proofIndex(run, space)
      .slice(-2)
      .map((p) => p.usableFor),
    [['C3'], [execution.id]],
  )
  const earlier = space.proofs.at(-2)!
  delete earlier.comparedDelivery
  earlier.detail = JSON.stringify({ delivery: { component: 'tool' } })
  assert.deepEqual(
    assessConditions(run, space, [pass('C3', compared), pass(execution.id, executed)], 'record').saved,
    ids,
  )
})

test('a guessed proof from this model turn, a different version, or an unrelated item cannot approve an edit', () => {
  const { run, space } = fixture()
  const edit = pass('C3', 'V1P4')
  assert.match(assessConditions(run, space, [edit], 'record', 3).error!, /已看到/)
  assert.deepEqual(assessConditions(run, space, [edit], 'record', 4).saved, ['C3'])
  assert.match(assessConditions(run, space, [edit, edit], 'record').error!, /只能提交一次/)
  assert.match(assessConditions(run, space, [pass('C1', 'V1P1', 'V1P4')], 'record').error!, /未关联/)
  assert.match(assessConditions(run, space, [pass('C9', 'V1P1')], 'complete').error!, /未知/)
  const other = { ...structuredClone(space), candidate: 2 }
  assert.throws(() => assessConditions(run, other, [edit], 'record'), /选定版本/)
  assert.match(assessConditions(run, space, [pass('C3', 'V2P4')], 'record').error!, /证据编号/)
})
