import type { Comparison, FileTask } from '../contract.ts'
import { caseKey } from './records.ts'

export function binary(task?: FileTask) {
  return !!task?.encodings && Object.keys(task.encodings).length > 0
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
    if (!binary(c.check.fileTask) && !keys.has(key)) fresh.add(c)
    keys.add(key)
  }
  return fresh
}
