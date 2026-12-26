import type { Comparison, EvaluationPolicy, Run } from '../../../contract.ts'
import { conditionTitle } from '../../acceptance-contract.ts'
import { evidenceScope, selectedPlanGaps } from '../../acceptance-evidence.ts'
import { effectiveStatus, invalidFor } from '../../assessment-score.ts'
import { advisoryExperiment } from '../../case-obligations.ts'
import { planGaps } from '../../case-plan.ts'
import type { Assessment, ObservationCounts } from '../../decision-contract.ts'
import type { DecisionContext } from '../../decision-efficiency.ts'
import { requiresIndependentCase, type RequirementCoverage } from '../../evaluation-contract.ts'
import {
  binary, contrastGaps, contrastStatus, independentCases, independentMeasurements, independentRequirements,
  needsReplacement, originContrasts,
} from '../../evidence-overlap.ts'
import { repeatEvidence } from '../../repeat-evidence.ts'
import { disputedRows } from '../../requirement-comparison.ts'
import { triggerMeasured, usesDailyRequest } from '../../usage-scenarios.ts'

type Side = 'candidate' | 'original'
type Findings = { failures: string[]; missing: string[]; limitations: string[]; advisoryGaps: string[] }
export type ScopePlans = DecisionContext & Pick<Partial<Run>, 'repairTargetCaseId' | 'decision'>

export function counts(): ObservationCounts {
  return { passed: 0, failed: 0, unverified: 0, unmeasured: 0, invalid: 0, notApplicable: 0 }
}

export function observe(counts: ObservationCounts, row: Comparison, side: Side, status?: 'pass' | 'fail' | 'uncertain' | 'invalid') {
  if (status === 'invalid' || invalidFor(row)) counts.invalid++
  else if (status === 'pass') counts.passed++
  else if (status === 'fail') counts.failed++
  else if (!row[side] && !row.error) counts.unmeasured++
  else {
    const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
    if (verdict?.findings?.length && verdict.findings.every(f => f.outcome === 'not_applicable') &&
        effectiveStatus(row, side) === undefined) counts.notApplicable++
    else counts.unverified++
  }
}

function specified(row: Comparison) {
  // A deliberate retest of a user task remains in scope even if it is no longer fresh.
  return (row.kind === 'development' && row.source === 'user') ||
    (row.kind === 'validation' && row.source !== 'agent')
}

export function taskScope(rows: Comparison[], policy: EvaluationPolicy, plans?: ScopePlans) {
  // A standalone replay can retain only private tasks or regressions.
  const ablation = !!(plans?.variant || plans?.omitSkill) || rows.some(c => c.kind === 'ablation')
  const cases = policy === 'specified' && !ablation ? rows.filter(specified) : rows
  const independent = policy === 'independent' && !ablation && (plans?.deliveryReview !== false || Boolean(plans?.acceptance))
  const space = independent ? plans?.acceptance : undefined
  const diagnostic = false
  const inconsistent = disputedRows(cases)
  const fresh = independent && !diagnostic ? independentCases(cases) : new Set<Comparison>()
  const advisory = new Set(cases.filter(row => advisoryExperiment(
    row, row.kind === 'validation' ? space?.casePlan : plans?.trialPlan, space?.conditions,
  )))
  for (const row of advisory) fresh.delete(row)
  return { rows, cases, policy, plans, ablation, independent, space, diagnostic, inconsistent, fresh, advisory }
}
type Scope = ReturnType<typeof taskScope>

