import type { Comparison } from '../contract.ts'
import type { RequirementChange } from './acceptance-contract.ts'
import { comparablePair, conflicts, effectiveStatus, invalidFor } from './assessment-score.ts'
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
export function unassignedFailure(row: Comparison, side: 'original' | 'candidate', title?: string) {
  const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
  const covered = row.review?.covers ?? row.check.requirements
  if (!verdict?.findings) return !!row.check.fileTask || covered?.length !== 1
  // An implicit file delivery can now include raw diagnostics. Their presence
  // doesn't locate a failure of a business condition without a matching check.
  return !!title && !!row.check.fileTask && !row.check.scoring && !row.grading?.explicit &&
    !row.review?.origins?.some(o => o.requirement === title && o.delivery) &&
    !verdict.findings.some(f => f.requirement === title)
}

type Changes = Record<RequirementChange, number[]>

// Technical findings (e.g. a JSON path or operation check) are not user
// requirements. Only reviewed or explicitly named requirements belong here.
export function comparisonRequirements(row: Comparison) {
  return row.review?.covers ?? row.check.requirements ??
    row.check.scoring?.criteria.map(c => c.requirement) ??
    (row.grading?.explicit ? row.grading.methods.filter(m => !m.id.startsWith('@')).map(m => m.requirement) : [])
}

export function requirementChanges(cases: Comparison[], disputed = disputedRows(cases), singles?: Set<Comparison>) {
  const result = new Map<string, Changes>()
  for (const [i, row] of cases.entries()) {
    if ((singles?.has(row) ?? Boolean((row.candidateOnly && !row.original) || (row.originalOnly && !row.candidate))) ||
        !row.original || !row.candidate)
      continue
    const requirements = comparisonRequirements(row)
    const pair = !disputed.has(row) && comparablePair(row)
    for (const title of new Set(requirements)) {
      if (invalidFor(row, title)) continue
      const before = effectiveStatus(row, 'original', title)
      const after = effectiveStatus(row, 'candidate', title)
      if (pair && before === undefined && after === undefined) continue
      const change: RequirementChange =
        !pair || !before || !after || before === 'uncertain' || after === 'uncertain' ||
        (before === 'fail' && unassignedFailure(row, 'original', title)) ||
        (after === 'fail' && unassignedFailure(row, 'candidate', title))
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
    if (item.unknown.length && !item.fixed.length && !item.regressed.length && !item.unchanged.length) counts.unknown++
    if (item.unchanged.length && !item.fixed.length && !item.regressed.length) counts.unchanged++
  }
  return counts
}
