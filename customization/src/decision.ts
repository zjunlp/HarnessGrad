import type { Comparison, EvaluationPolicy, Run, Skill } from '../contract.ts'
import { differentScope, effectiveStatus } from './assessment-score.ts'
import { disputedRows, requirementChanges, summarizeChanges } from './requirement-comparison.ts'
import { componentChanges, observedChange } from './contrast.ts'
import { contrastScope } from './contrast-contract.ts'
import type { Assessment } from './decision-contract.ts'
import { planGaps } from './case-plan.ts'
import { caseKey } from './records.ts'
import {
  binary,
  contrastGaps,
  contrastStatus,
  needsReplacement,
  independentCases,
  independentRequirements,
  invalidFor,
} from './evidence-overlap.ts'
import { requiresIndependentCase, type RequirementCoverage } from './evaluation-contract.ts'

export function components(run?: Run): Skill[] {
  return run?.skills ?? (run?.skill ? [run.skill] : [])
}

function specified(c: Comparison) {
  // A user may deliberately rerun an old private check. It can still attest
  // to a specified result, even though it is not fresh evidence.
  return (
    (c.kind === 'development' && c.source === 'user') || (c.kind === 'validation' && c.source !== 'agent')
  )
}

function key(c: Comparison) {
  return caseKey(c.check.prompt, c.check.fileTask)
}

function independentGain(row: Comparison) {
  const before = row.originalVerdict
  const independent = independentRequirements(row)
  if (!before?.findings) {
    // An aggregate failure might be entirely due to a repeated condition.
    return (
      effectiveStatus(row, 'original') === 'fail' &&
      effectiveStatus(row, 'candidate') === 'pass' &&
      independent?.length === row.review?.covers?.length
    )
  }
  return independent?.some(
    (r) => effectiveStatus(row, 'original', r) === 'fail' && effectiveStatus(row, 'candidate', r) === 'pass',
  )
}

type Plans = Pick<Run, 'trialPlan' | 'acceptance'>
type Configurations = { baseline: Skill[]; candidate: Skill[] }

// The delivery record carries aggregate gaps only. In particular the
// evaluator's targets and reasoning must not be included in the ZIP.
function planLimitations(
  rows: Comparison[],
  candidate: boolean,
  plans: Plans | undefined,
  policy: EvaluationPolicy,
  limitations: string[],
) {
  let planIssue: string | undefined
  let repeatFailed = false
  function check(title: string, plan: Plans['trialPlan'], space?: Plans['acceptance']) {
    if (!plan) return
    const gaps = planGaps(plan, rows, candidate ? 1 : 0, space)
    const { remaining, plannedRepeats, measuredRepeats } = gaps.progress
    const missing: string[] = []
    if (remaining) missing.push(remaining + ' 个不同输入')
    if (plannedRepeats > measuredRepeats) missing.push((plannedRepeats - measuredRepeats) + ' 次同题复测')
    if (!missing.length && gaps.conditions.size) missing.push('未纳入计划的行为条件')
    if (missing.length) {
      limitations.push(title + '仍有' + missing.join('、') + '未核实。')
      planIssue = '评测计划未完成，请核对未测范围。'
    }
    if (gaps.repeatFailed) {
      repeatFailed = true
      limitations.push(title + '中有同题复测未通过，不能确认稳定满足要求。')
    }
  }
  check('公开试用', plans?.trialPlan)
  if (policy === 'independent') check('独立验收', plans?.acceptance?.casePlan, plans?.acceptance)
  return { planIssue, repeatFailed }
}

