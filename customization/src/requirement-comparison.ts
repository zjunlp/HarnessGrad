import type { Comparison } from '../contract.ts'
import type { RequirementChange } from './acceptance-contract.ts'
import { conflicts, differentScope, effectiveStatus, invalidFor } from './assessment-score.ts'
import { sameCheck } from './evidence-overlap.ts'
import { caseKey } from './records.ts'

// A repeated case can contradict an earlier grade even when neither pair
// independently contains two identical answers. Different rules are separate.
export function disputedRows(cases: Comparison[]) {
  const disputed = new Set<Comparison>()
  for (const group of Map.groupBy(cases, (c) => c.grading?.version ?? caseKey(c.check.prompt, c.check.fileTask)).values()) {
    const checks: Comparison[][] = []
    for (const row of group) {
      const same = checks.find(([first]) => sameCheck(first, row))
      if (same) same.push(row)
      else checks.push([row])
    }
    for (const rows of checks) for (const row of conflicts(rows).keys()) disputed.add(row)
  }
  return disputed
}

// A whole-task failure alone cannot locate the failing file or subcondition.
export function unassignedFailure(row: Comparison, side: 'original' | 'candidate') {
  const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
  const covered = row.review?.covers ?? row.check.requirements
  return !verdict?.findings && (!!row.check.fileTask || covered?.length !== 1)
}

type Changes = Record<RequirementChange, number[]>

export function requirementChanges(cases: Comparison[], disputed = disputedRows(cases)) {
  const result = new Map<string, Changes>()
  for (const [i, row] of cases.entries()) {
    const requirements = row.review?.covers ?? row.check.requirements ?? [
      ...(row.originalVerdict?.findings ?? []), ...(row.candidateVerdict?.findings ?? []),
    ].map((f) => f.requirement)
    const pair = row.original && row.candidate && !row.error &&
      (!row.review || ['accept', 'overlap'].includes(row.review.status)) &&
      !disputed.has(row) && !differentScope(row)
    for (const title of new Set(requirements)) {
      if (invalidFor(row, title)) continue
      const before = effectiveStatus(row, 'original', title)
      const after = effectiveStatus(row, 'candidate', title)
      const change: RequirementChange =
        !pair || !before || !after || before === 'uncertain' || after === 'uncertain' ||
        (before === 'fail' && unassignedFailure(row, 'original')) ||
        (after === 'fail' && unassignedFailure(row, 'candidate'))
          ? 'unknown'
          : before === after ? 'unchanged' : before === 'fail' ? 'fixed' : 'regressed'
      const changes: Changes = result.get(title) ?? { fixed: [], regressed: [], unchanged: [], unknown: [] }
      changes[change].push(i + 1)
      result.set(title, changes)
    }
  }
  return result
}

// Only counts go to the portable report. A requirement can move both ways
// across samples. A tie on one sample does not erase either change.
export function summarizeChanges(changes: Map<string, Changes>) {
  if (!changes.size) return
  const counts = { fixed: 0, regressed: 0, unchanged: 0, unknown: 0 }
  for (const item of changes.values()) {
    if (item.fixed.length) counts.fixed++
    if (item.regressed.length) counts.regressed++
    if (item.unknown.length) counts.unknown++
    if (!item.fixed.length && !item.regressed.length && !item.unknown.length) counts.unchanged++
  }
  return counts
}
