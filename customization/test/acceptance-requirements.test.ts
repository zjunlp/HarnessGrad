import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { conditionTitle, type AcceptanceProof } from '../src/acceptance-contract.ts'
import {
  acceptanceCoverage, addConditions, assessConditions, evidenceScope, proofIndex,
  recordResults, selectedPlanGaps, workspace,
} from '../src/acceptance-evidence.ts'
import { considerationReport, requirementCapabilities } from '../src/acceptance/requirements/index.ts'
import { planGaps } from '../src/case-plan.ts'

function fixture(): Run {
  return {
    id: 'offline', title: 'offline', createdAt: 1, updatedAt: 1, mode: 'offline', stage: 'validating',
    planner: 'fixture', actor: 'fixture', harnessVersion: '1', activities: [],
    goal: '审核发票。优先使用本地工具。允许不用插件。若安装组件，禁止联网。必须交付说明组件。',
  }
}
const optional = [
  { requirement: '审核发票', description: '行业背景', scope: 'context' },
  { requirement: '优先使用本地工具', description: '本地运行', scope: 'preference' },
  { requirement: '允许不用插件', description: '可沿用原版', scope: 'permission' },
  { requirement: '审核发票', description: '诊断意见', scope: 'diagnostic', method: '私有检查' },
]
const component = {
  requirement: '必须交付说明组件', description: '存在交付件', scope: 'required',
  kind: 'artifact', artifactScope: 'required', method: '查清单',
}
const installed = {
  ...component, requirement: '若安装组件，禁止联网', description: '检查组件实现', artifactScope: 'delivered',
  applicability: '若安装组件', method: '查交付代码',
}
const result = (id: string, status: string, proofIds = ['inventory']) =>
  ({ id, status, reason: '已复核', proofIds })
function inventory(ids: string[], count?: number, changed?: boolean): AcceptanceProof {
  return {
    id: 'inventory', kind: 'inspect_component', summary: '清单', at: 1, status: 'uncertain', conditionIds: ids,
    artifact: { subject: 'inventory', count, changed },
  }
}

test('non-binding statements survive review without entering coverage, proof IDs, or plan obligations', () => {
  const run = fixture()
  const space = workspace(run)
  for (let i = 0; i < 2; i++)
    assert.deepEqual(addConditions(run, space, [...optional, component]).map(c => c.id), ['C1'])
  assert.equal(space.considerations?.length, 4)
  assert.equal(space.notes.length, 1)
  assert.deepEqual(acceptanceCoverage(run, space).map(c => c.requirement), [component.requirement])
  assert.throws(() => addConditions(run, space, [{ ...component, scope: 'permission' }]), /替换/)
  assert.throws(() => addConditions(run, space, [{ ...optional[1], scope: 'required', kind: 'behavior', method: '测试' }]), /非强制/)
  const view = requirementCapabilities(run, space)
  assert.deepEqual(view.preferences?.map(c => c.requirement), ['优先使用本地工具'])
  assert.deepEqual(view.context?.map(c => c.scope), ['context', 'permission'])
  const report = considerationReport(space, value => value.includes('本地') ? '' : value)
  assert.equal(report.considerations?.length, 3)
  assert.doesNotMatch(JSON.stringify(report), /本地|私有检查|诊断意见/)
})

test('binding scope is quoted, validated before registration, and immutable', () => {
  const run = fixture()
  const space = workspace(run)
  assert.throws(() => addConditions(run, space, [{ ...component, scope: undefined }]), /scope/)
  assert.throws(() => addConditions(run, space, [{ ...component, scope: undefined, artifactScope: undefined }]), /scope/)
  assert.equal(space.conditions.length, 0)
  assert.throws(() => addConditions(run, space, [...optional, { ...installed, applicability: '   ' }]), /applicability|原文|非空/)
  assert.equal(space.considerations, undefined)
  assert.deepEqual(space.notes, [])
  assert.throws(() => addConditions(run, space, [{ ...component, artifactScope: undefined }]), /artifactScope/)
  assert.throws(() => addConditions(run, space, [{ ...component, method: undefined }]), /method/)
  addConditions(run, space, [installed])
  assert.throws(() => addConditions(run, space, [{ ...installed, applicability: '允许不用插件' }]), /适用范围/)
  assert.throws(() => addConditions(run, space, [{ ...installed, artifactScope: 'new' }]), /适用范围/)
})

test('multi-passage citations retain authorization, adjacent context and immutable locations', () => {
  const run = fixture()
  run.goal = '核对客户编号。\r\n按资料核对文字。\r\n\r\n只对退货工单适用。'
  run.reference = '不允许改动编号。\n原样保留。\n\n前导零也须保留。'
  const space = workspace(run)
  const passages = [
    { source: 'reference', first: 2, last: 2 },
    { source: 'reference', first: 4, last: 4 },
    { source: 'goal', first: 4, last: 4 },
  ]
  const item = {
    description: '退货编号原样保留', scope: 'required', kind: 'behavior', method: '逐字核对',
    passages, authorityLines: { first: 2, last: 2 },
  }
  assert.throws(() => addConditions(run, space, [{ ...item, authorityLines: undefined }]), /授权/)
  const [condition] = addConditions(run, space, [item])
  assert.equal(condition.requirement, '原样保留。')
  assert.equal(condition.authorityQuote, '按资料核对文字。')
  assert.deepEqual(condition.passages, passages)
  assert.deepEqual(condition.authorityLines, item.authorityLines)
  assert.deepEqual(addConditions(run, space, [item]).map(c => c.id), ['C1'])
})

