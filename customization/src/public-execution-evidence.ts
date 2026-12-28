import type { Answer, Comparison, PublicObservation, Run } from '../contract.ts'
import {
  legacyInteractionEvidence, readInteractionAttempt, readInteractionEvidence, type InteractionEvidence,
} from './environments/interaction-evidence.ts'
import type { Execution } from './project-contract.ts'
import type { Records } from './records.ts'
import { isMaterialGroupRevokedLive, resolveComparisonSource } from './controls.ts'
import { deployedComponentDigest } from './components.ts'
import { digest, executionVersion, taskInput } from './execution.ts'
import { observationConflict } from './probe-request.ts'
import { trialScope } from './sample-operations.ts'
import { resolveComparisonReceipt, verifySubmission } from './sealed-submission.ts'
import { publicTrialAnswer, publicServiceEvidence, publicTaskReport, taskOperations } from './task-environment-context.ts'
import { orderedOperations } from './operation-order.ts'
import { publicSlots } from './public-cases.ts'
import { matchesObservationSample, publicResult, publicTrialExecutions, trialSnapshot } from './trial-files.ts'
import { isUngradedTrial } from './assessment-score.ts'
import { executionOperations } from './trial-control.ts'

function unavailable(reason: InteractionEvidence['reason']): InteractionEvidence {
  return { schema: 'interaction-evidence-v1', reason, gaps: [], unresolved: 0, coverage: [], events: [] }
}

// Enforce live source, group revocation and seal authorization (Plan §4.1–§4.3 & §7.1).
// Held-out cases stay outside the development session.
export function isMaterialGroupRevoked(
  run: Run,
  groupId?: string,
  records?: Partial<Pick<Records, 'get'>>,
  live = records?.get?.(run.id) ?? run,
): boolean {
  const target = groupId ?? 'development-inputs'
  return isMaterialGroupRevokedLive(run, target, records) ||
    (live !== run && isMaterialGroupRevokedLive(live, target, records))
}

export function isPublicRowAuthorized(
  run: Run,
  row: Comparison | PublicObservation,
  records?: Partial<Pick<Records, 'get'>>,
  live = records?.get?.(run.id) ?? run,
): boolean {
  if (row.error) return false
  if (row.source === 'history') return false
  if (row.kind !== 'development' && row.kind !== 'ablation') return false
  if (!resolveComparisonSource(run, row, records).usable) return false
  const groupId = 'materialGroupId' in row ? row.materialGroupId : undefined
  return !isMaterialGroupRevoked(run, groupId, records, live)
}

export function findPublicExecutionRow(
  run: Run,
  ticket: Execution,
): Comparison | PublicObservation | undefined {
  // Repeats are distinct executions under the original case's permissions.
  const owns = (row: Comparison | PublicObservation) => row.executionIds?.[ticket.side] === ticket.id
  const match = (row: Comparison | PublicObservation) => owns(row) || row.repetitions?.some(owns)
  const direct = (run.comparisons ?? []).find(match)
  if (direct) return direct
  const obs = (run.publicObservations ?? []).find(match)
  if (obs) return obs
  for (const attempt of run.attempts ?? []) {
    const found = (attempt.comparisons ?? []).find(match)
    if (found) return found
  }
  const deliveryRows = [
    ...(run.delivery?.trial ? [run.delivery.trial] : []),
    ...(run.delivery?.trials ?? []),
    ...(run.delivery?.history ?? []).flatMap((h) => h.trials ?? []),
  ]
  return deliveryRows.find(match)
}

export function isPublicExecutionAuthorized(
  run: Run,
  ticket: Execution,
  records?: Partial<Pick<Records, 'get'>>,
): boolean {
  if (ticket.scope !== 'development') return false
  const owner = findPublicExecutionRow(run, ticket)
  if (owner) return isPublicRowAuthorized(run, owner, records)
  return !isMaterialGroupRevoked(run, 'development-inputs', records)
}

export function publicSubmissionIntact(run: Run, ticket: Execution, answer: Answer, root?: string) {
  if (!root) return true
  try {
    verifySubmission(root, run.projectId ?? run.id, ticket, answer)
    return true
  } catch {
    return false
  }
}

