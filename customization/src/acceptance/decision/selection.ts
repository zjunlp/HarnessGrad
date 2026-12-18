import type { EvaluationPolicy } from '../../../contract.ts'
import type { Assessment, DecisionProposal, NextAction, Selection } from '../../decision-contract.ts'

export interface SelectionFacts {
  assessment: Assessment
  policy: EvaluationPolicy
  candidate: boolean
  prefix: string
  issue?: string
  benefit?: string
  comparisonIssue?: string
  vetoKeep?: boolean
  hasPreference?: boolean
  proposal?: DecisionProposal
}

export const finish = (reason: string): NextAction => ({ action: 'finish', owner: 'service', reason })

// Derive eligibility from the measurements, before consulting the reviewer.
// An unknown baseline does not undo a candidate's own successful checks.
export function choices(f: SelectionFacts): Selection[] {
  const { assessment: a, policy, candidate, issue, benefit, vetoKeep } = f
  const allowed: Selection[] = ['no_selection']
  if (policy === 'trial' || a.fulfillment === 'notAssessed') return allowed
  if (!candidate) {
    if (!issue && a.fulfillment === 'met' && !vetoKeep) allowed.unshift('keep')
    return allowed
  }
  const lost = a.losses > 0 || !!a.requirements?.regressed
  if (!issue && !lost && !f.comparisonIssue && a.fulfillment === 'met' && benefit)
    allowed.unshift('adopt')
  if (policy === 'independent' && a.baseline === 'met' && !vetoKeep) {
    allowed.push('keep')
    // Opposing measurements can justify asking about a declared preference.
    // Neither observation establishes a requested gain on its own.
    const observations = a.efficiency?.filter(item => item.status === 'observed' && item.pairs && !item.missing)
    const tradeoff = f.hasPreference && a.comparison === 'tie' &&
      observations?.some(item => (item.delta ?? 0) < 0) && observations.some(item => (item.delta ?? 0) > 0)
    if (a.fulfillment === 'met' && !issue && !lost && !f.comparisonIssue && (benefit || tradeoff))
      allowed.push('alternatives')
    if ((a.comparison === 'tie' && !benefit) || a.comparison === 'repeat' || lost || a.fulfillment === 'unmet')
      return ['keep', ...allowed.filter(x => x !== 'keep')]
  }
  return allowed
}

// Conclusions are composed exclusively from public aggregates. Never copy an
// agent's explanation, a private case label or the text of a condition here.
export function decide(f: SelectionFacts): { decision: Selection; conclusion: string; assessment: Assessment; eligible: Selection[] } {
  const { assessment, prefix, issue, benefit, comparisonIssue, candidate, proposal } = f
  const allowed = choices(f)
  const decision = proposal
    ? allowed.includes(proposal.selection) ? proposal.selection : 'no_selection'
    : allowed[0]
  let finding: string
  let next: NextAction
  if (decision === 'keep') {
    finding = candidate
      ? (issue ?? comparisonIssue ?? (benefit ? '两版均已达标。' : '未观察到满足换版目标的额外收益。')) +
        '建议保留起始版本。'
      : f.policy === 'specified' ? '起始版本已满足本次指定要求，建议保留。'
        : '起始版本通过本次独立核对，建议保留。'
    next = finish('已核实起始版本，建议继续使用。')
  } else if (decision === 'adopt') {
    finding = benefit!
    next = { action: 'deliver', owner: 'service', reason: '验证交付包的安装与实际执行。' }
  } else if (decision === 'alternatives') {
    finding = '两版均通过要求核对，存在需要权衡的收益。请根据用途选择。'
    next = { action: 'ask_user', owner: 'user', reason: '请根据两版实测表现和业务偏好选择版本。' }
  } else {
    const cause = issue ?? comparisonIssue
    finding = cause ?? (assessment.fulfillment === 'met'
      ? '受测版本已达标，尚无充分依据建议换版。'
      : '没有可推荐的版本。')
    if (assessment.fulfillment === 'met' && comparisonIssue && !finding.includes('达标'))
      finding = '受测版本已达标。' + finding
    next = finish(assessment.fulfillment === 'notAssessed'
      ? '仅记录本次观察，不作采用建议。'
      : '已记录实测结果和局限，本次没有推荐版本。')
  }
  return { decision, eligible: allowed, conclusion: prefix + finding, assessment: { ...assessment, next } }
}
