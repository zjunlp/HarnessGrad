import { effectiveStatus, scoringConflict } from './assessment-score.ts'
import type { Run } from '../contract.ts'

function empty() {
  return {
    planned: 0, completed: 0, running: 0, pending: 0, passed: 0, assessed: 0,
    unavailable: 0, unknown: 0, failedAttempts: 0,
  }
}

// Count each planned side once. Attempts, regrades, repeats and clean installs
// are different observations and must not change the number of planned inputs.
export function experimentSummary(run: Run) {
  const report = { original: empty(), candidate: empty() }
  const receipts = new Map(run.executionHistory?.map(ticket => [ticket.id, ticket]))
  const live = !['ready', 'unchanged', 'failed', 'cancelled'].includes(run.stage)
  for (const row of run.comparisons ?? []) {
    for (const side of ['original', 'candidate'] as const) {
      const id = row.executionIds?.[side]
      const ticket = id ? receipts.get(id) : undefined
      const answer = row[side]
      const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
      if (!answer && !verdict && !ticket && (side === 'original'
        ? row.candidateOnly && !!(run.skills || run.selectedAttempt || row.candidate) && run.policy !== 'repair'
        : !run.skills && !run.selectedAttempt)) continue
      const count = report[side]
      count.planned++
      // Only an explicit retry chain belongs to this slot. Matching a task
      // label or an input hash would also pick up other versions and repeats.
      const seen = new Set<string>()
      for (let t = ticket; t && t.side === side && !seen.has(t.id); t = t.retryOf ? receipts.get(t.retryOf) : undefined) {
        seen.add(t.id)
        if (t.status === 'failed' || t.status === 'interrupted') count.failedAttempts++
      }
      if (ticket?.status === 'running' && live) {
        count.running++
        count.pending++
        continue
      }
      if (answer) count.completed++
      const status = effectiveStatus(row, side)
      if (ticket?.status === 'failed' && ticket.failureOrigin === 'candidate') count.unavailable++
      else if (answer && verdict && !row.error && !verdict.invalidCriterion &&
               !verdict.ungraded && (status === 'pass' || status === 'fail') && !scoringConflict(row) &&
               (!row.review || ['accept','overlap'].includes(row.review.status)) &&
               (!row.grading || row.grading.status === 'validated') &&
               (!ticket || ticket.status === 'completed' || ticket.status === 'reused')) {
        count.assessed++
        if (status === 'pass') count.passed++
      } else if (live && !verdict && !row.error && (!ticket || answer)) count.pending++
      else count.unknown++
    }
  }
  return report
}

// Charge the attempt that actually ran, including unsuccessful attempts.
// Reused answers retain original counters in the evidence for audit.
export function actorUsage(history: Run['executionHistory']) {
  const result = { attempts: 0, reportedAttempts: 0, input: 0, output: 0, requests: 0, reportedRequests: 0 }
  for (const ticket of history ?? []) {
    if (ticket.status === 'running' || ticket.status === 'reused' || ticket.reusedFrom) continue
    if (!ticket.operationId && !ticket.trace && !ticket.receipt) continue
    result.attempts++
    const usage = ticket.trace?.usage
    if (!usage) continue
    result.reportedAttempts++
    result.input += usage.input
    result.output += usage.output
    result.requests += usage.requests
    result.reportedRequests += usage.reportedRequests
  }
  if (result.reportedAttempts && Object.values(result).every(Number.isSafeInteger)) return result
}
