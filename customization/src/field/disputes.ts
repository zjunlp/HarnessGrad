import type { Comparison, Run } from '../../contract.ts'
import { attemptsOf, conflicts, effectiveStatus, isUngradedTrial, unavailable } from '../assessment-score.ts'
import type { FieldDispute, FieldLink } from './types.ts'

type EvidenceRun = Pick<Run, 'comparisons' | 'acceptance' | 'executionHistory'>
type Target = Pick<FieldLink, 'comparison' | 'side' | 'repeat' | 'criterion' | 'executionId'>

export function citedFinding(row: Comparison, side: FieldLink['side'], criterion: string) {
  const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
  const matches = verdict?.findings?.filter(f => f.id === criterion)
  return matches?.length === 1 ? matches[0] : undefined
}

function criterionResult(disputes: readonly FieldDispute[], row: Comparison, target: Target, disputed: Set<string>) {
  const { criterion, side } = target
  if (!criterion || !row[side] || isUngradedTrial(row) || unavailable(row, side) ||
      (row.review && !['accept', 'overlap'].includes(row.review.status)) ||
      disputeAffects(disputes, row, target)) return
  const check = citedFinding(row, side, criterion)
  const binding = (side === 'candidate' ? row.candidateVerdict : row.originalVerdict)?.binding
  if (binding && !binding.observations.some(item => item.id === criterion)) return
  const method = row.grading?.methods.find(m => m.id === criterion)
  if (!check || check.contextOnly || check.invalidCriterion ||
      (check.outcome && check.outcome !== check.status) || disputed.has(criterion) ||
      (!method && disputed.has(check.requirement)) ||
      (row.grading && (!method || method.requirement !== check.requirement || (check.kind && check.kind !== method.kind)))) return
  if (check.status === 'pass' || check.status === 'fail') return check.status
}

// An objection stays with the answer and criterion that the reviewer cited.
export function disputeState(run: EvidenceRun, dispute: FieldDispute) {
  const { link, execution, criterion } = dispute
  const base = run.comparisons?.[link.comparison - 1]
  const row = link.repeat ? base?.repetitions?.[link.repeat - 1] : base
  const actual = row?.executionIds?.[link.side]
  if (!row || !actual) return 'pending_review'
  if (execution !== actual || (link.executionId && link.executionId !== actual)) return 'historical'
  const verdict = link.side === 'candidate' ? row.candidateVerdict : row.originalVerdict
  if ((link.criteriaVersion && link.criteriaVersion !== row.grading?.version) ||
      (link.evaluationVersion && link.evaluationVersion !== verdict?.version) ||
      (criterion && !citedFinding(row, link.side, criterion))) return 'pending_review'
  return 'current'
}

export function currentDisputes(run: EvidenceRun, field = run.acceptance?.field) {
  return (field?.disputes ?? []).filter(d => !d.ungraded && disputeState(run, d) !== 'historical')
}

function matches(d: FieldDispute, row: Comparison, side: FieldLink['side']) {
  return !d.ungraded && d.link.side === side && d.execution === row.executionIds?.[side]
}

function resolve(row: Comparison, side: FieldLink['side'], items: FieldDispute[], title?: string, prior?: Set<string>) {
  const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
  if (items.some(d => !d.criterion) && (!title || !verdict?.findings?.length)) return 'uncertain'
  const ids = new Set(items.map(d => d.criterion).filter(Boolean))
  if (!ids.size || !verdict?.findings) return effectiveStatus(row, side, title, prior)
  // The scoring engine also reads legacy findings grouped by requirement.
  // Exclude individual checks before aggregation, including in those records.
  const findings = verdict.findings.map(item => item.id && ids.has(item.id)
    ? { ...item, status: 'uncertain' as const } : item)
  const key = side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'
  return effectiveStatus({ ...row, [key]: { ...verdict, findings } }, side, title,
    prior ?? conflicts(attemptsOf(row), undefined, side).get(row) ?? new Set())
}

