import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { api } from '../src/api.ts'
import { mandatoryDevelopment } from '../src/material-groups.ts'
import { developmentAssignments } from '../src/public-cases.ts'
import { packageFixture } from './native-fixture.ts'
import { effectiveMaterialOutbound, isMaterialGroupRevokedLive } from '../src/controls.ts'
import { Records } from '../src/records.ts'
import { RequestError, Workflow } from '../src/workflow.ts'
import { registeredTask } from './registered-task-fixture.ts'
import { demoSkill, makeEngines, makeRuntime, tempDir } from './workflow-fixture.ts'

function commission(t: TestContext) {
  const records = new Records(join(tempDir(t), 'runs.sqlite'))
  records.claimNext = () => undefined
  const flow = new Workflow(makeRuntime(), records, makeEngines())
  t.after(async () => {
    await flow.close()
    records.close()
  })
  return { flow, records }
}

const input = { goal: 'Check labels', trial: 'public', expected: 'OK', policy: 'specified' as const }
const required = { id: 'contracts', purpose: 'development' as const,
  cases: [{ id: 'label', prompt: 'revision', expected: 'A' }] }

test('unchanged shortcuts, primary inputs and group rows keep their agreement by task identity', async t => {
  const { flow } = commission(t)
  for (const policy of ['specified', 'trial', 'independent', 'repair'] as const) {
    const parent = flow.start({
      ...input, policy, recommendationRequest: 'required', trialSide: 'original', trialRepeats: 2,
      trialMode: 'observe', repairTargetCaseId: 'label',
      materialGroups: [{ ...required, cases: [{ ...required.cases[0], repeats: 3 }] }],
    })
    await flow.cancel(parent.id)
    const parentId = parent.id
    for (const patch of [{ policy }, { trial: input.trial, expected: input.expected }, { materialGroups: [required] }]) {
      const next = flow.start({ parentId, ...patch })
      assert.equal(next.recommendationRequest, 'required')
      assert.equal(next.repairTargetCaseId, 'label')
      assert.deepEqual(developmentAssignments(next), developmentAssignments(parent))
    }
    const changed = flow.start({ parentId, trialRepeats: 0, repairTargetCaseId: parent.trialId, recommendationRequest: 'none' })
    assert.equal(changed.recommendationRequest, 'none')
    assert.equal(changed.repairTargetCaseId, parent.trialId)
    assert.partialDeepStrictEqual(changed, { trialRepeats: 0, trialSide: 'both', trialMode: 'grade' })
  }
})

test('a removed or replaced fault requires a new target, even when a task ID is recycled', async t => {
  const { flow } = commission(t)
  const parent = flow.start({ ...input, policy: 'repair', trialId: 'control',
    repairTargetCaseId: 'label', materialGroups: [required] })
  await flow.cancel(parent.id)
  const parentId = parent.id
  const replacement = { ...required, cases: [{ ...required.cases[0], prompt: 'other' }] }
  for (const materialGroups of [
    [{ ...required, cases: [] }], [replacement], [{ ...required, cases: [] }, { ...required, id: 'elsewhere' }],
  ]) assert.throws(() => flow.start({ parentId, policy: 'repair', materialGroups }), /repairTargetCaseId/)
  assert.equal(flow.start({ parentId, materialGroups: [replacement], repairTargetCaseId: 'label' }).repairTargetCaseId, 'label')
  const swapped = flow.start({ parentId, trial: 'another control', expected: 'B' })
  assert.equal(swapped.repairTargetCaseId, 'label')
  assert.notEqual(swapped.trialId, parent.trialId)
  const switched = flow.start({ parentId, policy: 'trial' })
  assert.equal(switched.repairTargetCaseId, undefined)
  assert.equal(switched.recommendationRequest, 'none')
})