function evidenceForDecision(
  comparisons: Comparison[],
  policy: EvaluationPolicy,
  candidate: boolean,
  coverage?: RequirementCoverage[],
  plans?: Plans,
) {
  const ablation = comparisons.some((c) => c.kind === 'ablation')
  const cases = policy === 'specified' && !ablation ? comparisons.filter(specified) : comparisons
  const side = candidate ? 'candidate' : 'original'
  const inconsistent = disputedRows(cases)
  const scores = cases.map((c) => (inconsistent.has(c) ? 'uncertain' : effectiveStatus(c, side)))
  const checked = scores.filter((s) => s === 'pass' || s === 'fail').length
  const passed = scores.filter((s) => s === 'pass').length
  // A missing baseline judgment can make a comparison inconclusive without
  // invalidating an independently checked answer to a specified task.
  const uncertain = cases.some(
    (c, i) =>
      c.error ||
      c.reassessment?.outcome === 'unresolved' ||
      (!invalidFor(c) && (!scores[i] || scores[i] === 'uncertain')),
  )
  const disputed = cases.some(
    (c) => c.review && c.review.status !== 'accept' && c.review.status !== 'overlap',
  )
  const independent = policy === 'independent' && !ablation ? independentCases(cases) : new Set<Comparison>()
  const diagnostic = policy === 'independent' && plans?.acceptance?.basis?.purpose === 'diagnostic'
  const fresh = new Set(cases.filter((c) => !diagnostic && independent.has(c) && independentRequirements(c)?.length !== 0))
  // Direct inspections can establish a source, delivery or execution
  // requirement. Unknown legacy kinds still require independent tasks.
  const inspectionsOnly =
    policy === 'independent' && !!coverage?.length && coverage.every((row) => !requiresIndependentCase(row))
  const invalid = cases.filter((c) => c.reassessment?.outcome === 'invalid')
  const missingReplacement = invalid.some((row) => {
    const affected = row.reassessment?.affected?.length
      ? row.reassessment.affected
      : (row.review?.covers ?? row.check.requirements)
    if (!affected?.length) {
      const behavior = coverage?.filter(requiresIndependentCase)
      return !behavior?.length || behavior.some((r) => r.status !== 'passed' || !r.independent.length)
    }
    return affected.some((r) => needsReplacement(cases, r, side))
  })
  const gaps = coverage?.filter((row) => row.status === 'missing' || row.status === 'unverified') ?? []
  const publicOnly =
    coverage?.filter(
      (row) =>
        row.status === 'passed' &&
        requiresIndependentCase(row) &&
        !row.independent.some((id) => fresh.has(cases[id - 1])),
    ) ?? []
  const limitations: string[] = []
  if (policy === 'trial') limitations.push('仅供试用，不据此判断是否达标或建议采用。')
  if (policy === 'specified') {
    limitations.push('仅核对用户指定的要求，不能推断在其他输入上的表现。')
    if (
      !ablation &&
      comparisons.some(
        (row) =>
          !specified(row) &&
          (!row.review || row.review.status === 'accept') &&
          effectiveStatus(row, side) === 'fail',
      )
    )
      limitations.push('指定范围外另有未通过的检查，请核实是否影响实际使用。')
  }
  if (policy === 'repair') limitations.push('修复和退步只按本次两版都执行过的任务判断。')
  if (policy === 'independent' && !ablation) {
    if (diagnostic) limitations.push('本轮只用于私有诊断，不能据此确认终审通过或独立收益。')
    if (cases.some((c) => c.usedInReview?.length))
      limitations.push('参与过选版或返工反馈的输入只计入回归，不能再次证明独立收益。')
    if (cases.some((c) => c.review?.origins?.some((o) => o.method === 'unknown')))
      limitations.push('有判项的样本来源未核实，已从对应独立证据中排除。')
    if (cases.some((c) => c.review?.origins?.some((o) => o.contrast && contrastStatus(c, o) !== 'verified')))
      limitations.push('部分输入或评分检查无法单独排除所列错误假设，已从对应独立证据中排除。')
    if (invalid.length)
      limitations.push('有 ' + invalid.length + ' 项任务存在经复核确认无效的判据，已排除相关判定。')
    if (cases.some((c) => binary(c.check.fileTask)))
      limitations.push('二进制文件按指定内容核对，未交给模型生成独立用例或判断场景差异。')
    // Only aggregate counts enter the portable delivery summary.
    if (gaps.length)
      limitations.push('有 ' + gaps.length + ' 项要求缺测或未能核实。请核对已有证据和适用范围。')
    if (publicOnly.length)
      limitations.push('有 ' + publicOnly.length + ' 项行为要求只在已有场景核对过，仍缺少独立验证。')
    if (inspectionsOnly) limitations.push('核对范围限于所列实物或记录，未据此判断新输入上的表现。')
    else if (!fresh.size) limitations.push('未用新任务验证，已有案例和重复场景不能作为独立证据。')
    else limitations.push('结果仅覆盖本次任务，不能推断其他场景的平均提升。')
  }
  const { planIssue, repeatFailed } = planLimitations(
    comparisons, candidate, ablation ? undefined : plans, policy, limitations,
  )
  const conflict = inconsistent.size > 0
  if (conflict) limitations.push('相同的评分输入得到了不同判定，相关结果未计入改善。')
  if (uncertain && policy !== 'trial') limitations.push('有任务未完成或无法判断，不能据此确认改善。')
  if (ablation) limitations.push('组件对照只反映本次任务，不能据此推断改动在其他任务上的效果。')
  if (cases.some((c) => c.source === 'agent'))
    limitations.push('部分任务或判据由模型拟定，请核对它们是否符合你的实际要求。')
  if (disputed) limitations.push('指定的案例存在验题疑问，需核对后再决定。')
  const subject = ablation ? '组合调整后' : candidate ? '定制版' : '起始版本'
  const unverified = cases.filter(
    (c, i) => !invalidFor(c) && scores[i] !== 'pass' && scores[i] !== 'fail',
  ).length
  const prefix =
    unverified && policy !== 'trial'
      ? `${subject}通过 ${passed} 项，未通过 ${checked - passed} 项，未核实 ${unverified} 项。`
      : checked
        ? subject + '通过 ' + passed + ' / ' + checked + ' 项。'
        : ''
  const summary = { checked, passed, limitations }
  let issue: string | undefined
  if (policy === 'trial') issue = '本次仅试用，请核对实际交付结果。'
  else if (ablation) issue = '请对照组件调整前后的回答，再决定是否采用改动。'
  else if (!cases.length && !inspectionsOnly)
    issue = policy === 'specified' ? '尚无用户指定的可核对要求。' : '尚无可用于判断的任务。'
  else if (disputed) issue = '案例仍有疑问，请核对验题意见。'
  else if (conflict) issue = '相同评分输入的判定有冲突，请核对评分依据。'
  else if (uncertain) issue = '证据不足，请检查未完成或尚未判定的任务。'
  else if (passed < checked) issue = '仍有未满足的要求，请核对差异后再决定。'
  else if (policy === 'independent' && coverage?.some((r) => r.status === 'failed'))
    issue = '有验收条件未通过，请查看对应证据。'
  else if (repeatFailed) issue = '同题复测未通过，请核对多次执行的差异。'
  else if (diagnostic) issue = '本轮为私有诊断，尚未完成独立终审。'
  else if (policy === 'independent' && contrastGaps(cases, side).size)
    issue = '有已登记的错误假设未获得有效的独立对照，请核对验收缺口。'
  else if (planIssue) issue = planIssue
  else if (policy === 'independent' && missingReplacement)
    issue = '被排除的判据仍需其他独立任务验证对应要求。'
  else if (policy === 'independent' && gaps.length) issue = '尚有要求缺测或未能核实，请查看覆盖情况。'
  else if (policy === 'independent' && publicOnly.length) issue = '仍有行为要求缺少独立验证。'
  else if (policy === 'independent' && !fresh.size && !inspectionsOnly) issue = '仍需未参与改进的任务验证。'

  const failed = repeatFailed ||
    cases.some(
      (row, i) => scores[i] === 'fail' && (!row.review || ['accept', 'overlap'].includes(row.review.status)),
    ) ||
    (policy === 'independent' && coverage?.some((r) => r.status === 'failed'))
  const assessment: Assessment = {
    fulfillment:
      policy === 'trial' || ablation ? 'notAssessed' : failed ? 'unmet' : issue ? 'unverified' : 'met',
    comparison: 'notCompared',
    contribution: 'notCompared',
    gains: 0,
    losses: 0,
    independentGains: 0,
  }
  return { summary, cases, fresh, prefix, issue, inconsistent, assessment }
}

