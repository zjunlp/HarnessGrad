import type { Comparison } from '../../contract.ts'
import { unavailable } from '../assessment-score.ts'
import { inventory } from '../evaluation/plan.ts'
import { fileCoverage } from '../file-contract.ts'
import { gradeDelivery } from '../file-task.ts'

// An omitted content criterion can be addressed by the reviewer. An error,
// invalidated criterion, missing file or disputed score cannot.
export function contentGap(row: Comparison, side: 'candidate' | 'original') {
  const grade = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
  if (unavailable(row) || (row.review && !['accept', 'overlap'].includes(row.review.status))) return false
  const answer = row[side]
  if (!answer || !row.check.fileTask || row.grading?.status !== 'validated' ||
      grade?.status !== 'uncertain' || grade.invalidCriterion ||
      !grade.findings?.some(f => f.id === inventory.id)) return false
  const scope = fileCoverage(row.check.fileTask, row.grading.methods)
  const submission = gradeDelivery(row.check.fileTask, answer, scope)
  return scope.unchecked.length > 0 && submission.status === 'uncertain' && !submission.outcome &&
    grade.findings.every(f => !f.invalidCriterion && (f.id === inventory.id
      ? f.status === 'uncertain' && !f.outcome
      : f.outcome === 'not_applicable' || (f.status === 'pass' && (!f.outcome || f.outcome === 'pass'))))
}