// The duty to measure a second version belongs to the comparison. It must
// neither erase a selected answer nor supply the other version's repeats.
function checkPlan(
  scope: Scope, side: Side, kind: 'development' | 'validation', findings: Findings, repeats: ObservationCounts,
) {
  const { cases, policy, plans } = scope
  const validation = kind === 'validation'
  const space = validation ? scope.space : undefined
  const plan = !validation && policy !== 'specified' ? plans?.trialPlan : undefined
  const title = validation ? '独立验收' : '公开试用'
  const { failures, missing, limitations, advisoryGaps } = findings
  const version = side === 'candidate' ? space?.candidate || 1 : 0
  const gaps = space ? selectedPlanGaps({ comparisons: cases }, { ...space, candidate: version }) :
    plan && planGaps({
      ...plan, items: plan.items.map(item => ({ ...item, method: 'selected' })),
    }, cases, version)
  if (gaps) {
    const { committedRemaining, committedRepeatsRemaining } = gaps
    const absent = []
    if (committedRemaining) absent.push(committedRemaining + ' 个不同输入')
    if (committedRepeatsRemaining) absent.push(committedRepeatsRemaining + ' 次同题复测')
    if (!absent.length && gaps.committedConditions.size) absent.push('未核实的必检行为条件')
    if (absent.length) missing.push(title + '仍有至少 ' + absent.join('、') + '未核实。')
    if (gaps.advisoryGaps.length) advisoryGaps.push(...gaps.advisoryGaps)
    if (gaps.progress.remaining > committedRemaining ||
        gaps.progress.plannedRepeats - gaps.progress.measuredRepeats > committedRepeatsRemaining)
      limitations.push(title + '的自拟实验尚未全部完成，结论仅覆盖已测范围。')
  }
  const observed = gaps?.readings ?? [...repeatEvidence(cases, side, kind, space?.conditions).values()].flat()
  for (const r of observed) {
    const row = cases[r.comparison - 1].repetitions?.[r.repeat - 1]
    if (row) observe(repeats, row, side, r.status)
  }
  const readings = observed.filter(r => !scope.advisory.has(cases[r.comparison - 1]))
  if (readings.some(r => r.status === 'fail')) failures.push(title + '中有同题复测未通过。')
  if (readings.some(r => r.status === 'uncertain')) missing.push(title + '中有同题复测结果无法核实。')
  if (cases.some((row, index) => row.kind === kind && !invalidFor(row) && !scope.advisory.has(row) &&
      (row.repeatRequests?.at(-1)?.total ?? 0) > readings.filter(r => r.comparison === index + 1 &&
        (r.status === 'pass' || r.status === 'fail')).length))
    limitations.push(title + '中有追加的同题复测尚未完成。')
}

// A selected-side inspection cannot attest to the source, implementation,
// execution or research of the alternative. A behavior check can be shared
// only when the alternative actually faced the same independent condition.
function baselineCoverage(scope: Scope, coverage: RequirementCoverage[], fresh: Set<Comparison>, missing: string[]) {
  const { cases, space } = scope
  const behavior = space?.conditions.filter(c => c.kind === 'behavior') ?? []
  const inspections = space?.conditions.some(c => c.kind !== 'behavior') ||
    coverage.some(c => c.kinds?.some(kind => kind !== 'behavior'))
  if (inspections) missing.push('缺少针对该版本的非行为条件核对。')
  const unsupported = behavior.length
    ? behavior.filter(c => !cases.some(row => fresh.has(row) &&
        independentRequirements(row, space?.conditions, 'original')?.includes(conditionTitle(c)) &&
        measured(row, 'original', conditionTitle(c))))
    : coverage.filter(r => requiresIndependentCase(r) && !r.independent.some(id => {
        const row = cases[id - 1]
        return fresh.has(row) &&
          (independentRequirements(row, undefined, 'original')?.includes(r.requirement) ?? true)
      }))
  if (unsupported.length) missing.push('有 ' + unsupported.length + ' 项行为要求缺少本版本独立实测的证据。')
}

function measured(row: Comparison, side: Side, title: string) {
  const status = effectiveStatus(row, side, title)
  return status === 'pass' || status === 'fail'
}

// Summaries may be requested before the grouped coverage snapshot has
// been persisted. Never let those calls silently omit registered checks.
function registeredCoverage(scope: Scope, side: Side, evidence: ReturnType<typeof evidenceScope>): RequirementCoverage[] {
  const { space, cases } = scope
  if (!space?.conditions.length) return []
  return space.conditions.map(c => {
    const title = conditionTitle(c)
    const independent = cases.flatMap((row, i) => evidence.independent.has(row) && row[side] &&
      independentRequirements(row, space.conditions, side)?.includes(title) &&
      measured(row, side, title) ? [i + 1] : [])
    const status = c.kind === 'behavior' && !c.proofIds?.length && c.status === 'passed' && independent.length &&
      !evidence.blockers.has(c.id) && !evidence.replacement.has(c.id)
      ? 'passed' : evidence.currentStatus(c)
    return {
      requirement: c.requirement, source: c.source ?? 'goal', checks: [], independent,
      kinds: [c.kind ?? 'behavior'],
      status: status === 'error' || status === 'clarify' ? 'unverified' : status,
    }
  })
}