export function originalSummary(
  comparisons: Comparison[],
  policy: EvaluationPolicy = 'independent',
  coverage?: RequirementCoverage[],
  plans?: Plans,
) {
  const { summary, prefix, issue, assessment } = evidenceForDecision(comparisons, policy, false, coverage, plans)
  if (policy === 'repair' && assessment.fulfillment === 'met') assessment.fulfillment = 'unverified'
  const reason = issue ?? (policy === 'repair' ? '尚未复现需要修复的错误，请补充可复现的输入。' : undefined)
  return {
    ...summary,
    assessment,
    decision: reason ? ('review' as const) : ('keep' as const),
    conclusion:
      prefix +
      (reason ??
        (policy === 'specified'
          ? '起始版本已满足本次指定要求，建议保留。'
          : '起始版本通过本次独立核对，建议保留。')),
  }
}

// Compare like-for-like judgments only. When a task fails on both sides,
// a fixed condition and a new regression can coexist in the same task.
function compareCases(evidence: ReturnType<typeof evidenceForDecision>, configurations?: Configurations) {
  const { assessment, cases, inconsistent, fresh } = evidence
  const changes = configurations && componentChanges(configurations.baseline, configurations.candidate)
  const changed = new Set(
    changes
      ?.filter((item) => !(item.parts.length === 1 && item.parts[0] === 'source'))
      .map((item) => item.name),
  )
  if (changes) assessment.scope = contrastScope(changes)
  const repeat = assessment.scope === 'unchanged' || assessment.scope === 'sourceOnly'
  const requirements = !repeat && summarizeChanges(requirementChanges(cases, inconsistent))
  if (requirements) assessment.requirements = requirements
  const gains = new Set<Comparison>()
  const independent = new Set<Comparison>()
  let paired = false
  let incomplete = false
  let observed = false
  for (const row of cases) {
    if (invalidFor(row)) continue
    // A planned single-sided check can establish fulfillment, never a gain.
    if (row.planId && row.candidateOnly && !row.original && !row.originalVerdict) continue
    const before = effectiveStatus(row, 'original')
    const after = effectiveStatus(row, 'candidate')
    if (
      inconsistent.has(row) ||
      differentScope(row) ||
      (row.review && !['accept', 'overlap'].includes(row.review.status)) ||
      (configurations && (!row.original || !row.candidate)) ||
      !before ||
      !after ||
      before === 'uncertain' ||
      after === 'uncertain'
    ) {
      incomplete = true
      continue
    }
    paired = true
    if (repeat) continue
    const titles =
      row.originalVerdict?.findings && row.candidateVerdict?.findings
        ? (row.review?.covers ??
          row.check.requirements ??
          row.originalVerdict.findings.map((f) => f.requirement))
        : []
    const moved = (from: 'pass' | 'fail', to: 'pass' | 'fail') =>
      (before === from && after === to) ||
      titles.some(
        (r) => effectiveStatus(row, 'original', r) === from && effectiveStatus(row, 'candidate', r) === to,
      )
    if (moved('pass', 'fail')) assessment.losses++
    if (!moved('fail', 'pass')) continue
    gains.add(row)
    if (fresh.has(row) && independentGain(row)) independent.add(row)
    if (configurations && observedChange(row, configurations.baseline, configurations.candidate, changed))
      observed = true
  }
  assessment.gains = gains.size
  assessment.independentGains = independent.size
  assessment.comparison = repeat
    ? 'repeat'
    : gains.size && assessment.losses
      ? 'mixed'
      : assessment.losses
        ? 'loss'
        : gains.size
          ? 'gain'
          : !paired || incomplete
            ? 'inconclusive'
            : 'tie'
  assessment.contribution = repeat ? 'unchanged' : observed ? 'observed' : 'unverified'
  return { gains, independent, incomplete, repeat }
}