export function verifiedTrialSnapshot(
  run: Run, records: Partial<Pick<Records, 'get' | 'environmentRoot'>>, execution: string,
) {
  const ticket = publicTrialExecutions(run).find(t => t.id === execution)
  if (!ticket || !isPublicExecutionAuthorized(run, ticket, records)) return
  const saved = trialSnapshot(run, ticket, run.comparisons ?? [], run.attempts ?? [])
  if (!saved || !isPublicRowAuthorized(run, saved.row, records) ||
      !publicSubmissionIntact(run, ticket, saved.summary.submitted, records.environmentRoot)) return
  return { ticket, ...saved }
}

// An evaluation is allowed on a scored trial or an ungraded observation.
// Reused answers are authorized by the local case and the source receipt.
export function publicEvaluationTarget(run: Run, records: Records, execution: string) {
  const local = verifiedTrialSnapshot(run, records, execution)
  const rows = [...run.comparisons ?? [], ...(run.attempts ?? []).flatMap(a => a.comparisons ?? [])]
  if (local) {
    const diagnostic = run.publicObservations?.find(o => o === local.row)
    const candidate = diagnostic?.candidateNo ?? local.ticket.publicTrial?.candidate
    if (candidate === undefined) return
    const parent = rows.find(r => r.repetitions?.includes(local.row))
    const repeat = parent ? parent.repetitions!.indexOf(local.row) + 1 : diagnostic?.repeatOf?.ordinal
    return { ...local, candidate, repeat, sourceRunId: run.id }
  }
  if (run.executionHistory?.some(t => t.id === execution)) return
  // Only follow the reuse link issued on an active local case. The previous
  // case may have had a different rubric, which must never replace this one.
  for (const { row: base } of publicSlots(run)) {
    const bases = [base, ...(run.attempts ?? []).map(a => publicResult(a, base))]
    for (const [candidate, owner] of bases.entries()) {
      if (!owner) continue
      const side = candidate ? 'candidate' : 'original'
      const slots = [owner, ...owner.repetitions ?? []]
      const repeat = slots.findIndex(slot => slot.executionIds?.[side] === execution)
      if (repeat < 0) continue
      const row = slots[repeat]
      if (!row[side] || !row.reusedExecutions?.[side] ||
          ![base, owner, row].every(slot => isPublicRowAuthorized(run, slot, records))) return
      const resolved = resolveComparisonReceipt(run, row, side, { records, environmentRoot: records.environmentRoot })
      if (!resolved?.crossRun) return
      const { ticket, sourceRunId } = resolved
      if (ticket.scope !== 'development' || ticket.side !== side || ticket.input !== taskInput(row.check) ||
          ticket.answerDigest !== digest(row[side]) || executionVersion(row.check, ticket, run.browserEnvironment) !== ticket.version ||
          (run.executionEnvironment && ticket.environment !== run.executionEnvironment)) return
      const skills = candidate ? run.attempts?.[candidate - 1].skills : undefined
      if (candidate && (!skills || digest(skills.map(deployedComponentDigest)) !== ticket.components)) return
      const origin = records.get(sourceRunId, run.projectId ?? run.id)
      const saved = origin && verifiedTrialSnapshot(origin, records, execution)
      if (!saved || saved.row.caseId !== row.caseId || saved.row.source !== row.source ||
          saved.row.materialGroupId !== row.materialGroupId) return
      return { ...saved, row, ticket, repeat, candidate, sourceRunId }
    }
  }
}

export function verifiedPublicObservation(
  run: Run, records: Partial<Pick<Records, 'get' | 'environmentRoot'>>, execution: string,
) {
  const saved = verifiedTrialSnapshot(run, records, execution)
  if (!saved || !isUngradedTrial(saved.row)) return
  const { ticket } = saved
  const diagnostic = run.publicObservations?.find(r => r === saved.row)
  return { row: saved.row, diagnostic, side: ticket.side, candidate: diagnostic?.candidateNo ?? ticket.publicTrial?.candidate }
}

