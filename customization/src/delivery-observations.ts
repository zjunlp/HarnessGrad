import type { Comparison, Run } from '../contract.ts'
import { installedSubmissions, recordedRows, type Delivery, type DeliveryAttempt } from './delivery-contract.ts'
import { digest, executionVersion, installationBinding, taskInput } from './execution.ts'
import { deployedComponentDigest } from './components.ts'
import { ifFilesAvailable } from './run-files.ts'
import type { Execution } from './project-contract.ts'

type Origin = {
  kind: 'fresh' | 'regraded' | 'reusedGrade' | 'unknown'
  fromAttempt?: number
}
const unknown: Origin = Object.freeze({ kind: 'unknown' })

// The installed scripts and the managed project receipt are bound to the ZIP.
export function sameInstallation(a: DeliveryAttempt | undefined, b: DeliveryAttempt | undefined) {
  return a?.install === 'pass' && b?.install === 'pass' &&
    !!a.configuration && a.configuration === b.configuration &&
    !!a.archiveSha256 && a.archiveSha256 === b.archiveSha256 &&
    !!a.environmentSha256 && a.environmentSha256 === b.environmentSha256
}

// This describes previously recorded work. It neither authorizes access to
// submissions nor replaces the installer's checks before dispatch or reuse.
export function deliveryOrigins(run: Run, delivery: Delivery) {
  const attempts = [...(delivery.history ?? []), delivery]
  const rows = attempts.map((entry, i) => recordedRows(entry, i + 1 < attempts.length))
  const tickets = new Map<string, Execution | undefined>()
  for (const item of run.executionHistory ?? []) tickets.set(item.id, tickets.has(item.id) ? undefined : item)

  function bound(item: Execution, attempt: number, sample: number, row: Comparison) {
    const entry = attempts[attempt - 1]
    return entry?.install === 'pass' && !!entry.configuration && !!item.installation?.binding &&
      item.installation.binding === installationBinding({ ...run, delivery: entry }, attempt, sample, row) &&
      item.scope === 'installation' && item.side === 'candidate' && item.components === entry.configuration &&
      item.revision === (run.conversation?.revision ?? 1) && item.grading === row.grading?.version &&
      item.version === executionVersion(row.check, item, run.browserEnvironment)
  }

  // A restart during grading may happen more than once. Follow only
  // earlier matching installation tickets back to the actual workspace.
  function regraded(ticket: Execution, attempt: number, sample: number, row: Comparison): Origin {
    const receipt = ticket.receipt!
    let current = ticket
    for (let i = attempt - 1; i > 0; i--) {
      if (current.reusedFrom?.runId !== run.id) return unknown
      const prior = tickets.get(current.reusedFrom.id)
      if (!prior || prior.version !== ticket.version || prior.status === 'running' ||
          (prior.answerDigest && prior.answerDigest !== ticket.answerDigest) ||
          (prior.receipt && (prior.receipt.evidenceDigest !== receipt.evidenceDigest ||
            prior.receipt.attemptId !== receipt.attemptId))) return unknown
      if (!sameInstallation(attempts[i - 1], attempts[attempt - 1])) continue
      const sources = rows[i - 1].filter(r => r.row.executionIds?.candidate === prior.id)
      // An interruption can lose the old row but leave a bound dispatch and
      // a workspace seal. The old ticket must still identify this exact task.
      if (!bound(prior, i, sources[0]?.sample ?? sample, row)) continue
      if (sources.length > 1 || sources[0]?.row.candidateVerdict) return unknown
      if (prior.status !== 'reused')
        return prior.id === receipt.attemptId && !prior.reusedFrom ? { kind: 'regraded', fromAttempt: i } : unknown
      current = prior
      sample = sources[0]?.sample ?? sample
    }
    return unknown
  }

  // Follow an approved same-run execution reuse citation back to the original
  // bound installation attempt without requiring a synthetic reused Execution ticket.
  function regradedFromRef(ticket: Execution, attempt: number, sample: number, row: Comparison): Origin {
    const reuse = row.reusedExecutions?.candidate
    if (!reuse || reuse.sourceRunId !== run.id || reuse.executionId !== ticket.id) return unknown
    const receipt = ticket.receipt
    if (!receipt?.complete || receipt.attemptId !== ticket.id || ticket.reusedFrom) return unknown
    for (let i = attempt - 1; i > 0; i--) {
      if (!sameInstallation(attempts[i - 1], attempts[attempt - 1])) continue
      const sources = rows[i - 1].filter(r => r.row.executionIds?.candidate === ticket.id)
      if (sources.length > 1 || sources[0]?.row.candidateVerdict) return unknown
      const targetSample = sources[0]?.sample ?? sample
      if (bound(ticket, i, targetSample, row)) {
        return { kind: 'regraded', fromAttempt: i }
      }
    }
    return unknown
  }

  function origin(attempt: number, sample: number): Origin {
    const entry = attempts[attempt - 1]
    if (!entry || !Number.isSafeInteger(sample) || sample < 1) return unknown
    const links = entry.reused?.filter(r => r.sample === sample) ?? []
    const from = links[0]?.from
    if (links.length > 1 || (links.length && (!Number.isSafeInteger(from) || from < 1 || from >= attempt ||
        !sameInstallation(attempts[from - 1], attempts[attempt - 1]))))
      return unknown
    const row = rows[attempt - 1].find(r => r.sample === sample)?.row
    // An archived grade reference has no local row. Its source is still
    // available by the explicit attempt and the original sample binding.
    if (!row && from && attempt < attempts.length) {
      const prior = rows[from - 1].find(r => r.sample === sample)?.row
      if (!prior?.candidateVerdict || origin(from, sample).kind === 'unknown')
        return unknown
      return { kind: 'reusedGrade', fromAttempt: from }
    }
    if (!row?.candidate || !row.check || (row.kind !== 'development' && row.kind !== 'ablation') || row.error) return unknown
    const id = row.executionIds?.candidate
    const ticket = id && tickets.get(id)
    if (!ticket || !ticket.receipt?.complete || ticket.receipt.version !== ticket.version ||
        ticket.receipt.operationId !== ticket.receipt.attemptId || ticket.answerDigest !== digest(row.candidate))
      return unknown
    const verdict = row.candidateVerdict
    if (verdict && !verdict.ungraded && (verdict.version !== ticket.grading || verdict.binding?.integrity !== 'verified' ||
        verdict.binding.executionId !== id || verdict.binding.side !== 'candidate' ||
        verdict.binding.answerSha256 !== ticket.answerDigest)) return unknown
    if (from) {
      const source = rows[from - 1].filter(r => r.row.executionIds?.candidate === id)
      if (source.length !== 1 || source[0].sample !== sample || !verdict || !source[0].row.candidateVerdict ||
          digest(source[0].row.candidateVerdict) !== digest(verdict) ||
          (!bound(ticket, from, source[0].sample, row) && regradedFromRef(ticket, from, source[0].sample, source[0].row).kind === 'unknown') ||
          origin(from, source[0].sample).kind === 'unknown')
        return unknown
      return { kind: 'reusedGrade', fromAttempt: from }
    }
    if (!bound(ticket, attempt, sample, row)) {
      return verdict ? regradedFromRef(ticket, attempt, sample, row) : unknown
    }
    if (ticket.status === 'completed' && !ticket.reusedFrom && ticket.receipt.attemptId === id)
      return { kind: 'fresh' }
    return ticket.status === 'reused' && verdict ? regraded(ticket, attempt, sample, row) : unknown
  }
  return origin
}