function independentChecks(
  scope: Scope, side: Side, selected: boolean, coverage: RequirementCoverage[], fresh: Set<Comparison>,
  findings: Findings,
) {
  const { cases, plans, diagnostic, space } = scope
  const { failures, missing, limitations } = findings
  if (diagnostic) missing.push('本轮只用于私有诊断，尚未完成独立终审。')
  const wrongVersion = space && ((selected && !!space.candidate !== (side === 'candidate')) ||
    (plans?.selectedAttempt !== undefined && space.candidate !== plans.selectedAttempt))
  if (space && (space.status !== 'completed' || wrongVersion))
    missing.push('选定版本的独立验收尚未完成或版本记录不一致。')
  if (cases.some(c => c.review?.origins?.some(o => o.method === 'unknown' &&
      !independentRequirements(c, space?.conditions, side)?.includes(o.requirement))))
    limitations.push('有判项的样本来源未核实，已从对应独立证据中排除。')
  const controls = cases.flatMap(c => c.review?.origins?.flatMap(o =>
    originContrasts(o).map(contrast => contrastStatus(c, { ...o, contrast }))) ?? [])
  const joint = controls.filter(c => c === 'joint').length
  const same = controls.filter(c => c === 'indistinguishable').length
  const missingControl = controls.filter(c => c === 'unverified').length
  if (joint) limitations.push(joint + ' 次评分检查通过联合判项识别了错误，不能单独归因。')
  if (same) limitations.push(same + ' 次评分检查无法区分正反样例，未据此判定答题失败。')
  if (missingControl) limitations.push(missingControl + ' 次评分检查尚未证实能识别指定错误。')
  if (cases.some(c => binary(c.check.fileTask)))
    limitations.push('二进制文件仅按实际可读取、核对的范围报告。')
  const invalid = cases.filter(c => !scope.advisory.has(c) && c.reassessment?.outcome === 'invalid')
  if (invalid.length) limitations.push('有 ' + invalid.length + ' 项任务存在经复核确认无效的判据，已排除相关判定。')
  if (invalid.some(row => {
    const affected = row.reassessment?.affected?.length
      ? row.reassessment.affected : (row.review?.covers ?? row.check.requirements)
    if (affected?.length) return affected.some(r => needsReplacement(cases, r, side, space?.conditions))
    const behavior = coverage.filter(requiresIndependentCase)
    return !behavior.length || behavior.some(r => !r.independent.some(id => fresh.has(cases[id - 1])))
  })) missing.push('被排除的判据仍需其他独立任务验证对应要求。')
  const evidence = selected && !wrongVersion && space ? evidenceScope({ comparisons: cases }, space) : undefined
  if ((evidence?.open ?? contrastGaps(cases, side, space)).size)
    limitations.push('部分错误假设尚未通过对照核实，请检查剩余风险。')

  if (wrongVersion) coverage = []
  if (evidence && !coverage.length) coverage = registeredCoverage(scope, side, evidence)
  const daily = plans?.dailyRequest
  if (daily) {
    const observed = [...fresh].some(row => {
      if (!usesDailyRequest(row.check, daily)) return false
      const titles = independentMeasurements(row, space?.conditions, side)
      return triggerMeasured(daily, space?.conditions, titles, true)
    })
    if (!observed) {
      missing.push('用户指定的日常请求未在独立任务中按原话完成实测。')
    }
  }
  const applicable = coverage.filter(r => r.status !== 'not_applicable')
  const inspectionsOnly = !!applicable.length && applicable.every(r => !requiresIndependentCase(r))
  if (!selected) baselineCoverage(scope, coverage, fresh, missing)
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
    const publicOnly = coverage.filter(r => r.status === 'passed' && requiresIndependentCase(r) &&
      !r.independent.some(id => fresh.has(cases[id - 1])))
    if (publicOnly.length)
      limitations.push('有 ' + publicOnly.length + ' 项行为要求只在已有场景核对过，尚无独立新任务验证，不能据此推断泛化表现。')
    if (coverage.length && !applicable.length) missing.push('本次没有适用的验收条件，不能确认达标。')
  }
  if (inspectionsOnly) limitations.push('核对范围限于所列实物或记录，未据此判断新输入上的表现。')
  else if (!fresh.size) limitations.push('本次未追加独立新验证任务，结论仅覆盖已核实的现有案例，不能推断新场景泛化效果。')
  else limitations.push('结果仅覆盖本次任务，不能推断其他场景的平均提升。')
  return inspectionsOnly
}

export function firstResult(scope: Scope, row: Comparison, side: Side) {
  if (invalidFor(row)) return
  // Ungraded observation-only rows have no verdict and are not scored checks.
  if (row.observeOnly && !row.originalVerdict && !row.candidateVerdict) return
  // Never ignore an actual measurement on this side due to initial single-side intent.
  const measuredHere = Boolean(row[side] || (side === 'original' ? row.originalVerdict : row.candidateVerdict))
  // Only an unmeasured candidate side on an intentionally originalOnly check is non-blocking.
  if (!measuredHere && side === 'candidate' && row.originalOnly) return
  if (!row[side] || scope.inconsistent.has(row) ||
      (row.review && !['accept', 'overlap'].includes(row.review.status))) return 'uncertain'
  return effectiveStatus(row, side) ?? 'uncertain'
}

