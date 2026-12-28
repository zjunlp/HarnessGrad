import type { Comparison, Run } from '../../../contract.ts'
import { conditionTitle, type AcceptanceCondition } from '../../acceptance-contract.ts'
import { evidenceScope } from '../../acceptance-evidence.ts'
import { criterionTiming, effectiveStatus, isUngradedTrial } from '../../assessment-score.ts'
import { checkScope, commissionProgress, matchesAssignment, requirementGaps } from '../../case-obligations.ts'
import type { Assessment, ObservationCounts } from '../../decision-contract.ts'
import type { DecisionContext } from '../../decision-efficiency.ts'
import { requiresIndependentCase, type RequirementCoverage } from '../../evaluation-contract.ts'
import {
  binary, contrastStatus, originContrasts,
} from '../../evidence-overlap.ts'
import { currentDisputes, statusWithDisputes } from '../../field/disputes.ts'
import { repeatEvidence } from '../../repeat-evidence.ts'
import { disputedRows } from '../../requirement-comparison.ts'
import { singleTrialSide } from '../../experiment-summary.ts'
import { developmentAssignments, type DevelopmentCommission } from '../../public-cases.ts'
import { usesDailyRequest } from '../../usage-scenarios.ts'

type Side = 'candidate' | 'original'
type Findings = { failures: string[]; missing: string[]; limitations: string[] }
export type ScopePlans = Run | (DecisionContext & DevelopmentCommission & Pick<Partial<Run>, 'coverage' | 'stoppedWithoutTarget'>)

export function counts(): ObservationCounts {
  return { passed: 0, failed: 0, unverified: 0, unmeasured: 0, notApplicable: 0 }
}

export function observe(counts: ObservationCounts, row: Comparison, side: Side, status?: 'pass' | 'fail' | 'uncertain') {
  if (status === 'pass') counts.passed++
  else if (status === 'fail') counts.failed++
  else if (!row[side] && !row.executionIds?.[side] && !row.error) counts.unmeasured++
  else {
    const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
    if (verdict?.findings?.length && verdict.findings.every(f => f.outcome === 'not_applicable') &&
        effectiveStatus(row, side) === undefined) counts.notApplicable++
    else counts.unverified++
  }
}

export function taskScope(rows: Comparison[], plans?: ScopePlans, coverage = plans?.coverage) {
  // A standalone replay can retain only private tasks or regressions.
  const ablation = !!plans?.variant || rows.some(c => c.kind === 'ablation')
  const assignments = developmentAssignments(plans ?? {})
  const mandatory = assignments.filter(ref => ref.mandatory)
  const cases = rows
  const review = !ablation && !!(plans?.deliveryReview || plans?.acceptance || coverage?.length ||
    rows.some(row => row.kind === 'validation'))
  const space = review ? plans?.acceptance : undefined
  const field = plans?.acceptance?.field
  const reviewCoverage = field?.report?.coverage
  const inconsistent = disputedRows(cases)
  const disputes = currentDisputes({ comparisons: rows }, field)
  const read = statusWithDisputes(disputes, rows)
  const scopes = new Map(cases.map(row => [row, checkScope(row,
    (row.kind === 'development' || row.kind === 'ablation') && plans
      ? mandatory.some(ref => matchesAssignment(row, ref, plans)) : undefined,
  )]))
  const registered = new Set(space?.conditions.map(conditionTitle))
  for (const row of cases) {
    if (scopes.get(row) === 'exploration' && row.review?.covers?.some(title => registered.has(title)))
      scopes.set(row, 'registered')
  }
  // Released coverage can also bind a case to a checked requirement without
  // duplicating the complete plan on each comparison.
  if (review) for (const item of coverage ?? []) {
    if (item.status === 'not_applicable') continue
    for (const index of [...item.checks, ...item.independent]) {
      const row = rows[index - 1]
      if (scopes.get(row) === 'exploration') scopes.set(row, 'registered')
    }
  }
  const advisory = new Set(cases.filter(row => scopes.get(row) === 'exploration'))
  const ungraded = new Set(cases.filter(isUngradedTrial))
  return { rows, cases, mandatory, plans, ablation, review, space, reviewCoverage,
    inconsistent, scopes, advisory, ungraded, read, disputes }
}
type Scope = ReturnType<typeof taskScope>