test('replacing the primary input file resets its identity and measurements while editing criteria keeps them', async t => {
  const { flow } = commission(t)
  const files = (value: string) => ({ inputs: { 'invoice.txt': value }, outputs: { 'label.txt': 'A' }, reply: 'optional' as const })
  const parent = flow.start({ ...input, trialId: 'invoice', trialSide: 'original', trialRepeats: 1, fileTask: files('1') })
  await flow.cancel(parent.id)
  const parentId = parent.id
  assert.partialDeepStrictEqual(flow.start({ parentId, expected: 'edited' }), {
    trialId: 'invoice', trialSide: 'original', trialRepeats: 1, expected: 'edited',
  })
  const other = flow.start({ parentId, fileTask: files('2') })
  assert.notEqual(other.trialId, parent.trialId)
  assert.equal(other.expected, undefined)
  assert.equal(other.trialSide, 'selected')
  assert.equal(other.trialRepeats, 0)
})

test('different tasks may check the same input while replacing or clearing a group stays explicit', async t => {
  const { flow, records } = commission(t)
  const parent = flow.start({ ...input, materialGroups: [required] })
  await flow.cancel(parent.id)
  const child = { ...input, parentId: parent.id }
  const optional = { id: 'examples', purpose: 'development' as const, mandatory: false,
    cases: [{ prompt: 'revision', expected: 'B' }] }
  const both = flow.start({ ...child, materialGroups: [{ ...optional, mandatory: true }] })
  assert.deepEqual(both.developmentCases?.map(c => [c.groupId, c.case.expected]).sort(),
    [['contracts', 'A'], ['examples', 'B']])
  assert.equal(new Set(both.developmentCases?.map(c => c.id)).size, 2)
  await flow.cancel(both.id)
  const next = flow.start({ ...child, materialGroups: [{ ...optional, id: 'contracts' }] })
  assert.deepEqual(next.developmentCases?.map(c => [c.case.expected, mandatoryDevelopment(next, c)]), [['B', false]])
  await flow.cancel(next.id)
  const cleared = flow.start({ ...input, parentId: next.id, materialGroups: [{ ...required, cases: [] }] })
  assert.equal(cleared.developmentCases, undefined)
  assert.equal(records.get(parent.id)?.developmentCases?.[0].case.expected, 'A')
})

test('development cases keep their original grant through two continuations', async t => {
  const { flow, records } = commission(t)
  const parent = flow.start({ ...input, materialGroups: [
    { ...required, cases: [...required.cases, { id: 'sibling', prompt: 'second', expected: 'B' }] },
  ] })
  await flow.cancel(parent.id)
  const middle = flow.start({ ...input, parentId: parent.id })
  await flow.cancel(middle.id)
  const final = flow.start({ ...input, parentId: middle.id })
  assert.deepEqual(final.developmentCases?.map(c => c.id), ['label', 'sibling'])
  flow.updateRunControls(parent.id, { action: 'restrict_outbound', outboundPolicy: { remoteModel: false } })
  assert.equal(effectiveMaterialOutbound(final, 'contracts', records).remoteModel, false)
  assert.equal(effectiveMaterialOutbound(final, 'development-inputs', records).remoteModel, true)
  flow.updateRunControls(parent.id, { action: 'revoke_material', groupId: 'contracts' })
  assert.ok(isMaterialGroupRevokedLive(final, 'contracts', records))
  assert.equal(isMaterialGroupRevokedLive(final, 'development-inputs', records), false)
})

test('the search grant for a group does not silently authorize new material with its name', async t => {
  const { flow } = commission(t)
  const group = { id: 'reference', purpose: 'development' as const, cases: [{ prompt: 'new text', expected: 'X' }] }
  const parent = flow.start({ ...input, materialGroups: [
    { ...group, allowOutboundSearch: true, cases: [{ prompt: 'public text', expected: 'X' }] },
  ] })
  await flow.cancel(parent.id)
  const child = flow.start({ ...input, parentId: parent.id, materialGroups: [group] })
  assert.equal(child.materialGroups?.find(g => g.id === group.id)?.allowOutboundSearch, false)
})

