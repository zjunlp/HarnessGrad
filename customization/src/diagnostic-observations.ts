import type { DiagnosticObservation, Run, Skill } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import { criterionTiming, isUngradedTrial } from './assessment-score.ts'
import { deployedComponentDigest } from './components.ts'
import { digest, taskInput } from './execution.ts'
import { resolveComparisonSource } from './controls.ts'
import { authorizedReview } from './knowledge.ts'
import { resolveComparisonReceipt } from './sealed-submission.ts'
import { verifiedVerdict } from './public-evidence.ts'
import {
  isPublicRowAuthorized, matchesObservationAttempt, publicSubmissionIntact,
} from './public-execution-evidence.ts'
import { observationAssessmentsFor } from './public-research.ts'
import type { Records } from './records.ts'
import { ifFilesAvailable } from './run-files.ts'
import { publicTrialExecutions, trialSnapshot } from './trial-files.ts'

// Join by issued execution and actual version, never by prompt similarity,
// example position or whichever candidate happens to be active now. Keep
// this read-only index separate from comparisons and assessment statistics.
export function diagnosticObservations(
  run: Run,
  records?: Partial<Pick<Records, 'get' | 'environmentRoot'>>,
  options: { candidate?: number; space?: AcceptanceSpace; baseline?: Skill[]; environmentRoot?: string } = {},
): DiagnosticObservation[] {
  const root = options.environmentRoot ?? records?.environmentRoot
  const baseline = options.baseline && digest(options.baseline.map(deployedComponentDigest))
  const observations = new Map((run.publicObservations ?? []).map((row, i) =>
    [row.executionIds?.[row.candidateNo ? 'candidate' : 'original'], { row, observation: i + 1 }]))
  const tickets = publicTrialExecutions(run).filter(ticket => {
    const candidate = observations.get(ticket.id)?.row.candidateNo ?? ticket.publicTrial?.candidate
    return candidate !== undefined && (!candidate || options.candidate === undefined || candidate === options.candidate) &&
      (candidate !== 0 || !baseline || ticket.components === baseline)
  })
  const relevant = new Set(tickets.filter(t => observations.has(t.id) || !t.grading).map(t => t.version))
  if (!relevant.size) return []
  const live = records?.get?.(run.id) ?? run
  const cases = (run.comparisons ?? []).filter(row => row.kind === 'development')
  const attempts = run.attempts ?? []
  const groups = new Map<string, { firstAttempt?: string; firstScored?: string }>()
  const results: { entry: DiagnosticObservation; group: string }[] = []
  for (const ticket of tickets.sort((a, b) => a.at - b.at)) {
    if (!relevant.has(ticket.version)) continue
    const { side, id: executionId, status, at } = ticket
    const observed = observations.get(executionId)
    const candidate = observed?.row.candidateNo ?? ticket.publicTrial!.candidate
    const saved = ifFilesAvailable(() => trialSnapshot(run, ticket, cases, attempts))
    const row = observed?.row ?? saved?.row
    if (!row || !isPublicRowAuthorized(run, row, records, live)) continue
    if (saved ? saved.row !== row || !publicSubmissionIntact(run, ticket, saved.summary.submitted, root)
      : !observed || !matchesObservationAttempt(run, observed.row, ticket)) continue
    const group = JSON.stringify([candidate, side, ticket.version])
    const first = groups.get(group) ?? {}
    groups.set(group, first)
    if (ticket.status !== 'reused' && !ticket.reusedFrom) first.firstAttempt ??= executionId
    if (!observed && !isUngradedTrial(row)) {
      if (ticket.status === 'completed' && !ticket.reusedFrom && criterionTiming(row) === 'prior' &&
          verifiedVerdict(row, ticket)) first.firstScored ??= executionId
      continue
    }
    const postHoc = saved && observationAssessmentsFor(run, executionId, records, options.space)
      .map(({ request, verdict }) => ({ request, status: verdict.status }))
    results.push({ group, entry: {
      candidate, side, executionId, status, at,
      ...(saved && status === 'interrupted' && { recovered: true }),
      ...(observed && { observation: observed.observation }),
      ...(observed?.row.repeatOf && { repeatOf: observed.row.repeatOf }),
      ...(postHoc?.length && { postHoc }),
    } })
  }
  return results.map(({ entry, group }) => ({ ...entry, ...groups.get(group) }))
}

// Resolve the receipt again at disclosure. A saved evaluation alone does not
// confer permission to disclose its source, reviewer workspace or grading plan.
export function releasedAssessments(run: Run, records?: Records): NonNullable<Run['postHocAssessments']> {
  const review = run.acceptance?.status === 'completed' &&
    authorizedReview(run, records, run.acceptance.field?.reportGrants ?? []) ? run.acceptance : undefined
  const assessments = observationAssessmentsFor(run, undefined, records, review)
  if (!assessments.length) return []
  const rows = [...run.comparisons ?? [], ...run.publicObservations ?? [],
    ...(run.attempts ?? []).flatMap(a => a.comparisons ?? [])]
  const slots = rows.flatMap(parent => [parent, ...parent.repetitions ?? []].map(row => ({ parent, row })))
  return assessments.flatMap(entry => {
    const { request, execution, side, sourceRunId, candidate, repeat, priorVersion, grading, verdict } = entry
    const slot = slots.find(({ row }) => row.executionIds?.[side] === execution &&
      (row.reusedExecutions?.[side]?.sourceRunId ?? run.id) === sourceRunId && row.grading?.version === priorVersion)
    if (!slot || !resolveComparisonSource(run, slot.parent, records).usable ||
        !resolveComparisonSource(run, slot.row, records).usable) return []
    const { row } = slot
    const answer = row[side]
    const root = records?.environmentRoot
    const resolved = resolveComparisonReceipt(run, row, side, { records, environmentRoot: root })
    const ticket = resolved?.ticket
    if (!ticket || resolved.sourceRunId !== sourceRunId || !answer || ticket.side !== side || ticket.scope !== row.kind ||
        !ticket.receipt?.complete || ticket.answerDigest !== digest(answer) || ticket.input !== taskInput(row.check) ||
        !publicSubmissionIntact(run, ticket, answer, root)) return []
    return [{ request, execution, sourceRunId, side, candidate, ...(repeat && { repeat }),
      ...(entry.caseId && { caseId: entry.caseId }), ...(priorVersion && { priorVersion }),
      criteriaVersion: grading.version, evaluationVersion: verdict.version, status: verdict.status,
      author: review?.field?.publicAssessments?.includes(entry) ? 'reviewer' : 'planner', at: entry.postHocEvaluation.attachedAt }]
  })
}