// A whole-answer objection concerns the aggregate. A local objection affects
// that item and any result depending on it. Keep an independent failure.
export function disputeAffects(disputes: readonly FieldDispute[], row: Comparison, target: Target) {
  const { comparison, side, repeat, criterion } = target
  const items = disputes.filter(d => d.link.comparison === comparison && d.link.repeat === repeat && matches(d, row, side))
  if (!items.length) return false
  if (criterion !== undefined) return items.some(d => d.criterion === criterion)
  return resolve(row, side, items) !== 'fail'
}

// Use the same item exclusions when reading pre-registered conditions and
// planned repeats. The execution identity is verified before indexing it.
export function statusForReview(rows: Comparison[], field?: NonNullable<Run['acceptance']>['field']): typeof effectiveStatus {
  return statusWithDisputes(currentDisputes({ comparisons: rows }, field), rows)
}

export function statusWithDisputes(disputes: readonly FieldDispute[], rows: Comparison[] = []): typeof effectiveStatus {
  const byExecution = Map.groupBy(disputes, d => d.execution)
  const parents = new Map(rows.flatMap(first => (first.repetitions ?? []).map(rep => [rep, first] as const)))
  return (row, side, title, prior) => {
    const items = byExecution.get(row.executionIds?.[side] ?? '')?.filter(d => matches(d, row, side))
    const first = parents.get(row)
    const contested = prior ?? (first && conflicts(attemptsOf(first), undefined, side).get(row))
    if (first && (!attemptsOf(first).includes(row) ||
        (first.review && !['accept', 'overlap'].includes(first.review.status)))) return 'uncertain'
    return items?.length ? resolve(row, side, items, title, contested) : effectiveStatus(row, side, title, contested)
  }
}

// Resolve the private citation against the complete attempt group before
// reading any aggregate or criterion. Never use a projected finding as proof.
export function evidenceResult(run: EvidenceRun, target: Target, disputes: readonly FieldDispute[] = currentDisputes(run)) {
  const { comparison, repeat, side, executionId, criterion } = target
  const first = run.comparisons?.[comparison - 1]
  const row = repeat ? first?.repetitions?.[repeat - 1] : first
  if (!first || !row || !row[side] ||
      (row.review && !['accept', 'overlap'].includes(row.review.status))) return
  const id = row.executionIds?.[side]
  const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
  const binding = verdict?.binding
  if ((executionId && executionId !== id) || (binding && (binding.side !== side ||
      binding.executionId !== id || binding.integrity !== 'verified' ||
      (criterion && !binding.observations.some(item => item.id === criterion))))) return
  if (run.executionHistory && id) {
    const tickets = run.executionHistory.filter(t => t.id === id)
    const ticket = tickets[0]
    if (tickets.length !== 1 || ticket.side !== side || !['completed', 'reused'].includes(ticket.status) ||
        (ticket.receipt && (!ticket.receipt.complete || ticket.receipt.version !== ticket.version)) ||
        (binding && binding.answerSha256 !== ticket.answerDigest)) return
  }
  const attempts = attemptsOf(first)
  if (!attempts.includes(row) || (first.review && !['accept', 'overlap'].includes(first.review.status))) return
  const prior = conflicts(attempts, undefined, side).get(row) ?? new Set<string>()
  if (criterion) return criterionResult(disputes, row, target, prior)
  const items = disputes.filter(d => d.link.comparison === comparison && d.link.repeat === repeat && matches(d, row, side))
  return resolve(row, side, items, undefined, prior)
}

export function disputeLimitations(run: Run, disputes = run.acceptance?.field?.disputes ?? []) {
  const notes: string[] = []
  const states = Map.groupBy(disputes, d => d.ungraded ? 'ungraded' : disputeState(run, d))
  const cases = new Set(states.get('current')?.map(d => d.link.comparison))
  if (cases.size) notes.push('验收者对第 ' + [...cases].join('、') + ' 题保留判分分歧。原判留存，依赖争议项的结论暂缓确认。')
  if (states.has('pending_review'))
    notes.push('部分异议与当前判据的对应关系尚待复核，相关结论暂缓确认。')
  if (states.has('historical'))
    notes.push('另有异议针对其他执行记录，未计入当前答卷。')
  if (states.has('ungraded'))
    notes.push('验收者对未计分内容另有补充意见，已有判分保留。')
  return notes
}