// A trial can end with a viewable submission. Keep the observation in its
// original collection so it never acquires a grade, quota credit or a vote.
// An incomplete observation has no submitted answer, but its issued request
// can still authenticate the journal of that attempt. Never grant a read based
// on an unbound or late answer, or on another candidate's execution ID.
export function matchesObservationAttempt(run: Run, row: PublicObservation, ticket: Execution) {
  const side = row.candidateNo ? 'candidate' : 'original'
  if (!Number.isSafeInteger(row.candidateNo) || row.candidateNo < 0 || row.kind !== 'development' ||
      row.source !== 'agent' || !row.observeOnly || row.review ||
      !matchesObservationSample(row) ||
      row.grading || row.originalVerdict || row.candidateVerdict || observationConflict(run, row.check) || ticket.grading ||
      ticket.scope !== 'development' || ticket.side !== side || row.executionIds?.[side] !== ticket.id ||
      ticket.revision !== row.revision || row.revision !== (run.conversation?.revision ?? 1) ||
      ticket.environment !== run.executionEnvironment || ticket.reusedFrom ||
      ticket.status === 'completed' || ticket.status === 'reused') return false
  const skills = row.candidateNo ? run.attempts?.[row.candidateNo - 1]?.skills : undefined
  const empty = ticket.components === digest([])
  if (row.candidateNo ? !skills || ticket.components !== digest(skills.map(deployedComponentDigest)) :
      run.baselineId ? empty : !empty) return false
  try {
    return taskInput(row.check) === ticket.input && executionVersion(row.check, ticket, run.browserEnvironment) === ticket.version
  } catch {
    return false
  }
}

// Callers must first bind the execution to an authorized public ticket and
// its original submission. The workspace journal is authoritative; command
// labels and activity are useful diagnostics but cannot fill gaps in it.
export function executionAudit(root: string | undefined, project: string, ticket: Execution, answer?: Answer) {
  try {
    if (root && ticket.receipt && answer) {
      verifySubmission(root, project, ticket, answer)
      return readInteractionEvidence(root, project, ticket.receipt)
    }
    if (root && ticket.status !== 'completed' && ticket.status !== 'reused')
      return readInteractionAttempt(root, project, ticket.id, ticket.id)
    if (answer) return legacyInteractionEvidence(answer)
    return unavailable('missing')
  } catch {
    return unavailable('unverified')
  }
}

export function publicExecutionEvidence(run: Run, ticket: Execution, answer?: Answer, root?: string) {
  const audit = executionAudit(root, run.projectId ?? run.id, ticket, answer)
  const report = answer?.environment
  const activity = report ? undefined : executionOperations(run, ticket)
  const history = report ? taskOperations(report) : orderedOperations(activity ?? [])
  const operationSource = report ? 'submission' : history.operations.length ? 'activity' : answer?.service ? 'submission' :
    audit.coverage.length ? 'journal' : 'unavailable'
  return {
    operationSource,
    // An empty component timeline cannot establish the order of service
    // interactions. The audit reports the actual source and its coverage.
    order: report || history.operations.length ? history.order : 'unavailable' as const,
    operations: history.operations,
    ...(answer?.service && { service: publicServiceEvidence(answer.service) }),
    ...(report && { taskEnvironment: publicTaskReport(report) }),
    audit,
  }
}

// This is an observation receipt, not a Comparison or a grade. It can be
// reconstructed from the identical public submission on subsequent reads.
export function publicObservationResult(run: Run, row: PublicObservation, ticket: Execution, reused: boolean, root?: string) {
  const answer = publicTrialAnswer(row, ticket.side)
  if (!answer) return
  return {
    scope: trialScope(row),
    observeOnly: true, diagnosticOnly: true, graded: false, candidate: row.candidateNo, execution: ticket.id, reused,
    durationMs: answer.durationMs, answer,
    capture: ticket.trace?.capture ?? 'unavailable', calls: ticket.trace?.calls,
    ...publicExecutionEvidence(run, ticket, row[ticket.side], root),
    note: (reused ? '沿用原答卷，列出原次用时。' : '本次独立运行。') +
      '原卷仅观察，未计为判据通过。用 inspect_trial_execution 核对回执，view=check 查阅事后补判，diagnose_trial 检查文件。',
  }
}
