import type { Comparison, FileTask } from '../contract.ts'
import { caseKey } from './records.ts'

export function binary(task?: FileTask) {
  return !!task?.encodings && Object.keys(task.encodings).length > 0
}

// Review decides semantic overlap. Never give new credit for an exact
// replay, even when a public row occurs later in the saved comparison list.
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
    if (
      (c.review.independentCoverage ?? c.review.covers)?.length !== 0 &&
      !binary(c.check.fileTask) &&
      !keys.has(key)
    )
      fresh.add(c)
    keys.add(key)
  }
  return fresh
}