test('a retired or optional development case no longer locks an inherited environment', async t => {
  const env = registeredTask(t)
  const { flow } = commission(t)
  const group = { id: 'record', purpose: 'development' as const }
  const parent = flow.start({ ...input, materialGroups: [
    { ...group, cases: [{ id: 'task', prompt: 'record', fileTask: env.fileTask }] },
  ] })
  await flow.cancel(parent.id)
  assert.ok(parent.taskEnvironments?.task)
  env.register('v2')
  const next = { parentId: parent.id }
  assert.throws(() => flow.start(next), { statusCode: 409 })
  const optional = flow.start({ ...next, materialGroups: [{ ...group, mandatory: false }] })
  assert.equal(optional.taskEnvironments, undefined)
  assert.equal(optional.developmentCases?.[0].id, 'task')
  const cleared = flow.start({ ...next, materialGroups: [{ ...group, cases: [] }] })
  assert.equal(cleared.taskEnvironments, undefined)
  assert.equal(cleared.developmentCases, undefined)
  const replacement = flow.start({ ...next, materialGroups: [
    { ...group, cases: [{ id: 'revised', prompt: 'new task', fileTask: env.fileTask }] },
  ] })
  assert.ok(replacement.taskEnvironments?.task)
  assert.notEqual(replacement.taskEnvironments?.task, parent.taskEnvironments?.task)
})

test('HTTP appends independent groups and keeps case IDs and authority when confirming edits', async t => {
  const { flow, records } = commission(t)
  const app = api(flow)
  t.after(() => app.close())
  const url = '/api/customization/runs'
  async function submit(payload: object) {
    const response = await app.inject({ method: 'POST', url, payload })
    assert.equal(response.statusCode, 202, response.body)
    return response.json<Run>()
  }
  assert.equal((await app.inject({ method: 'POST', url, payload: {} })).statusCode, 400)
  const parent = await submit({
    ...input, trial: '  public\n', trialId: 'primary', dailyRequest: 'ordinary', reference: '', deliveryReview: true,
    materialGroups: [
      { purpose: 'development', cases: [{ id: 'catalogue', prompt: 'catalogue', expected: 'OK' }] },
      { id: 'reference', purpose: 'development', mandatory: false, cases: [{ prompt: 'read only' }] },
    ],
  })
  const generated = parent.developmentCases!.find(item => item.id === 'catalogue')!
  const reading = parent.developmentCases!.find(item => item.groupId === 'reference')!
  assert.ok(generated.groupId && reading.id)
  assert.equal(generated.case.id, generated.id)
  assert.ok(mandatoryDevelopment(parent, generated))
  assert.ok(!mandatoryDevelopment(parent, reading))
  records.mutateRun(parent.id, run => {
    run.stage = 'waiting'
    run.replyMode = 'revision'
    run.question = 'Which column?'
    return { persist: true, result: undefined }
  })
  const edit = { parentId: parent.id, answer: '  id\n', expected: 'Pass\n' }
  const planner = flow.runtime.status.planner
  flow.runtime.status.planner = 'another-model'
  assert.equal((await app.inject({ method: 'POST', url, payload: edit })).statusCode, 409)
  flow.runtime.status.planner = planner
  const edited = await submit(edit)
  assert.equal((await submit(edit)).id, edited.id)
  assert.equal(edited.goal, parent.goal)
  assert.equal(edited.dailyRequest, parent.dailyRequest)
  assert.equal(edited.deliveryReview, true)
  assert.equal(edited.trial, '  public\n')
  assert.equal(edited.expected, 'Pass\n')
  assert.equal(edited.reference, '')
  assert.equal(records.requirements(edited)?.reference, '')
  assert.equal(edited.trialId, parent.trialId)
  const [answer] = edited.conversation!.messages
  assert.equal(answer.text, edit.answer)
  assert.equal(answer.inReplyTo, 'Which column?')
  assert.equal(edited.conversation!.previousRunId, parent.id)
  assert.equal(answer.originRunId, undefined) // first submitted with this commission
  assert.equal(answer.runId, edited.id)
  assert.deepEqual(edited.developmentCases, parent.developmentCases)
  assert.equal(edited.materialGroups?.find(g => g.id === generated.groupId)?.sourceRunId, parent.id)
  await flow.cancel(edited.id)
  const next = await submit({ parentId: edited.id, dailyRequest: '' })
  assert.equal(next.dailyRequest, undefined)
  assert.equal(next.deliveryReview, false)
  assert.deepEqual(next.developmentCases, [generated])
  assert.equal(next.materialGroups?.find(g => g.id === generated.groupId)?.sourceRunId, parent.id)
  const opted = await submit({ parentId: edited.id, materialGroups: [{ id: 'reference', purpose: 'development' }] })
  assert.deepEqual(opted.developmentCases?.find(c => c.id === reading.id), reading)
  assert.deepEqual(opted.developmentCases?.find(c => c.id === generated.id), generated)
})

