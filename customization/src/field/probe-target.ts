import type { Comparison, Run } from '../../contract.ts'
import { sameCheck } from '../evidence-overlap.ts'
import { comparisonCaseId } from '../opinions.ts'
import { observationConflict } from '../probe-request.ts'
import { publicCase } from '../public-cases.ts'
import { CheckIssue } from '../trials.ts'

export function readyProbe(run: Run, row: Comparison) {
  if (row.error) return false
  return row.observeOnly
    ? !row.grading && !row.review && !observationConflict(run, row.check)
    : !row.review || row.review.status === 'accept' || row.review.status === 'overlap'
}

// A partial row in a draft or a rejected tool result grants no authority to
// send it later.
export function acceptedProbe(run: Run, row: Comparison) {
  const space = run.acceptance
  if (!space || space.status !== 'running' || row.kind !== 'validation' ||
      space.candidate !== (run.selectedAttempt ?? 0) || !row.caseId) return false
  const task = space.cases.find(c => c.id === row.caseId && c.comparison &&
    run.comparisons?.[c.comparison - 1] === row)
  return !!task && !task.error && row.sample?.committedAt !== undefined
}

// A review of a public case owns only its supplementary executions. Never
// copy a development receipt into a second slot or write back to that row.
export function publicOrigin(run: Run, row: Comparison) {
  if (!row.historyOf) return
  const prior = run.comparisons?.filter(c => publicCase(c) && comparisonCaseId(c) === row.historyOf)
  if (row.kind !== 'validation' || row.source !== 'history' || prior?.length !== 1 ||
      !readyProbe(run, prior[0]) || !sameCheck(row, prior[0]))
    throw new CheckIssue('原公开题或判据已变化，不能继续补测。')
  return prior[0]
}