// An additional answer is an observation under its own receipt, even
// when the user did not request a minimum number of repeats.
function checkRepeats(
  scope: Scope, side: Side, kind: Comparison['kind'], findings: Findings, repeats: ObservationCounts,
) {
  const { cases } = scope
  const title = kind === 'validation' ? '独立复核' : kind === 'development' ? '公开试用' : '复测'
  const { failures, missing, limitations } = findings
  const readings = [...repeatEvidence(cases, side, kind, scope.space?.conditions, undefined, scope.read).values()].flat()
  const observed = readings.filter(r => {
    const first = cases[r.comparison - 1]
    const repeat = first.repetitions?.[r.repeat - 1]
    return !scope.ungraded.has(first) && repeat && !isUngradedTrial(repeat)
  })
  for (const r of observed) {
    const first = cases[r.comparison - 1]
    const row = first.repetitions?.[r.repeat - 1]
    if (row && r.status !== 'observed') observe(repeats, row, side, r.status)
  }
  if (observed.some(r => scope.advisory.has(cases[r.comparison - 1]) && r.status !== 'pass'))
    limitations.push(title + '的探索性检查有同题复测未通过或未核实，请核对相应适用范围。')
  const required = observed.filter(r => !scope.advisory.has(cases[r.comparison - 1]))
  if (required.some(r => r.status === 'fail')) failures.push(title + '中有同题复测未通过。')
  if (required.some(r => r.status === 'uncertain')) missing.push(title + '中有同题复测结果无法核实。')
  if (cases.some((row, index) => row.kind === kind && !isUngradedTrial(row) &&
      (row.repeatRequests?.at(-1)?.total ?? 0) > observed.filter(r => r.comparison === index + 1 &&
        (r.status === 'pass' || r.status === 'fail')).length))
    limitations.push(title + '中有追加的同题复测尚未完成。')
}

// A directly bound check can have a grade before a proof list is saved.
// Never infer a named result from a whole answer, a similar prompt or its origin.
function conditionResult(scope: Scope, row: Comparison | undefined, side: Side, title: string, c?: AcceptanceCondition) {
  if (!row?.[side] || scope.inconsistent.has(row) || isUngradedTrial(row) || criterionTiming(row) !== 'prior' ||
      (row.review && !['accept', 'overlap'].includes(row.review.status)) ||
      (c?.dailyRequest && !usesDailyRequest(row.check, c.dailyRequest))) return
  const result = scope.read(row, side, title)
  if (c?.verification !== 'stability' || result !== 'pass') return result
  const repeats = repeatEvidence([row], side, row.kind, [c], undefined, scope.read).get(row)
  if (repeats?.some(r => r.failedFor.includes(c.id))) return 'fail'
  return repeats?.some(r => r.measuredFor.includes(c.id)) && !repeats.some(r => r.unresolvedFor.includes(c.id))
    ? 'pass' : 'uncertain'
}

// A selected-side inspection cannot attest to the source, implementation,
// execution or research of the alternative. A behavior check can be shared
// only when the alternative was scored on the same condition.
function baselineCoverage(scope: Scope, coverage: RequirementCoverage[], missing: string[]) {
  const { cases, space } = scope
  const behavior = space?.conditions.filter(c => c.kind === 'behavior') ?? []
  const inspections = space?.conditions.some(c => c.kind !== 'behavior') ||
    coverage.some(c => c.kinds?.some(kind => kind !== 'behavior'))
  if (inspections) missing.push('缺少针对该版本的非行为条件核对。')
  const scored = (row: Comparison | undefined, title: string, c?: AcceptanceCondition) => {
    const result = conditionResult(scope, row, 'original', title, c)
    return result === 'pass' || result === 'fail'
  }
  const unsupported = behavior.length
    ? behavior.filter(c => !cases.some(row => scored(row, conditionTitle(c), c)))
    : coverage.filter(r => requiresIndependentCase(r) && ![...r.checks, ...r.independent].some(id =>
        scored(cases[id - 1], r.requirement)))
  if (unsupported.length) missing.push('有 ' + unsupported.length + ' 项行为要求缺少本版本对应的计分结果。')
}

export function conditionStatus(scope: Scope, c: AcceptanceCondition, evidence: ReturnType<typeof evidenceScope>) {
  if (c.kind !== 'behavior' || c.proofIds?.length || c.status !== 'passed' || evidence.blockers.has(c.id))
    return evidence.currentStatus(c)
  const side = scope.space?.candidate ? 'candidate' : 'original'
  const title = conditionTitle(c)
  return scope.cases.some(row => row.review?.covers?.includes(title) &&
    conditionResult(scope, row, side, title, c) === 'pass') ? 'passed' : 'unverified'
}

// Summaries may be requested before the grouped coverage snapshot has
// been persisted. Never let those calls silently omit registered checks.
function registeredCoverage(scope: Scope, evidence: ReturnType<typeof evidenceScope>): RequirementCoverage[] {
  return (scope.space?.conditions ?? []).map(c => {
    const status = conditionStatus(scope, c, evidence)
    return {
      requirement: c.requirement, source: c.source ?? 'goal', checks: [], independent: [],
      kinds: [c.kind ?? 'behavior'],
      status: status === 'error' || status === 'clarify' ? 'unverified' : status,
    }
  })
}

