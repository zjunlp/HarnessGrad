import type { Comparison } from '../../contract.ts'
import { invalidFor } from '../assessment-score.ts'
import { inventory } from '../evaluation/plan.ts'
import { fileGradingScope } from '../grading-activity.ts'

// An omitted content criterion can be addressed by the reviewer. An error,
// invalidated criterion, missing file or disputed score cannot.
export function contentGap(row: Comparison, side: 'candidate' | 'original') {
  const grade = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
  if (row.error || invalidFor(row) || (row.review && !['accept', 'overlap'].includes(row.review.status))) return false
  if (grade?.status !== 'uncertain' || !grade.findings?.some(f => f.id === inventory.id)) return false
  const scope = fileGradingScope(row)
  return !!scope && scope.filesWithCriteria < scope.declaredFiles &&
    grade.findings.every(f => !f.invalidCriterion && (f.id === inventory.id
      ? f.status === 'uncertain' && f.outcome !== 'error'
      : f.outcome === 'not_applicable' || (f.status === 'pass' && (!f.outcome || f.outcome === 'pass'))))
}