test('repeated text can be registered directly without line-number hard rejection (§3.1)', () => {
  const run = fixture()
  run.goal = '测试环境允许提交。\n生产环境不允许提交。'
  const space = workspace(run)
  const item = { description: '生产环境限制', scope: 'required', kind: 'behavior', method: '核对提交行为' }
  const [registered] = addConditions(run, space, [{ ...item, requirement: '生产环境不允许提交' }])
  assert.equal(registered.requirement, '生产环境不允许提交')
  const before = requirementCapabilities(run, space).preflight[0]
  assert.equal(before.scope, 'required')
})

test('conditional implementation checks need a linked inventory, mandatory delivery still fails when absent', () => {
  const run = fixture()
  const space = workspace(run)
  addConditions(run, space, [
    { ...installed, artifactScope: 'implementation' },
    { ...installed, artifactScope: 'implementation', applicability: undefined, description: '无条件限制' },
    component,
  ])
  const ids = space.conditions.map(c => c.id)
  space.proofs = [inventory(ids)]
  assert.deepEqual(proofIndex(run, space)[0].notApplicableFor, [])
  space.proofs = [inventory(ids, 0)]
  assert.deepEqual(proofIndex(run, space)[0].notApplicableFor, ['C1'])
  assert.deepEqual(proofIndex(run, space)[0].failedFor, ['C3'])
})

test('preflight reports capabilities for a selected target, with or without a trial plan', () => {
  const run = fixture()
  run.selectedAttempt = 1
  const space = workspace(run)
  addConditions(run, space, [installed, { ...component, artifactScope: 'internal' }])
  const plan = { rationale: '测试', items: [] }
  run.baselineId = 'unknown'
  run.skills = [{ name: 'private-name', markdown: 'private-code', summary: 'private-description' }]
  const preview = requirementCapabilities(run, space)
  assert.deepEqual(requirementCapabilities({ ...run, trialPlan: plan }, space), preview)
  assert.equal(preview.capabilities.components, 'available')
  assert.equal(preview.capabilities.baselineKnown, false)
  assert.match(JSON.stringify(preview.preflight[1]), /无法读取实现/)
  assert.doesNotMatch(JSON.stringify(preview), /private-/)
  delete run.skills
  assert.equal(requirementCapabilities(run, space).capabilities.components, 'unknown')
})

test('conditional installation and changes have distinct subjects, and neither proves internal code', () => {
  const run = fixture()
  const space = workspace(run)
  addConditions(run, space, [
    installed,
    { ...installed, description: '新增部分', artifactScope: 'new' },
    { ...component, artifactScope: 'internal' },
  ])
  const ids = space.conditions.map(c => c.id)
  const receipt = inventory(ids, 1, false)
  const file: AcceptanceProof = { ...receipt, id: 'file', artifact: { subject: 'contents', changed: false } }
  space.proofs = [receipt, file]
  const [list, contents] = proofIndex(run, space)
  assert.deepEqual(list.notApplicableFor, ['C2'])
  assert.deepEqual(contents.usableFor, ['C1'])
  assert.deepEqual(assessConditions(run, space, [
    result('C1', 'not_applicable'), result('C2', 'not_applicable'), result('C3', 'passed', ['file']),
  ], 'record').saved, ['C2'])
  assert.deepEqual(assessConditions(run, space, [
    result('C1', 'passed', ['file']), result('C3', 'unverified', []),
  ], 'complete').pending, [])
  assert.deepEqual(space.conditions.map(c => c.status), ['passed', 'not_applicable', 'unverified'])
})

test('a linked empty inventory is decisive even if omitted, downgraded, or misreported', () => {
  for (const status of ['unverified', 'missing', 'error', 'clarify', 'passed', 'not_applicable', undefined]) {
    const run = fixture()
    const space = workspace(run)
    addConditions(run, space, [component, installed])
    space.proofs.push(inventory(['C1', 'C2'], 0))
    assert.deepEqual(proofIndex(run, space)[0].failedFor, ['C1'])
    assert.deepEqual(proofIndex(run, space)[0].notApplicableFor, ['C2'])
    const submitted = assessConditions(run, space, [
      ...(status ? [result('C1', status, [])] : []), result('C2', 'not_applicable'),
    ], 'complete')
    assert.equal(!!submitted.error, status === 'passed' || status === 'not_applicable')
    assert.deepEqual(submitted.confirmedMissing, ['C1'])
    assert.deepEqual(space.conditions.map(c => c.status), ['failed', 'not_applicable'])
    assert.deepEqual(space.conditions[0].proofIds, ['inventory'])
    space.conditions[0].status = 'unverified'
    assert.equal(acceptanceCoverage(run, space)[0].status, 'failed')
  }
})