function reviewChecks(
  scope: Scope, side: Side, selected: boolean, coverage: RequirementCoverage[],
  findings: Findings,
) {
  const { cases, plans, space } = scope
  const { failures, missing, limitations } = findings
  const wrongVersion = space && ((selected && !!space.candidate !== (side === 'candidate')) ||
    (plans?.selectedAttempt !== undefined && space.candidate !== plans.selectedAttempt))
  if ((plans?.deliveryReview && !space) || (space && (space.status !== 'completed' || wrongVersion)))
    missing.push('选定版本的独立验收尚未完成或版本记录不一致。')
  if (cases.some(c => c.review?.origins?.some(o => o.method === 'unknown')))
    limitations.push('有判项的样本来源未核实。')
  const controls = cases.flatMap(c => c.review?.origins?.flatMap(o =>
    originContrasts(o).map(contrast => contrastStatus(c, o, contrast))) ?? [])
  const joint = controls.filter(c => c === 'joint').length
  const same = controls.filter(c => c === 'indistinguishable').length
  const missingControl = controls.filter(c => c === 'unverified').length
  if (joint) limitations.push(joint + ' 次评分检查通过联合判项识别了错误，不能单独归因。')
  if (same) limitations.push(same + ' 次评分检查无法区分正反样例，未据此判定答题失败。')
  if (missingControl) limitations.push(missingControl + ' 次评分检查尚未证实能识别指定错误。')
  if (cases.some(c => binary(c.check.fileTask)))
    limitations.push('二进制文件仅按实际可读取、核对的范围报告。')
  const evidence = selected && !wrongVersion && space ? evidenceScope({ comparisons: cases }, space) : undefined

  if (wrongVersion) coverage = []
  if (evidence && !coverage.length) coverage = registeredCoverage(scope, evidence)
  const daily = plans?.dailyRequest
  if (daily && !cases.some(row => !row.error && row[side] && usesDailyRequest(row.check, daily)))
    limitations.push('用户指定的日常请求尚未按原话实测。')
  const applicable = coverage.filter(r => r.status !== 'not_applicable')
  const inspectionsOnly = !!applicable.length && applicable.every(r => !requiresIndependentCase(r))
  if (!selected) baselineCoverage(scope, coverage, missing)
  else {
    // A retained, attributable counterexample survives a missing opinion.
    // Post-answer diagnostics and unassigned failures cannot locate a defect.
    const counterexample = space?.conditions.some(c => c.kind !== 'behavior' &&
      evidence?.blockers.get(c.id)?.some(b => b.reason === 'fail'))
    if (counterexample || coverage.some(r => r.status === 'failed'))
      failures.push('有验收条件未通过，请查看对应证据。')
    const gaps = coverage.filter(r => r.status === 'missing' || r.status === 'unverified')
    if (gaps.length) {
      const labels = { behavior: '任务表现', artifact: '交付物或实现', source: '资料来源', execution: '执行过程', research: '研究记录' }
      const kinds = new Set(gaps.flatMap(r => r.kinds ?? ['behavior' as const]))
      const subjects = [...kinds].map(k => labels[k]).join('、')
      missing.push('有 ' + gaps.length + ' 项要求缺测或未能核实' + (subjects ? '，涉及' + subjects : '') + '。')
    }
    if (coverage.length && !applicable.length) missing.push('本次没有适用的验收条件，不能确认达标。')
  }
  if (inspectionsOnly) limitations.push('核对范围限于所列实物或记录，未据此判断新输入上的表现。')
  else limitations.push('结果仅覆盖本次任务，不能推断其他场景的平均提升。')
  return inspectionsOnly
}

export function omittedSide(scope: Scope, row: Comparison, side: Side) {
  if (row[side] || row.executionIds?.[side] || (side === 'original' ? row.originalVerdict : row.candidateVerdict)) return false
  const planned = singleTrialSide({ variant: scope.plans?.variant }, row)
  return !!planned && planned !== side
}

export function firstResult(scope: Scope, row: Comparison, side: Side, read = scope.read) {
  if (scope.ungraded.has(row)) return
  if (omittedSide(scope, row, side)) return
  if (!row[side] || scope.inconsistent.has(row) ||
      (row.review && !['accept', 'overlap'].includes(row.review.status))) return 'uncertain'
  return read(row, side) ?? 'uncertain'
}

