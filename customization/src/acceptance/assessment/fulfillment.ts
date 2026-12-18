import type { Comparison, EvaluationPolicy } from '../../../contract.ts'
import { conditionTitle } from '../../acceptance-contract.ts'
import { evidenceScope, selectedPlanGaps } from '../../acceptance-evidence.ts'
import { effectiveStatus, invalidFor } from '../../assessment-score.ts'
import { planGaps } from '../../case-plan.ts'
import type { Assessment } from '../../decision-contract.ts'
import type { DecisionContext } from '../../decision-efficiency.ts'
import { requiresIndependentCase, type RequirementCoverage } from '../../evaluation-contract.ts'
import {
  binary, contrastGaps, contrastStatus, independentCases, independentRequirements, needsReplacement, originContrasts,
} from '../../evidence-overlap.ts'
import { repeatEvidence } from '../../repeat-evidence.ts'
import { disputedRows } from '../../requirement-comparison.ts'

type Side = 'candidate' | 'original'
type Findings = { failures: string[]; missing: string[]; limitations: string[] }

function specified(row: Comparison) {
  // A deliberate retest of a user task remains in scope even if it is no longer fresh.
  return (row.kind === 'development' && row.source === 'user') ||
    (row.kind === 'validation' && row.source !== 'agent')
}

export function taskScope(rows: Comparison[], policy: EvaluationPolicy, plans?: DecisionContext) {
  const ablation = rows.some(c => c.kind === 'ablation')
  const cases = policy === 'specified' && !ablation ? rows.filter(specified) : rows
  const independent = policy === 'independent' && !ablation
  const space = independent ? plans?.acceptance : undefined
  const diagnostic = space?.basis?.purpose === 'diagnostic'
  const inconsistent = disputedRows(cases)
  const fresh = independent && !diagnostic ? independentCases(cases) : new Set<Comparison>()
  return { rows, cases, policy, plans, ablation, independent, space, diagnostic, inconsistent, fresh }
}
type Scope = ReturnType<typeof taskScope>

// The duty to measure a second version belongs to the comparison. It must
// neither erase a selected answer nor supply the other version's repeats.
function checkPlan(scope: Scope, side: Side, kind: 'development' | 'validation', findings: Findings) {
  const { cases, policy, plans } = scope
  const validation = kind === 'validation'
  const space = validation ? scope.space : undefined
  const plan = !validation && policy !== 'specified' ? plans?.trialPlan : undefined
  const title = validation ? '独立验收' : '公开试用'
  const { failures, missing } = findings
  const version = side === 'candidate' ? space?.candidate || 1 : 0
  const gaps = space ? selectedPlanGaps({ comparisons: cases }, { ...space, candidate: version }) :
    plan && planGaps({
      ...plan, items: plan.items.map(item => ({ ...item, method: 'selected' })),
    }, cases, version)
  if (gaps) {
    const { remaining, plannedRepeats, measuredRepeats } = gaps.progress
    const absent = []
    if (remaining) absent.push(remaining + ' 个不同输入')
    if (plannedRepeats > measuredRepeats) absent.push((plannedRepeats - measuredRepeats) + ' 次同题复测')
    if (!absent.length && gaps.conditions.size) absent.push('未纳入计划的行为条件')
    if (absent.length) missing.push(title + '仍有' + absent.join('、') + '未核实。')
  }
  const readings = gaps?.readings ?? [...repeatEvidence(cases, side, kind, space?.conditions).values()].flat()
  if (readings.some(r => r.status === 'fail')) failures.push(title + '中有同题复测未通过。')
  if (readings.some(r => r.status === 'uncertain')) missing.push(title + '中有同题复测结果无法核实。')
  if (cases.some((row, index) => row.kind === kind && !invalidFor(row) &&
      (row.repeatRequests?.at(-1)?.total ?? 0) > readings.filter(r => r.comparison === index + 1 &&
        (r.status === 'pass' || r.status === 'fail')).length))
    missing.push(title + '中有追加的同题复测尚未完成。')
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
      !evidence.blockers.has(c.id) && !evidence.replacement.has(c.id) && !evidence.open.has(title)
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
  if (plans?.pendingReviews?.length) missing.push(plans.pendingReviews.length + ' 份预留输入尚未完成验题。')
  const wrongVersion = space && ((selected && !!space.candidate !== (side === 'candidate')) ||
    (plans?.selectedAttempt !== undefined && space.candidate !== plans.selectedAttempt))
  if (space && (space.status !== 'completed' || wrongVersion))
    missing.push('选定版本的独立验收尚未完成或版本记录不一致。')
  if (cases.some(c => c.usedInReview?.length))
    limitations.push('参与过选版或返工反馈的输入只计入回归，不能再次证明独立收益。')
  if (cases.some(c => c.review?.origins?.some(o => o.method === 'unknown' &&
      !independentRequirements(c, space?.conditions, side)?.includes(o.requirement))))
    limitations.push('有判项的样本来源未核实，已从对应独立证据中排除。')
  if (cases.some(c => c.review?.origins?.some(o =>
      originContrasts(o).some(contrast => contrastStatus(c, { ...o, contrast }) !== 'verified'))))
    limitations.push('部分反例未能单独定位所列错误，需结合其他证据核对评分检查的适用范围。')
  if (cases.some(c => binary(c.check.fileTask)))
    limitations.push('二进制文件按指定内容核对，未交给模型生成独立用例或判断场景差异。')
  const invalid = cases.filter(c => c.reassessment?.outcome === 'invalid')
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
    missing.push('有已登记的错误假设仍缺少所需对照，请核对验收缺口。')

  if (wrongVersion) coverage = []
  if (evidence && !coverage.length) coverage = registeredCoverage(scope, side, evidence)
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
      missing.push('有 ' + publicOnly.length + ' 项行为要求只在已有场景核对过，仍缺少独立验证。')
    if (coverage.length && !applicable.length) missing.push('本次没有适用的验收条件，不能确认达标。')
  }
  if (inspectionsOnly) limitations.push('核对范围限于所列实物或记录，未据此判断新输入上的表现。')
  else if (!fresh.size) missing.push('未用新任务验证，已有案例和重复场景不能作为独立证据。')
  else limitations.push('结果仅覆盖本次任务，不能推断其他场景的平均提升。')
  return inspectionsOnly
}

