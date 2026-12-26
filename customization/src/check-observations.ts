import type { Comparison } from '../contract.ts'
import { invalidFor, unavailable } from './assessment-score.ts'
import type { Finding } from './evaluation/types.ts'
import type { Execution } from './project-contract.ts'

function category(kind: Finding['kind']) {
  switch (kind) {
    case 'files': case 'environment': case 'service': return kind
    case 'text': case 'json': case 'csv': case 'bytes': case 'model': case 'python': return 'content'
    default: return 'unknown'
  }
}

function status(row: Comparison, f: Finding) {
  if (f.invalidCriterion || invalidFor(row, f.requirement)) return 'invalid'
  if (f.outcome === 'not_applicable') return 'not_applicable'
  if (f.outcome && f.outcome !== f.status) return 'uncertain'
  if (f.contextOnly && f.status === 'pass') return 'context'
  return f.status === 'pass' || f.status === 'fail' || f.status === 'uncertain' ? f.status : 'unknown'
}

// Callers establish access to the submission. A grade needs its own binding.
// Preserve full verified finding details (requirement, reason, invalidity,
// evidence, metric) for all authorized development and installation readers
// without exposing anything to private/actor boundaries.
export function checkObservations(row: Comparison, ticket: Execution) {
  if (ticket.scope !== 'development' && ticket.scope !== 'installation') return
  const v = ticket.side === 'candidate' ? row.candidateVerdict : row.originalVerdict
  const b = v?.binding
  if (!v?.findings?.length || v.ungraded || v.invalidCriterion || unavailable(row) ||
      !ticket.grading || ticket.grading !== row.grading?.version || ticket.grading !== v.version ||
      b?.integrity !== 'verified' || b.side !== ticket.side || b.executionId !== ticket.id ||
      !ticket.answerDigest || b.answerSha256 !== ticket.answerDigest) return
  return v.findings.map((f, i) => ({
    number: i + 1,
    kind: category(f.kind),
    status: status(row, f),
    ...(f.requirement && { requirement: f.requirement }),
    ...(f.reason && { reason: f.reason }),
    ...(f.invalidCriterion && { invalidCriterion: f.invalidCriterion }),
    ...(f.evidence && { evidence: f.evidence }),
    ...(f.metric && { metric: f.metric }),
  }))
}