export function fulfillment(scope: Scope, side: Side, coverage: RequirementCoverage[] = [], selected = true) {
  const { cases, rows, ablation, inconsistent, space, advisory, ungraded } = scope
  const findings: Findings = { failures: [], missing: [], limitations: [] }
  const { failures, missing, limitations } = findings
  const omitted = new Set(cases.filter(row => omittedSide(scope, row, side)))
  const nonBlocking = (row: Comparison) =>
    advisory.has(row) || ungraded.has(row) || omitted.has(row)
  const scores = cases.map(row => firstResult(scope, row, side))
  const observations = { first: counts(), repeats: counts() }
  for (const [i, row] of cases.entries()) {
    if (!ungraded.has(row) && !omitted.has(row)) observe(observations.first, row, side, scores[i])
  }
  const passed = scores.filter(s => s === 'pass').length
  const failed = scores.filter(s => s === 'fail').length
  const checked = passed + failed
  const unverified = scores.filter(s => s === 'uncertain').length
  const required = cases.filter(row => !nonBlocking(row))
  const blocking = scores.filter((_, i) => !nonBlocking(cases[i]))
  const omittedOriginalOnly = side === 'candidate' && omitted.size
  const violations = blocking.filter(s => s === 'fail').length
  const unknown = blocking.filter(s => s === 'uncertain').length
  if (scope.mandatory.length) limitations.push('指定案例按委托的输入、判据和执行版本核对，探索性任务单独列示。')
  if (scope.plans?.repairTargetCaseId) limitations.push('指定故障的首答、复答及其他任务分别记录。')
  if (!ablation && !scope.review) {
    const daily = scope.plans?.dailyRequest
    if (daily) {
      const answers = cases.filter(row => row[side] && !row.error && usesDailyRequest(row.check, daily))
      if (!answers.length) limitations.push('用户指定的日常请求未按原话完成实测，不能据此判断日常效果。')
      else if (!answers.some(row => {
        const status = firstResult(scope, row, side)
        return status === 'pass' || status === 'fail'
      })) limitations.push('已按用户指定的日常请求作答，尚无可核实的评分。')
    }
  }
  if (ablation) limitations.push('组件对照只反映本次任务，不能据此推断改动在其他任务上的效果。')
  if (cases.some(c => c.source === 'agent')) limitations.push('部分任务或判据由模型拟定，请核对它们是否符合你的实际要求。')
  if (omittedOriginalOnly)
    limitations.push('另有 ' + omittedOriginalOnly + ' 项仅测起始版的检查未在候选版运行。')

  const explored = cases.filter(row => advisory.has(row) && !omitted.has(row) && !ungraded.has(row))
  if (explored.length)
    limitations.push('有 ' + explored.length + ' 项探索性检查未绑定必检要求，其中未通过 ' +
      (failed - violations) + ' 项，未核实 ' + (unverified - unknown) + ' 项。')
  if (violations) failures.push('有 ' + violations + ' 项任务未通过，请核对差异。')
  if (required.some(c => c.review && !['accept', 'overlap'].includes(c.review.status)))
    missing.push('案例仍有疑问，请核对验题意见。')
  if (required.some(row => inconsistent.has(row))) missing.push('相同评分输入的判定有冲突，相关结果未计入改善。')
  if (unknown) {
    const answered = required.filter((row, i) => blocking[i] === 'uncertain' && row[side]).length
    if (answered) missing.push('有 ' + answered + ' 项任务已收到答卷，结论尚未核实。')
    if (unknown > answered) missing.push('有 ' + (unknown - answered) + ' 项任务没有可用答卷。')
  }
  for (const kind of new Set(cases.map(c => c.kind)))
    checkRepeats(scope, side, kind, findings, observations.repeats)
  // A quantity request constrains the number of answers, not their grade.
  if (selected && scope.plans && 'id' in scope.plans)
    missing.push(...requirementGaps(commissionProgress(scope.plans, rows).requirements, false))
  const inspectionsOnly = scope.review && reviewChecks(scope, side, selected, coverage, findings)
  const assigned = required.length || scope.mandatory.some(ref => ref.mode === 'grade' &&
    ((selected && ref.side === 'selected') || ref.side === 'both' || ref.side === side)) || space?.conditions.length || coverage.length
  if (assigned && !blocking.some(s => s === 'pass' || s === 'fail') && !inspectionsOnly && !missing.length)
    missing.push('尚无必检要求的确定结果。')
  const gaps = [...new Set([...failures, ...missing])]
  const status: Assessment['fulfillment'] = !assigned && !gaps.length ? 'notAssessed' :
    failures.length ? 'unmet' : missing.length ? 'unverified' : 'met'
  const issue = gaps[0]
  const subject = ablation ? '组合调整后' : side === 'candidate' ? '定制版' : '起始版本'
  const prefix = unverified
    ? subject + '计分首答通过 ' + passed + ' 项，未通过 ' + failed + ' 项，未核实 ' + unverified + ' 项。'
    : checked ? subject + '计分首答通过 ' + passed + ' / ' + checked + ' 项。' : ''
  return { status, issue, gaps, prefix, observations,
    summary: { checked, passed, limitations: [...limitations, ...gaps] } }
}
