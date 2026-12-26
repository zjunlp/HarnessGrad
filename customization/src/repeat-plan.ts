import type { Comparison } from '../contract.ts'
import { CheckIssue } from './trials.ts'

// Two cumulative targets. Asking for another selected-only run does not
// cancel already scheduled controls, nor does resending a request add work.
export function repeatTargets(row: Comparison, planned = 0) {
  let total = planned, pairs = 0
  for (const request of row.repeatRequests ?? []) {
    total = Math.max(total, request.total)
    if (request.paired) pairs = Math.max(pairs, request.total)
  }
  return { total, pairs }
}

export function requestRepeats(
  row: Comparison, total: number, reason: string, paired: unknown, candidate: number, planned = 0,
) {
  if (!Number.isSafeInteger(total) || total < 1 || (paired !== undefined && typeof paired !== 'boolean'))
    throw new CheckIssue('请指定正整数累计次数，paired 为布尔值。')
  if (paired && !candidate) throw new CheckIssue('当前只有起始版本，无法进行双侧复测。')
  const prior = repeatTargets(row, planned)
  if (total < prior.total) throw new CheckIssue('不能减少已申请的复答次数。')
  if (total > prior.total || (paired && total > prior.pairs))
    (row.repeatRequests ??= []).push({ total, reason, ...(paired && { paired: true as const }) })
  return repeatTargets(row, planned)
}

export function pendingRepeats(row: Comparison, candidate: number) {
  const { total, pairs } = repeatTargets(row)
  const saved = row.repetitions ?? []
  const done = (r: Comparison, side: 'original' | 'candidate') =>
    Boolean((side === 'candidate' ? r.candidateVerdict : r.originalVerdict) || (r.observeOnly && r[side]))
  return saved.length < total || saved.some((r, i) =>
    !done(r, candidate ? 'candidate' : 'original') || (i < pairs && !done(r, 'original')))
}
