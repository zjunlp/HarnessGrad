import type { Answer } from '../contract.ts'
import type { Execution } from './project-contract.ts'
import { digest } from './execution.ts'
import {
  EnvironmentEngine, EnvironmentIntegrityError, EnvironmentPending, readWorkspace, recoverWorkspace,
} from './environments/index.ts'

// Only the adapter output is sealed. Wall time is measured by the scheduler.
export function verifySubmission(root: string, project: string, ticket: Execution, answer: Answer) {
  const seal = ticket.receipt
  if (!seal) {
    if (ticket.dependencies) throw new EnvironmentIntegrityError()
    return
  }
  const { durationMs: _duration, ...body } = answer
  if (ticket.taskEnvironment !== body.environment?.digest || ticket.version !== seal.version || seal.attemptId !== seal.operationId ||
      (!ticket.reusedFrom && ticket.id !== seal.operationId) ||
      digest(readWorkspace(root, project, seal)) !== digest(body))
    throw new EnvironmentIntegrityError()
}

// Restore the result after a crash between sealing the environment and
// committing the Run. Do not dispatch another command to resolve ambiguity.
export function recoverSubmission(root: string, project: string, ticket: Execution) {
  const engine = new EnvironmentEngine(root, project)
  try {
    const status = engine.lookup(ticket.id)
    if (!status) {
      if (ticket.receipt) throw new EnvironmentIntegrityError()
      return
    }
    if (status.version !== ticket.version || status.attemptId !== ticket.id)
      throw new EnvironmentIntegrityError()
    if (status.phase === 'issued') throw new EnvironmentPending()
    if (!status.seal) return
    // Collect even a confirmed stop so the journal verifies the seal and
    // closes the instance before the scheduler dispatches its replacement.
    const saved = recoverWorkspace(root, project, ticket.id)
    if (!saved) {
      // A stopped workspace does not roll back the remote service. Treat a
      // missing acknowledgement just like a known write, not a safe retry.
      const pending = new Set<string>()
      for (const event of engine.events(ticket.id)) {
        if (event.id.startsWith('business-write-')) pending.add(event.id.slice('business-write-'.length))
        if (event.id.startsWith('business-rejected-')) pending.delete(event.id.slice('business-rejected-'.length))
      }
      if (pending.size) throw new EnvironmentPending('上次试用已向业务站点发起写入，可能已经生效。已阻止重发，请核对业务回执。')
      if (!ticket.receipt && (status.reason === 'cancelled' || status.reason === 'failed' || status.reason === 'budget')) return
      throw new EnvironmentIntegrityError()
    }
    if (ticket.taskEnvironment !== saved.answer.environment?.digest) throw new EnvironmentIntegrityError()
    const { sealedAt } = engine.read(saved.receipt)
    const answer = { ...saved.answer, durationMs: ticket.late?.durationMs ?? Math.max(0, sealedAt - ticket.at) }
    if (ticket.answerDigest && ticket.answerDigest !== digest(answer)) throw new EnvironmentIntegrityError()
    return { answer, receipt: saved.receipt }
  } finally {
    engine.dispose()
  }
}
