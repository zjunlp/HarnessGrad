import type { Answer, Comparison, PublicObservation, Run } from '../contract.ts'
import {
  legacyInteractionEvidence, readInteractionAttempt, readInteractionEvidence, type InteractionEvidence,
} from './environments/interaction-evidence.ts'
import type { Execution } from './project-contract.ts'
import type { Records } from './records.ts'
import { isMaterialGroupRevokedLive, resolveComparisonSource } from './controls.ts'
import { componentDigest } from './components.ts'
import { digest, executionVersion, taskInput } from './execution.ts'
import { hasFileReference } from './file-contract.ts'
import { verifySubmission } from './sealed-submission.ts'
import { publicTrialAnswer, publicServiceEvidence, publicTaskReport, taskOperations } from './task-environment-context.ts'
import { orderedOperations } from './operation-order.ts'
import { executionOperations } from './trial-control.ts'

function unavailable(reason: InteractionEvidence['reason']): InteractionEvidence {
  return { schema: 'interaction-evidence-v1', reason, gaps: [], unresolved: 0, coverage: [], events: [] }
}

// Enforce live source, group revocation and seal authorization (Plan §4.1–§4.3 & §7.1).
// Never consult held-out or user-only materials to reject or censor legitimate development trials.
export function isMaterialGroupRevoked(
  run: Run,
  groupId?: string,
  records?: Partial<Pick<Records, 'get'>>,
): boolean {
  const target = groupId ?? 'development-inputs'
  return isMaterialGroupRevokedLive(run, target, records)
}

export function isPublicRowAuthorized(
  run: Run,
  row: Comparison | PublicObservation,
  records?: Partial<Pick<Records, 'get'>>,
): boolean {
  if (row.error) return false
  if (row.source === 'history') return false
  if (row.kind !== 'development' && row.kind !== 'ablation') return false
  if ('sourceRunId' in row && row.sourceRunId && row.sourceRunId !== run.id &&
      !resolveComparisonSource(run, row, records).usable) return false
  const groupId = 'materialGroupId' in row ? row.materialGroupId : undefined
  return !isMaterialGroupRevoked(run, groupId, records)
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

// An incomplete observation has no submitted answer, but its issued request
// can still authenticate the journal of that attempt. Never grant a read based
// on an unbound or late answer, or on another candidate's execution ID.
export function matchesObservationAttempt(run: Run, row: PublicObservation, ticket: Execution) {
  const side = row.candidateNo ? 'candidate' : 'original'
  if (!Number.isSafeInteger(row.candidateNo) || row.candidateNo < 0 || row.kind !== 'development' ||
      row.source !== 'agent' || !row.observeOnly || row.review || row.reservedIndex || row.planId ||
      row.grading || row.originalVerdict || row.candidateVerdict || row.check.expected || row.check.scoring ||
      hasFileReference(row.check.fileTask) || ticket.grading ||
      ticket.scope !== 'development' || ticket.side !== side || row.executionIds?.[side] !== ticket.id ||
      ticket.revision !== row.revision || row.revision !== (run.conversation?.revision ?? 1) ||
      ticket.environment !== run.executionEnvironment || ticket.reusedFrom ||
      ticket.status === 'completed' || ticket.status === 'reused') return false
  const skills = row.candidateNo ? run.attempts?.[row.candidateNo - 1]?.skills : undefined
  const empty = ticket.components === digest([])
  if (row.candidateNo ? !skills || ticket.components !== digest(skills.map(componentDigest)) :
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

// Both callers authorize the original submission first. A recheck is a
// reading of that exact record, never a grade or another execution.
export function serviceRechecks(run: Run, ticket: Execution, answer?: Answer) {
  if (ticket.scope !== 'development' || !answer || !run.serviceRechecks?.length ||
      ticket.answerDigest !== digest(answer)) return []
  return run.serviceRechecks.filter(r => r.execution === ticket.id && r.input === ticket.input &&
    r.answerDigest === ticket.answerDigest).map(r => ({ ...r,
      current: r.interpretation === run.interpretationRevisions?.at(-1)?.version &&
        digest(r.rules) === digest(run.protocol?.crossCase ?? []),
    }))
}

export function publicExecutionEvidence(run: Run, ticket: Execution, answer?: Answer, root?: string) {
  const rechecks = serviceRechecks(run, ticket, answer)
  const audit = executionAudit(root, run.projectId ?? run.id, ticket, answer)
  const report = answer?.environment
  const activity = report ? undefined : executionOperations(run, ticket)
  const history = report ? taskOperations(report) : orderedOperations(activity ?? [])
  const operationSource = report ? 'submission' : history.operations.length ? 'activity' : answer?.service ? 'submission' :
    audit.coverage.length ? 'journal' : 'unavailable'
  return {
    operationSource,
    ...(rechecks.length && { serviceRechecks: rechecks }),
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
    observeOnly: true, diagnosticOnly: true, graded: false, candidate: row.candidateNo, execution: ticket.id, reused,
    durationMs: answer.durationMs, answer,
    capture: ticket.trace?.capture ?? 'unavailable', calls: ticket.trace?.calls,
    ...publicExecutionEvidence(run, ticket, row[ticket.side], root),
    note: (reused ? '沿用原答卷，列出原次用时。' : '本次独立运行。') +
      '仅供观察，未验题或评分，不计计划与改善。用 inspect_trial_execution 核对回执，diagnose_trial 检查文件。',
  }
}