export function fulfillment(scope: Scope, side: Side, coverage: RequirementCoverage[] = [], selected = true) {
  const { cases, rows, policy, ablation, inconsistent, space, advisory } = scope
  const findings: Findings = { failures: [], missing: [], limitations: [], advisoryGaps: [] }
  const { failures, missing, limitations, advisoryGaps } = findings
  const observeOnlyUngraded = (row: Comparison) =>
    Boolean(row.observeOnly && !row.originalVerdict && !row.candidateVerdict)
  const omittedOnCandidate = (row: Comparison) =>
    Boolean(side === 'candidate' && row.originalOnly && !row.candidate && !row.candidateVerdict)
  const nonBlocking = (row: Comparison) =>
    advisory.has(row) || observeOnlyUngraded(row) || omittedOnCandidate(row)
  const scores = cases.map(row => firstResult(scope, row, side))
  const observations = { first: counts(), repeats: counts() }
  for (const [i, row] of cases.entries()) {
    if (!observeOnlyUngraded(row)) observe(observations.first, row, side, scores[i])
  }
  const passed = scores.filter(s => s === 'pass').length
  const failed = scores.filter(s => s === 'fail').length
  const checked = passed + failed
  const unverified = scores.filter(s => s === 'uncertain').length
  const required = cases.filter(row => !nonBlocking(row))
  const blocking = scores.filter((_, i) => !nonBlocking(cases[i]))
  const omittedOriginalOnly = cases.filter(row => !advisory.has(row) && omittedOnCandidate(row)).length
  const violations = blocking.filter(s => s === 'fail').length
  const unknown = blocking.filter(s => s === 'uncertain').length
  const fresh = new Set(cases.filter((row, i) => scope.fresh.has(row) &&
    (scores[i] === 'pass' || scores[i] === 'fail') &&
    independentMeasurements(row, space?.conditions, side)?.length !== 0))
  if (policy === 'trial') limitations.push('仅供试用，不据此判断是否达标或建议采用。')
  if (policy === 'specified') {
    limitations.push('仅核对用户指定的要求，不能推断在其他输入上的表现。')
    if (!ablation && rows.some(row => !specified(row) && (!row.review || row.review.status === 'accept') &&
        effectiveStatus(row, side) === 'fail'))
      limitations.push('指定范围外另有未通过的检查，请核实是否影响实际使用。')
  }
  if (policy === 'repair') limitations.push('修复和退步只按本次两版都执行过的任务判断。')
  if (policy === 'independent' && !ablation && !scope.independent)
    limitations.push('未委托交付版独立复核，结论仅覆盖本次研发实测范围。')
  if (ablation) limitations.push('组件对照只反映本次任务，不能据此推断改动在其他任务上的效果。')
  if (cases.some(c => c.source === 'agent')) limitations.push('部分任务或判据由模型拟定，请核对它们是否符合你的实际要求。')
  if (omittedOriginalOnly)
    limitations.push('另有 ' + omittedOriginalOnly + ' 项仅测起始版的检查未在候选版运行。')

  if (advisory.size)
    limitations.push('另有 ' + advisory.size + ' 项探索性检查未绑定必检要求，其中未通过 ' +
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
  if (!ablation) {
    checkPlan(scope, side, 'development', findings, observations.repeats)
    checkPlan(scope, side, 'validation', findings, observations.repeats)
  }
  const inspectionsOnly = scope.independent && independentChecks(scope, side, selected, coverage, fresh, findings)
  if (!blocking.some(s => s === 'pass' || s === 'fail') && !inspectionsOnly)
    missing.push(policy === 'specified' ? '尚无用户指定的可核对要求。' : '尚无可用于判断的任务。')

  const skipped = policy === 'trial' || ablation
  const gaps = skipped ? [] : [...failures, ...missing]
  const status: Assessment['fulfillment'] = skipped ? 'notAssessed' :
    failures.length ? 'unmet' : missing.length ? 'unverified' : 'met'
  const issue = policy === 'trial' ? '本次仅试用，请核对实际交付结果。' :
    ablation ? '请对照组件调整前后的回答，再决定是否采用改动。' : gaps[0]
  const subject = ablation ? '组合调整后' : side === 'candidate' ? '定制版' : '起始版本'
  const prefix = unverified && policy !== 'trial'
    ? subject + '首答通过 ' + passed + ' 项，未通过 ' + failed + ' 项，未核实 ' + unverified + ' 项。'
    : checked ? subject + '首答通过 ' + passed + ' / ' + checked + ' 项。' : ''
  return { status, issue, gaps, advisoryGaps, fresh, prefix, observations,
    summary: { checked, passed, limitations: [...limitations, ...gaps] } }
}
