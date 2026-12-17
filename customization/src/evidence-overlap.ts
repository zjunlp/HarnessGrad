import { isDeepStrictEqual } from 'node:util'
import type { Comparison, FileTask } from '../contract.ts'
import { effectiveStatus, invalidFor } from './assessment-score.ts'
import { caseKey } from './records.ts'

export { findingStatus, invalidFor } from './assessment-score.ts'

// Identical prompts do not establish that two versions faced the same
// grading contract. Older pairs have the check but no recorded version.
export function sameCheck(a: Comparison, b: Comparison) {
  return a.grading?.version === b.grading?.version && isDeepStrictEqual(a.check, b.check)
}

export function binary(task?: FileTask) {
  return !!task?.encodings && Object.keys(task.encodings).length > 0
}

// Older reviews identify covered requirements only. An explicit empty
// subset, unlike an omitted field, grants no independent credit.
export function independentRequirements(row: Comparison) {
  const { covers, independentCoverage } = row.review ?? {}
  if (!covers) return independentCoverage || invalidFor(row) ? [] : undefined
  const graded = [row.originalVerdict, row.candidateVerdict]
  const omitted = graded.some((v) => v?.findings?.some((f) => f.outcome === 'not_applicable'))
  return covers.filter((r) => {
    if ((independentCoverage && !independentCoverage.includes(r)) || invalidFor(row, r)) return false
    return (
      !omitted ||
      effectiveStatus(row, 'original', r) !== undefined ||
      effectiveStatus(row, 'candidate', r) !== undefined
    )
  })
}

// Review catches disguised replays. Block identical inputs regardless of
// public/history row order. Which conditions the task proves is separate.
export function independentCases(cases: Comparison[]) {
  const keys = new Set(
    cases
      .filter((c) => c.kind !== 'validation' || c.source === 'history' || c.review?.status === 'overlap')
      .map(({ check }) => caseKey(check.prompt, check.fileTask)),
  )
  const fresh = new Set<Comparison>()
  for (const c of cases) {
    if (c.kind !== 'validation' || c.source === 'history' || c.review?.status !== 'accept') continue
    const key = caseKey(c.check.prompt, c.check.fileTask)
    if (!invalidFor(c) && !binary(c.check.fileTask) && !keys.has(key)) fresh.add(c)
    keys.add(key)
  }
  return fresh
}

// A withdrawn condition needs a new measurement on the same side. An
// earlier pass (even one on another input) cannot repair a later withdrawal.
export function needsReplacement(
  comparisons: Comparison[],
  requirement: string,
  side: 'candidate' | 'original',
): boolean {
  const validation = comparisons.filter((row) => row.kind === 'validation')
  let after = 0
  for (const [i, row] of validation.entries()) {
    if (invalidFor(row, requirement)) after = Math.max(after, i + 1, row.reassessment?.priorMeasurements ?? 0)
  }
  if (!after) return false
  const independent = independentCases(comparisons)
  return !validation
    .slice(after)
    .some(
      (row) =>
        independent.has(row) &&
        independentRequirements(row)?.includes(requirement) &&
        effectiveStatus(row, side, requirement) === 'pass',
    )
}