test('the project selection moves independently of a pinned answer, explicit bare or component control', async t => {
  const { flow, records } = commission(t)
  const first = flow.start(input)
  const zip = Uint8Array.of(1)
  const baseline: Run = { ...first, stage: 'ready', restored: true, versionKind: 'bundle',
    skills: [demoSkill], delivery: packageFixture(zip) }
  records.put(baseline, zip)
  assert.equal(records.select({ ...baseline, selectionReview: records.selectionReview(baseline) })?.id, first.id)
  const auto = flow.start({ parentId: first.id })
  assert.equal(auto.baselineId, first.id)
  assert.equal(auto.explicitBaseline, false)
  const bare = flow.start({ parentId: first.id, baselineId: null })
  assert.equal(bare.baselineId, undefined)
  assert.equal(bare.explicitBaseline, true)
  const reused = flow.start({ parentId: first.id, reuseSkill: true })
  assert.equal(reused.trialSide, 'selected')
  assert.equal(reused.baselineId, undefined)
  const pair = flow.start({ parentId: first.id, reuseSkill: true, trialSide: 'both' })
  assert.equal(pair.baselineId, first.id)
  const compare = { parentId: first.id, reuseSkill: true, baselineId: null }
  assert.equal(flow.start(compare).trialSide, 'both')
  assert.equal(flow.start({ ...compare, trialSide: 'selected' }).trialSide, 'selected')
  assert.throws(() => flow.previewVariant(baseline, { bare: true }), /缺少可复测/)
  records.put({ ...bare, stage: 'waiting', replyMode: 'revision', question: 'confirm' })
  const reply = flow.start({ parentId: bare.id, answer: 'yes' })
  assert.equal(reply.baselineId, undefined)
  assert.equal(records.projectSelection(first.id)?.id, first.id)
  records.put({ ...auto, stage: 'waiting', replyMode: 'revision', question: 'confirm' })
  flow.updateRunControls(first.id, { action: 'revoke_material', groupId: 'development-inputs' })
  // This sample was never used in the bundle. Revocation only retires the example.
  for (const parentId of [auto.id, first.id]) {
    const next = flow.start({ parentId })
    assert.equal(next.baselineId, first.id)
    await flow.cancel(next.id)
  }
})

test('obsolete case permissions are rejected before any development material is saved', async t => {
  const { flow, records } = commission(t)
  const app = api(flow)
  t.after(() => app.close())
  const [sample] = required.cases
  const verification = { attempts: 2 }
  for (const legacy of [
    { materialGroups: [{ ...required, purpose: 'user_only' }] },
    { verification },
    { materialGroups: [{ ...required, verification }] },
    { materialGroups: [{ ...required, cases: [{ ...sample, verification }] }] },
    { validation: sample },
    { additionalValidations: [sample] },
    { validationPurpose: 'development' },
  ]) {
    const response = await app.inject({ method: 'POST', url: '/api/customization/runs', payload: { ...input, ...legacy } })
    assert.equal(response.statusCode, 400, response.body)
  }
  assert.deepEqual(records.list(), [])
})