export function fulfillment(scope: Scope, side: Side, coverage: RequirementCoverage[] = [], selected = true) {
  const { cases, rows, policy, ablation, inconsistent, space } = scope
  const findings: Findings = { failures: [], missing: [], limitations: [] }
  const { failures, missing, limitations } = findings
  const scores = cases.map(row => {
    if (invalidFor(row)) return
    if (row.seal || row.sealed || !row[side] || inconsistent.has(row) ||
        (row.review && !['accept', 'overlap'].includes(row.review.status))) return 'uncertain'
    return effectiveStatus(row, side) ?? 'uncertain'
  })
  const passed = scores.filter(s => s === 'pass').length
  const failed = scores.filter(s => s === 'fail').length
  const checked = passed + failed
  const unverified = scores.filter(s => s === 'uncertain').length
  const fresh = new Set(cases.filter((row, i) => scope.fresh.has(row) &&
    (scores[i] === 'pass' || scores[i] === 'fail') &&
    independentRequirements(row, space?.conditions, side)?.length !== 0))
  if (policy === 'trial') limitations.push('仅供试用，不据此判断是否达标或建议采用。')
  if (policy === 'specified') {
    limitations.push('仅核对用户指定的要求，不能推断在其他输入上的表现。')
    if (!ablation && rows.some(row => !specified(row) && (!row.review || row.review.status === 'accept') &&
        effectiveStatus(row, side) === 'fail'))
      limitations.push('指定范围外另有未通过的检查，请核实是否影响实际使用。')
  }
  if (policy === 'repair') limitations.push('修复和退步只按本次两版都执行过的任务判断。')
  if (ablation) limitations.push('组件对照只反映本次任务，不能据此推断改动在其他任务上的效果。')
  if (cases.some(c => c.source === 'agent')) limitations.push('部分任务或判据由模型拟定，请核对它们是否符合你的实际要求。')

  if (failed) failures.push('有 ' + failed + ' 项任务未通过，请核对差异。')
  const sealed = cases.filter(c => c.seal || c.sealed).length
  if (sealed) missing.push(sealed + ' 份任务的答卷仍密封，未用于评分或采纳。')
  if (cases.some(c => c.review && !['accept', 'overlap'].includes(c.review.status)))
    missing.push('案例仍有疑问，请核对验题意见。')
  if (inconsistent.size) missing.push('相同评分输入的判定有冲突，相关结果未计入改善。')
  if (unverified) missing.push('有 ' + unverified + ' 项任务未执行或尚未核实。')
  if (!ablation) {
    checkPlan(scope, side, 'development', findings)
    checkPlan(scope, side, 'validation', findings)
  }
  const inspectionsOnly = scope.independent && independentChecks(scope, side, selected, coverage, fresh, findings)
  if (!checked && !inspectionsOnly)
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
  return { status, issue, gaps, fresh, prefix, summary: { checked, passed, limitations: [...limitations, ...gaps] } }
}