export function resultSummary(
  comparisons: Comparison[],
  policy: EvaluationPolicy = 'independent',
  coverage?: RequirementCoverage[],
  configurations?: Configurations,
  plans?: Plans,
) {
  const results = evidenceForDecision(comparisons, policy, true, coverage, plans)
  const { summary, cases, prefix, issue, assessment } = results
  const { gains, independent, incomplete, repeat } = compareCases(results, configurations)
  const target = cases.find((c) => c.kind === 'development')
  if (policy === 'repair' && assessment.fulfillment === 'met' && (!target || !gains.has(target)))
    assessment.fulfillment = 'unverified'
  const { limitations } = summary
  if (!configurations) limitations.push('缺少两侧组件清单，无法判断实际变更范围或组件贡献。')
  else if (repeat) limitations.push('两侧部署内容与执行要求一致，只能观察重复作答的波动。')
  else if (assessment.contribution === 'observed')
    limitations.push('改善任务中观察到变更组件被加载、读取或成功调用，不能据此确定改善原因。')
  else if (gains.size) limitations.push('改善任务中未确认变更组件被加载、读取或成功调用，组件贡献尚未核实。')
  if (incomplete && !issue) limitations.push('部分任务无法对照，已有成绩仅说明各自的完成情况。')
  if (assessment.losses) limitations.push('有 ' + assessment.losses + ' 项出现退步，建议保留起始版本。')

  function assess() {
    if (issue) return issue
    if (assessment.losses || assessment.requirements?.regressed)
      return '有已测要求出现退步，请核对差异后再决定。'
    if (repeat) return '两侧使用相同的运行内容，不能据此建议更换版本。'
    if (policy === 'specified') return
    if (incomplete) return '对照证据不完整，请核对两侧的评分范围与结果。'
    if (policy === 'repair') {
      if (!target || !gains.has(target)) return '首个已知错误尚未复现并修复。'
      const targetKey = key(target)
      const preserved = cases.some(
        (c) =>
          effectiveStatus(c, 'original') === 'pass' &&
          effectiveStatus(c, 'candidate') === 'pass' &&
          c.review?.status !== 'overlap' &&
          key(c) !== targetKey,
      )
      if (!preserved) return '已知错误已修复。请另提供起始版本已通过的不同案例，核对有无退步。'
    }
    if (policy === 'independent') {
      if (!cases.length) return '已核实所列要求，缺少可比较的两版结果。'
      if (assessment.comparison === 'inconclusive')
        return '已核实选定版本的表现，缺少起始版本的可比结果。'
      if (!gains.size) return '独立核对已达标，未观察到新增收益，建议保留起始版本。'
      if (!independent.size && !(configurations && [...gains].some((c) => c.kind === 'development')))
        return '独立核对已达标，未在独立条件上观察到改善。'
    }
  }
  const reason = assess()
  const conclusion =
    reason ??
    (policy === 'specified'
      ? '已满足本次指定要求，可按这些要求试用。'
      : policy === 'repair'
        ? '已修复首个已知错误，所测对照未见退步，建议试用。'
        : independent.size
          ? '在独立任务中观察到改善，建议试用此版本。'
          : '公开试用中观察到改善，独立核对已达标，尚未确认独立任务上的额外收益。可在已测范围内试用。')
  return {
    ...summary,
    assessment,
    decision: reason ? ('review' as const) : ('recommend' as const),
    conclusion: prefix + conclusion,
  }
}
