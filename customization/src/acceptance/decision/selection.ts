import type { EvaluationPolicy } from '../../../contract.ts'
import type { Assessment, NextAction, Selection } from '../../decision-contract.ts'

export interface SelectionFacts {
  assessment: Assessment
  policy: EvaluationPolicy
  candidate: boolean
  prefix: string
  issue?: string
  benefit?: string
  comparisonIssue?: string
  vetoKeep?: boolean
  requested?: Selection
  deliveryReview?: boolean
}

export const finish = (reason: string): NextAction => ({ action: 'finish', owner: 'service', reason })

// The list is a set of permissible claims. Its ordering has no decision meaning.
export function choices(f: SelectionFacts): Selection[] {
  const { assessment: a, policy, candidate, issue, vetoKeep } = f
  const allowed: Selection[] = []
  if (policy === 'trial' || a.fulfillment === 'notAssessed') return ['no_selection']
  if (candidate && a.comparison !== 'repeat' && a.fulfillment === 'met' && !issue && !f.comparisonIssue)
    allowed.push('adopt')
  if (a.baseline === 'met' && !vetoKeep && policy !== 'repair' && (!candidate || policy === 'independent' || policy === 'specified'))
    allowed.push('keep')
  if (
    candidate &&
    policy !== 'repair' &&
    a.comparison === 'mixed' &&
    (a.paired ?? 0) > 0 &&
    a.gains > 0 &&
    a.losses > 0 &&
    !f.comparisonIssue &&
    !vetoKeep &&
    ((a.fulfillment === 'met' && a.baseline === 'met') ||
      ((a.observations?.selected.first.passed ?? 0) > 0 && (a.observations?.baseline?.first.passed ?? 0) > 0))
  ) {
    allowed.push('alternatives')
  }
  return [...allowed, 'no_selection']
}

// Only public aggregate facts can enter the exported conclusion.
export function decide(f: SelectionFacts): { decision: Selection; conclusion: string; assessment: Assessment; eligible: Selection[] } {
  const { assessment, prefix, issue, benefit, comparisonIssue, candidate, requested } = f
  const allowed = choices(f)
  const stale = requested && !allowed.includes(requested)
  const decision = !requested || stale ? 'no_selection' : requested
  const recommendation = stale ? 'stale' : !requested ? 'pending' :
    decision === 'no_selection' ? 'abstained' : 'proposed'
  let finding: string
  let next: NextAction
  if (decision === 'keep') {
    finding = candidate
      ? f.policy === 'specified'
        ? '起始版本已满足本次指定要求，建议保留。'
        : '起始版本已核实达标，建议保留。'
      : f.policy === 'specified'
        ? '起始版本已满足本次指定要求，建议保留。'
        : f.deliveryReview === false
          ? '起始版本在本次研发核对中达标，建议保留。'
          : '起始版本通过本次独立核对，建议保留。'
    next = finish('已核实起始版本，建议继续使用。')
  } else if (decision === 'adopt') {
    finding = (benefit ?? '受测版本已在本次核对范围内达标。') + '建议在已测范围内试用。'
    next = { action: 'deliver', owner: 'service', reason: '验证交付包的安装与实际执行。' }
  } else if (decision === 'alternatives') {
    finding = assessment.fulfillment === 'met' && assessment.baseline === 'met'
      ? '两版均通过要求核对，存在需要按场景权衡的差异。请根据用途选择。'
      : '两版在不同场景下各有通过与退步，请按各自适用范围分别选用。'
    next = { action: 'ask_user', owner: 'user', reason: '请根据两版实测表现和业务偏好选择版本。' }
  } else {
    const measured = assessment.fulfillment === 'met' ? '受测版本已达标。' : ''
    finding = issue ?? (comparisonIssue ? measured + comparisonIssue : benefit ?? measured)
    if (assessment.fulfillment !== 'notAssessed') {
      finding += stale ? '原建议与当前证据不符，需要重新评审。'
        : requested ? '评审已明确不推荐版本。' : '尚未提交选版建议。'
    }
    next = finish(assessment.fulfillment === 'notAssessed'
      ? '仅记录本次观察，不作采用建议。'
      : '已记录实测结果和局限，本次没有推荐版本。')
  }
  return { decision, eligible: allowed, conclusion: prefix + finding, assessment: { ...assessment, recommendation, next } }
}