export function deliveryOrigin(run: Run, attempt: number, sample: number, delivery = run.delivery): Origin {
  return delivery ? deliveryOrigins(run, delivery)(attempt, sample) : unknown
}

// The Console and opinion citations use the same installed answer, even
// when delivery stopped before the final business summary was written.
export function installedEvidence(run: Run) {
  const delivery = run.delivery
  if (!delivery) return
  const submissions = installedSubmissions(delivery)
  let origin: ReturnType<typeof deliveryOrigins> | undefined
  const verified = (ticket: Execution) => {
    const entry = submissions.get(ticket.id)
    if (!entry?.candidate || !entry.row.candidate) return false
    const { candidate, attempt, sample, row } = entry
    const skills = candidate === run.selectedAttempt ? run.skills : run.attempts?.[candidate - 1]?.skills
    return !!skills && !!ifFilesAvailable(() => {
      origin ??= deliveryOrigins(run, delivery)
      return ticket.components === digest(skills.map(deployedComponentDigest)) &&
        ticket.input === taskInput(row.check) && origin(attempt, sample).kind !== 'unknown'
    })
  }
  return { submissions, verified }
}

export function deliveryReplay(run: Run, delivery = run.delivery) {
  if (!delivery) return
  const attempt = (delivery.history?.length ?? 0) + 1
  const origin = deliveryOrigins(run, delivery)
  const sources = (delivery.trials ?? []).map((_, i) => ({ sample: i + 1, ...origin(attempt, i + 1) }))
  const count = (kind: Origin['kind']) => sources.filter(r => r.kind === kind).length
  return {
    requested: delivery.business?.cases.reduce((sum, item) => sum + item.samples, 0) ?? 0, recorded: sources.length,
    // Count all grade references here, including those with unverified origins.
    reused: delivery.reused?.length ?? 0,
    ...(!delivery.business && { skipped: 'not_requested' }),
    fresh: count('fresh'), regraded: count('regraded'), reusedGrades: count('reusedGrade'),
    unknown: count('unknown'), sources,
  }
}
