import type { AnswerSeal, Comparison, Run } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import type { Execution } from './project-contract.ts'
import { riskPreflight } from './acceptance-risks.ts'
import { digest } from './execution.ts'
import { EnvironmentIntegrityError, readWorkspace } from './environments/index.ts'

type Side = 'original' | 'candidate'
// The comparison carries neither answers nor grades while extra controls
// are outstanding. The workspace journal owns the only answer body.
function binding(run: Run, space: AcceptanceSpace, row: Comparison, risks: string[]) {
  return digest({
    id: run.id, revision: run.conversation?.revision, candidate: run.selectedAttempt ?? 0,
    space: space.id, check: row.check, version: row.grading?.version,
    methods: row.grading?.methods, plan: row.planId, sample: row.planSample,
    reserved: row.reservedIndex, selected: row.candidateOnly, scope: row.review?.covers,
    pending: row.review?.pendingEvidence, independent: row.review?.independentCoverage,
    origins: row.review?.origins?.map(({ supplements: _checks, ...origin }) => origin),
    risks: risks.map(id => space.risks?.find(r => r.id === id)),
  })
}

export function outstandingControls(row: Comparison, space: AcceptanceSpace) {
  const requested = row.review?.pendingEvidence?.flatMap(p => p.riskId ? [p.riskId] : [])
  const { conflicts, missing } = riskPreflight(row, space, requested)
  return [...new Set([...conflicts, ...missing])]
}

export function prepareSeal(run: Run, row: Comparison) {
  const space = run.acceptance
  if (row.seal) {
    if (!space || row.seal.binding !== binding(run, space, row, row.seal.risks) ||
        row.candidate || row.original || row.candidateVerdict || row.originalVerdict)
      throw new EnvironmentIntegrityError()
    return row.seal
  }
  // Never reclassify an observed answer as blind or re-open historical rows.
  if (!space?.risks?.length || row.kind !== 'validation' || row.source === 'history' ||
      row.review?.status !== 'accept' || row.grading?.status !== 'validated' ||
      row.original || row.candidate || row.originalVerdict || row.candidateVerdict ||
      row.executionIds || row.reassessment || row.revisions?.length || row.usedInReview?.length) return
  const risks = outstandingControls(row, space)
  if (risks.length)
    return row.seal = { binding: binding(run, space, row, risks), risks, durations: {} }
}

// Open all required sides atomically. The normal dispatch path then verifies
// current component/environment identities and the execution receipt again.
export function openAnswers(run: Run, row: Comparison, root: string, receipts: Map<string, Execution>) {
  const seal = prepareSeal(run, row)
  if (!seal || outstandingControls(row, run.acceptance!).length)
    throw new EnvironmentIntegrityError()
  const answers: Pick<Comparison, Side> = {}
  for (const side of answerSides(run, row)) {
    const saved = receipts.get(row.executionIds?.[side] ?? '')
    const durationMs = seal.durations[side]
    if (durationMs === undefined || !saved?.receipt || saved.side !== side ||
        saved.scope !== 'validation' || saved.grading !== row.grading?.version ||
        !((saved.status === 'completed' && saved.id === saved.receipt.operationId) ||
          (saved.status === 'reused' && saved.reusedFrom?.runId === run.id &&
            saved.reusedFrom.id === saved.receipt.operationId && saved.retryOf === saved.reusedFrom.id)))
      throw new EnvironmentIntegrityError()
    const answer = { ...readWorkspace(root, run.projectId ?? run.id, saved.receipt), durationMs }
    if (digest(answer) !== saved.answerDigest) throw new EnvironmentIntegrityError()
    answers[side] = answer
  }
  Object.assign(row, answers)
  delete row.seal
}

export function answerSides(run: Run, row: Comparison): Side[] {
  return !run.skills ? ['original'] : row.candidateOnly ? ['candidate'] : ['original', 'candidate']
}

export function blindWork(run: Run) {
  const pending = run.comparisons?.flatMap((row, i) => row.seal && run.acceptance ? [{
    comparison: i + 1, risks: outstandingControls(row, run.acceptance),
    action: 'complete_controls', version: row.grading?.version,
  }] : [])
  return {
    ...(run.pendingReviews?.length && { pendingReviews: run.pendingReviews }),
    ...(pending?.length && { sealed: pending }),
  }
}