test('unknown, failed, unlinked and unseen inspections cannot settle a required item', () => {
  const run = fixture()
  const space = workspace(run)
  addConditions(run, space, [component, installed])
  const empty = inventory(['C1', 'C2'], 0)
  for (const proof of [inventory(['C1', 'C2']), inventory([], 0), { ...empty, status: 'error' as const }]) {
    space.proofs = [proof]
    assert.deepEqual(proofIndex(run, space)[0].notApplicableFor, [])
    assert.equal(evidenceScope(run, space).currentStatus(space.conditions[0]), 'missing')
  }
  space.proofs = [empty]
  const attempt = assessConditions(run, space, [result('C1', 'unverified', [])], 'record', 0)
  assert.ok(attempt.error)
  assert.equal(attempt.confirmedMissing, undefined)
  assert.equal(space.conditions[0].reason, undefined)
})

test('only a genuine contradictory delivery receipt invalidates an empty inventory', () => {
  const run = fixture()
  const space = workspace(run)
  addConditions(run, space, [component, installed])
  const empty = inventory(['C1', 'C2'], 0, false)
  const file: AcceptanceProof = {
    ...empty, id: 'catalog', authorActivity: true, artifact: { subject: 'contents' },
  }
  space.proofs = [empty, file]
  assert.deepEqual(proofIndex(run, space)[1].usableFor, [])
  assert.equal(acceptanceCoverage(run, space)[0].status, 'failed')
  assert.deepEqual(proofIndex(run, space)[0].notApplicableFor, ['C2'])
  file.comparedDelivery = true
  assert.deepEqual(proofIndex(run, space)[0].notApplicableFor, [])
  assert.equal(evidenceScope(run, space).missingDeliverables.size, 0)
  assert.deepEqual(assessConditions(run, space, [
    result('C1', 'passed', ['catalog']), result('C2', 'not_applicable'),
  ], 'record').saved, [])
})

test('one-sided fulfillment preserves paired progress, repeats and the original plan', () => {
  const run = fixture()
  run.selectedAttempt = 1
  const space = workspace(run)
  const [condition] = addConditions(run, space, [{ scope: 'required', kind: 'behavior', requirement: '审核发票', description: '格式', method: '逐项核对' }])
  const item = {
    id: 'V1', capability: '格式', purpose: '核对', evidence: '比对字段', category: 'routine' as const,
    method: 'paired' as const, count: 1, conditionIds: ['C1'], repeats: 0,
  }
  space.casePlan = { rationale: '格式核对', items: [item] }
  run.comparisons = [{
    planId: 'V1', planSample: 1, source: 'user', kind: 'validation',
    check: { label: '核对', purpose: '核对', prompt: '样例', expected: '已核对', match: 'exact' },
    review: { status: 'accept', reason: '有效', covers: [conditionTitle(condition)] },
    candidate: { output: '已核对', durationMs: 1, skillRead: true },
    candidateVerdict: { status: 'pass', reason: '一致' },
  }]
  recordResults(run, space)
  assert.equal(assessConditions(run, space, [result('C1', 'passed', [space.proofs[0].id])], 'complete').error, undefined)
  assert.equal(selectedPlanGaps(run, space)?.conditions.has('C1'), false)
  assert.equal(acceptanceCoverage(run, space)[0].status, 'passed')
  assert.equal(planGaps(space.casePlan, run.comparisons, 1, space).progress.remaining, 1)
  assert.equal(item.method, 'paired')
  item.repeats = 1
  assert.equal(acceptanceCoverage(run, space)[0].status, 'unverified')
})

test('a joint behavior cites user requirements and cannot absorb another behavior after registration', () => {
  const run = { ...fixture(), goal: '导出原编号和金额。两者必须在同一份文件中。' }
  const space = workspace(run)
  const behavior = {
    requirement: '导出原编号和金额', description: '导出编号', scope: 'required', kind: 'behavior', method: '逐列核对',
  }
  const joint = {
    ...behavior, requirement: '两者必须在同一份文件中', description: '一份文件包含两列', sameInputAs: ['C2', 'C1'],
  }
  assert.throws(() => addConditions(run, space, [behavior, joint]), /sameInputAs/)
  assert.equal(space.conditions.length, 0)
  const ids = [behavior, { ...behavior, description: '导出金额' }]
  addConditions(run, space, ids)
  assert.throws(() => addConditions(run, space, [{ ...joint, scope: 'diagnostic' }]), /sameInputAs/)
  assert.throws(() => addConditions(run, space, [{ ...joint, kind: 'source' }]), /sameInputAs/)
  const [claim] = addConditions(run, space, [joint])
  assert.deepEqual(claim.sameInputAs, ['C1', 'C2'])
  assert.equal(claim.requirement, joint.requirement)
  assert.ok(claim.requirementVersion)
  assert.throws(() => addConditions(run, space, [{ ...joint, sameInputAs: ['C1'] }]), /不能更改/)
  assert.deepEqual(addConditions(run, space, [joint]), [claim])
})
