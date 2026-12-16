import type { Comparison, EvaluationPolicy, Run, Skill } from '../contract.ts'
import { caseKey } from './records.ts'
import { binary, independentCases } from './evidence-overlap.ts'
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

function evidence(
  comparisons: Comparison[],
  policy: EvaluationPolicy,
  candidate: boolean,
  coverage?: RequirementCoverage[],
) {
  const ablation = comparisons.some((c) => c.kind === 'ablation')
  const cases = policy === 'specified' && !ablation ? comparisons.filter(specified) : comparisons
  const verdict = (c: Comparison) => (candidate ? c.candidateVerdict : c.originalVerdict)
  const checked = cases.filter((c) => verdict(c)?.status === 'pass' || verdict(c)?.status === 'fail').length
  const passed = cases.filter((c) => verdict(c)?.status === 'pass').length
  const uncertain = cases.some(
    (c) =>
      c.error ||
      !c.originalVerdict ||
      c.originalVerdict.status === 'uncertain' ||
      !verdict(c) ||
      verdict(c)?.status === 'uncertain',
  )
  const disputed = cases.some(
    (c) => c.review && c.review.status !== 'accept' && c.review.status !== 'overlap',
  )
  // An unrelated private task cannot supply the gain for a different
  // requirement. A later check may establish coverage on its actual answer.
  const independent = independentCases(cases)
  const fresh = cases.filter(
    (c, i) =>
      independent.has(c) &&
      (c.review?.covers?.length !== 0 || coverage?.some((r) => r.independent.includes(i + 1))),
  )
  const gaps = coverage?.filter((row) => row.status === 'missing' || row.status === 'unverified') ?? []
  const publicOnly =
    coverage?.filter(
      (row) =>
        row.status === 'passed' &&
        requiresIndependentCase(row) &&
        row.checks.length &&
        !row.independent.length,
    ) ?? []
  const limitations: string[] = []
  if (policy === 'trial') limitations.push('仅供试用，不据此判断是否达标或建议采用。')
  if (policy === 'specified') limitations.push('仅核对用户指定的要求，不能推断在其他输入上的表现。')
  if (policy === 'repair') limitations.push('修复和退步只按本次两版都执行过的任务判断。')
  if (policy === 'independent' && !ablation) {
    if (cases.some((c) => binary(c.check.fileTask)))
      limitations.push('二进制文件按指定内容核对，未交给模型生成独立用例或判断场景差异。')
    // Only aggregate counts enter the portable delivery summary.
    if (gaps.length)
      limitations.push('有 ' + gaps.length + ' 项要求缺测或未能核实。请核对已有证据和适用范围。')
    if (publicOnly.length)
      limitations.push('有 ' + publicOnly.length + ' 项行为要求只在已有场景核对过，仍缺少独立验证。')
    if (!fresh.length) limitations.push('未用新任务验证，已有案例和重复场景不能作为独立证据。')
    else limitations.push('结果仅覆盖本次任务，不能推断其他场景的平均提升。')
  }
  if (uncertain && policy !== 'trial') limitations.push('有任务未完成或无法判断，不能据此确认改善。')
  if (ablation) limitations.push('组件对照只反映本次任务，不能据此推断改动在其他任务上的效果。')
  if (cases.some((c) => c.source === 'agent'))
    limitations.push('部分任务或判据由模型拟定，请核对它们是否符合你的实际要求。')
  if (disputed) limitations.push('指定的案例存在验题疑问，需核对后再决定。')
  const subject = ablation ? '组合调整后' : candidate ? '定制版' : '起始版本'
  const prefix = checked ? subject + '通过 ' + passed + ' / ' + checked + ' 项。' : ''
  const summary = { checked, passed, limitations }
  let issue: string | undefined
  if (policy === 'trial') issue = '本次仅试用，请核对实际交付结果。'
  else if (ablation) issue = '请对照组件调整前后的回答，再决定是否采用改动。'
  else if (!cases.length)
    issue = policy === 'specified' ? '尚无用户指定的可核对要求。' : '尚无可用于判断的任务。'
  else if (disputed) issue = '案例仍有疑问，请核对验题意见。'
  else if (uncertain) issue = '证据不足，请检查未完成或尚未判定的任务。'
  else if (passed < checked) issue = '仍有未满足的要求，请核对差异后再决定。'
  else if (policy === 'independent' && coverage?.some((r) => r.status === 'failed'))
    issue = '有验收条件未通过，请查看对应证据。'
  else if (policy === 'independent' && gaps.length) issue = '尚有要求缺测或未能核实，请查看覆盖情况。'
  else if (policy === 'independent' && publicOnly.length) issue = '仍有行为要求缺少独立验证。'
  else if (policy === 'independent' && !fresh.length) issue = '仍需未参与改进的任务验证。'
  return { summary, cases, fresh, prefix, issue }
}

export function originalSummary(
  comparisons: Comparison[],
  policy: EvaluationPolicy = 'independent',
  coverage?: RequirementCoverage[],
) {
  const { summary, prefix, issue } = evidence(comparisons, policy, false, coverage)
  const reason = issue ?? (policy === 'repair' ? '尚未复现需要修复的错误，请补充可复现的输入。' : undefined)
  return {
    ...summary,
    decision: reason ? ('review' as const) : ('keep' as const),
    conclusion:
      prefix +
      (reason ??
        (policy === 'specified'
          ? '起始版本已满足本次指定要求，建议保留。'
          : '起始版本通过本次独立核对，建议保留。')),
  }
}

export function resultSummary(
  comparisons: Comparison[],
  policy: EvaluationPolicy = 'independent',
  coverage?: RequirementCoverage[],
) {
  const { summary, cases, fresh, prefix, issue } = evidence(comparisons, policy, true, coverage)
  const gained = (c: Comparison) =>
    c.originalVerdict?.status === 'fail' && c.candidateVerdict?.status === 'pass'
  const lost = cases.filter(
    (c) => c.originalVerdict?.status === 'pass' && c.candidateVerdict?.status === 'fail',
  )
  const { limitations } = summary
  if (!cases.some((c) => c.candidate?.skillRead))
    limitations.push('未确认作答时加载、读取或调用了插件，不能把差异归因于插件。')
  if (lost.length) limitations.push('有 ' + lost.length + ' 项出现退步，建议保留起始版本。')

  function assess() {
    if (issue) return issue
    if (policy === 'repair') {
      const target = cases.find((c) => c.kind === 'development')
      if (!target || !gained(target)) return '首个已知错误尚未复现并修复。'
      const targetKey = key(target)
      const preserved = cases.some(
        (c) =>
          c.originalVerdict?.status === 'pass' &&
          c.candidateVerdict?.status === 'pass' &&
          c.review?.status !== 'overlap' &&
          key(c) !== targetKey,
      )
      if (!preserved) return '已知错误已修复。请另提供起始版本已通过的不同案例，核对有无退步。'
    }
    if (policy === 'independent') {
      if (!fresh.some(gained)) return '未在独立任务观察到从未通过变为通过的改善。'
      if (!fresh.some((c) => gained(c) && c.candidate?.skillRead))
        return '独立任务中有改善，但未确认这些任务使用了插件，请复测。'
    }
  }
  const reason = assess()
  const conclusion =
    reason ??
    (policy === 'specified'
      ? '已满足本次指定要求，可按这些要求试用。'
      : policy === 'repair'
        ? '已修复首个已知错误，所测对照未见退步，建议试用。'
        : '在独立任务中观察到改善，建议试用此版本。')
  return {
    ...summary,
    decision: reason ? ('review' as const) : ('recommend' as const),
    conclusion: prefix + conclusion,
  }
}
