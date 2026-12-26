import type { RepeatReading } from './case-plan-contract.ts'
import type { Comparison } from '../contract.ts'
import { conflicts, effectiveStatus, invalidFor } from './assessment-score.ts'
import { sameCheck } from './evidence-overlap.ts'
import { conditionTitle, type AcceptanceCondition } from './acceptance-contract.ts'

// Read *every* invocation before asking whether its input earned positive
// credit. A replacement, a public overlap or a filled slot cannot erase it.
// Indices point back to the stored answers and receipts, never copies of them.
export function repeatEvidence(
  rows: Comparison[], side: 'original' | 'candidate', kind: Comparison['kind'],
  conditions: AcceptanceCondition[] = [],
  disputedFirstAnswers?: Set<Comparison>,
) {
  const readings = new Map<Comparison, RepeatReading[]>()
  const seen = new Set(rows.flatMap(row => Object.values(row.executionIds ?? {})))
  for (const [index, row] of rows.entries()) {
    if (row.kind !== kind || !row.repetitions?.length) continue
    const applicable = conditions.filter(c =>
      c.kind === 'behavior' && (row.review?.covers ?? row.check.requirements)?.includes(conditionTitle(c)) &&
      !invalidFor(row, conditionTitle(c)))
    const eligible = new Map<number, Comparison>()
    const attempts: RepeatReading[] = []
    readings.set(row, attempts)
    for (const [i, repeat] of row.repetitions.entries()) {
      // A private or unopened receipt cannot appear in public statistics,
      // even as the number of unresolved executions.
      if (kind === 'development' && repeat.kind !== kind) continue
      const id = repeat.executionIds?.[side]
      if (!id || seen.has(id)) continue
      seen.add(id)
      // A reserved receipt with no answer is not a completed invocation.
      if (!repeat[side] && !repeat.error) continue
      const attempt: RepeatReading = {
        comparison: index + 1, repeat: i + 1, status: 'uncertain',
        failedFor: [], unresolvedFor: [], measuredFor: [],
      }
      attempts.push(attempt)
      if (invalidFor(row) || invalidFor(repeat)) {
        attempt.status = 'invalid'
        continue
      }
      if (repeat.kind !== kind || !sameCheck(row, repeat) || !repeat[side] || !row[side] ||
          (row.review && !['accept', 'overlap'].includes(row.review.status)) ||
          (repeat.review && !['accept', 'overlap'].includes(repeat.review.status))) {
        attempt.unresolvedFor = applicable.map(c => c.id)
        continue
      }
      // Apply a ruling withdrawing a criterion to all answers to that check.
      eligible.set(i + 1, row.reassessment?.outcome === 'invalid'
        ? { ...repeat, reassessment: row.reassessment } : repeat)
    }
    const disputes = conflicts([row, ...eligible.values()])
    if (disputes.has(row)) disputedFirstAnswers?.add(row)
    for (const attempt of attempts) {
      const repeat = eligible.get(attempt.repeat)
      if (!repeat) continue
      const verdict = side === 'candidate' ? repeat.candidateVerdict : repeat.originalVerdict
      const disputed = disputes.get(repeat)
      attempt.status = effectiveStatus(repeat, side, undefined, disputed) ?? 'uncertain'
      for (const c of applicable) {
        const state = effectiveStatus(repeat, side, conditionTitle(c), disputed)
        if (state === 'pass' || state === 'fail') attempt.measuredFor.push(c.id)
        if (state === 'fail' && (verdict?.findings || row.review?.covers?.length === 1))
          attempt.failedFor.push(c.id)
        else if (state === 'fail' || state === 'uncertain') attempt.unresolvedFor.push(c.id)
      }
    }
  }
  return readings
}
