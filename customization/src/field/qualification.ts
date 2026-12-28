import { criterionTiming, isUngradedTrial, pairedChecks } from '../assessment-score.ts'
import type { assemble } from './observations.ts'
import { disputeAffects, statusWithDisputes } from './disputes.ts'
import type { FieldDispute } from './types.ts'

type Snapshot = ReturnType<typeof assemble>
const sides = ['candidate', 'original'] as const

// A settled local comparison can survive an unrelated disputed result.
// Keep its denominator distinct from the number of usable whole answers.
export function usableChanges(
  snapshot: Snapshot, disputes: readonly FieldDispute[],
) {
  const read = statusWithDisputes(disputes, snapshot.rows)
  return snapshot.rows.flatMap((base, index) => {
    const link = snapshot.linkedPairs.get(base)
    const row = link?.row ?? base
    const pairing = snapshot.pairing.get(row)
    if (pairing !== 'paired' && pairing !== 'unresolved' && pairing !== 'conflict') return []
    const comparison = index + 1
    const before = read(row, 'original'), after = read(row, 'candidate')
    if (criterionTiming(row) !== 'prior') return []
    const whole = [before, after].every(s => s === 'pass' || s === 'fail')
    const checks = pairedChecks(row, true).map(check => {
      const disputed = sides.some(side => disputeAffects(disputes, row, {
        comparison: side === 'candidate' && link ? link.candidate : comparison, side, criterion: check.id,
      }))
      if (disputed)
        return { ...check, change: 'unknown' as const }
      return check
    })
    if (!whole && !checks.some(c => c.change !== 'unknown')) return []
    return [{ comparison, row, before, after, whole, checks }]
  })
}

// Count only retained first answers with an attributable, settled prior grade.
// Input provenance and exposure stay visible on the underlying observations.
export function measuredCoverage(
  snapshot: Snapshot,
  disputes: readonly FieldDispute[] = snapshot.rawDisputes ?? [],
) {
  const coverage = snapshot.index.coverage
  const measured = { candidate: [] as number[], original: [] as number[] }
  const daily = coverage.daily && { candidate: [] as number[], original: [] as number[] }
  for (const source of snapshot.sources.values()) {
    const { row, comparison, side, status } = source
    if (source.repeat || !source.verified || isUngradedTrial(row) || criterionTiming(row) !== 'prior' ||
        (status !== 'pass' && status !== 'fail') || disputeAffects(disputes, row, source)) continue
    const ticket = snapshot.tickets.get(source.executionId ?? '')
    const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
    if (row.grading && (row.grading.status !== 'validated' || ticket?.grading !== row.grading.version ||
        verdict?.version !== row.grading.version)) continue
    measured[side].push(comparison)
    if (source.daily && status === 'pass') daily?.[side].push(comparison)
  }
  const pairedCases = usableChanges(snapshot, disputes).filter(item => item.whole).map(item => item.comparison)
  return { ...coverage, pairs: pairedCases.length, pairedCases, measured, ...(daily && { daily }) }
}
