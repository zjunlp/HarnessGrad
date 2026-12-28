import type { Comparison, Run } from '../contract.ts'
import { samePublicCase } from './evidence-overlap.ts'
import { publicSlots } from './public-cases.ts'
import { CheckIssue } from './trials.ts'

// Keep a dispatched, unfinished public side visible without retrying it at lock.
export function unfinishedTrial(row: Comparison, candidate: number) {
  if (row.kind !== 'development') return false
  return Boolean(row.executionIds?.original && !row.originalVerdict ||
    candidate && row.executionIds?.candidate && !row.candidateVerdict)
}

// An early stop sets unmeasured cases aside for evaluation. A later revision
// must recover their original public positions before matching past attempts.
export function restoreTrialOrder(run: Run) {
  const rows = (run.comparisons ?? []).filter((row) => row.kind === 'development')
  const pendingProbes = run.unmeasuredProbes ?? []
  for (const row of [...pendingProbes].sort((a, b) => (a.caseNo ?? 0) - (b.caseNo ?? 0))) {
    if (row.kind !== 'development' || !row.publicCase)
      throw new CheckIssue('无法恢复公开案例的原始编号。')
    const { example: number, id } = row.publicCase
    const existing = rows.find(c => c.publicCase?.id === id)
    if (existing && samePublicCase(existing, row)) continue
    if (existing || !Number.isSafeInteger(number) || number < 1 || number > rows.length + 1 ||
        (row.caseNo && number !== row.caseNo)) throw new CheckIssue('无法恢复公开案例的原始编号。')
    rows.splice(number - 1, 0, row)
  }
  if (rows.some((row, i) => row.publicCase?.example !== i + 1) ||
      publicSlots(run, rows).length !== rows.length)
    throw new CheckIssue('无法恢复公开案例的原始编号。')
  if (!pendingProbes.length) return rows
  run.comparisons = [...rows, ...(run.comparisons ?? []).filter((row) => row.kind !== 'development')]
  delete run.unmeasuredProbes
  return rows
}
