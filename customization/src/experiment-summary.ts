import { effectiveStatus, pairedChecks, pairOutcome, scoringConflict } from './assessment-score.ts'
import type { Answer, Comparison, Run, Verdict } from '../contract.ts'
import { canonicalInputKey, usesDailyRequest } from './case-identity.ts'

export interface VerdictBreakdown {
  passed: number
  failed: number
  uncertain: number
  ungraded: number
  unmeasured: number
  error: number
}

export interface ObservationSummary {
  total: number
  completed: number
  failed: number
}

export interface DailySummary {
  total: number
  passed: number
  failed: number
  uncertain: number
  unmeasured: number
}

export interface ExecutionFactsSummary {
  withCommands: number
  commandFailures: number
  commandSuccesses: number
  withArtifacts: number
  recoveredArtifactCount: number
  extraArtifactCount: number
  commandSucceededButVerdictFailed: number
  commandFailedButVerdictPassed: number
  verdictPassed: number
  verdictFailed: number
}

export interface SideExperimentSummary {
  planned: number
  completed: number
  running: number
  pending: number
  assessed: number
  passed: number
  failed: number
  unavailable: number
  unknown: number
  error: number
  failedAttempts: number
  reused: number
  reusedPassed: number
  reusedFailed: number
  observations: ObservationSummary
  distinctInputs: number
  first: VerdictBreakdown
  repeats: VerdictBreakdown
  daily: DailySummary
  executionFacts: ExecutionFactsSummary
}

export interface PairDeltaSummary {
  total: number
  comparable: number
  gains: number
  losses: number
  ties: number
  mixed: number
  inconclusive: number
}

export interface CriterionChangeSummary {
  fixed: number
  regressed: number
  unchanged: number
  unknown: number
}

export interface ExperimentSummaryReport {
  original: SideExperimentSummary
  candidate: SideExperimentSummary
  distinctInputs: number
  comparablePairs: PairDeltaSummary
  criterionChanges: CriterionChangeSummary
  observations: ObservationSummary
}

type Side = 'original' | 'candidate'
type ExecutionTicket = NonNullable<Run['executionHistory']>[number]

function emptyVerdicts(): VerdictBreakdown {
  return { passed: 0, failed: 0, uncertain: 0, ungraded: 0, unmeasured: 0, error: 0 }
}

function emptyObservations(): ObservationSummary {
  return { total: 0, completed: 0, failed: 0 }
}

function emptyDaily(): DailySummary {
  return { total: 0, passed: 0, failed: 0, uncertain: 0, unmeasured: 0 }
}

function emptyExecutionFacts(): ExecutionFactsSummary {
  return {
    withCommands: 0,
    commandFailures: 0,
    commandSuccesses: 0,
    withArtifacts: 0,
    recoveredArtifactCount: 0,
    extraArtifactCount: 0,
    commandSucceededButVerdictFailed: 0,
    commandFailedButVerdictPassed: 0,
    verdictPassed: 0,
    verdictFailed: 0,
  }
}

function emptySide(): SideExperimentSummary {
  return {
    planned: 0,
    completed: 0,
    running: 0,
    pending: 0,
    assessed: 0,
    passed: 0,
    failed: 0,
    unavailable: 0,
    unknown: 0,
    error: 0,
    failedAttempts: 0,
    reused: 0,
    reusedPassed: 0,
    reusedFailed: 0,
    observations: emptyObservations(),
    distinctInputs: 0,
    first: emptyVerdicts(),
    repeats: emptyVerdicts(),
    daily: emptyDaily(),
    executionFacts: emptyExecutionFacts(),
  }
}

function classifyAttempt(row: Comparison, side: Side, ticket: ExecutionTicket | undefined) {
  const answer = row[side]
  const verdict: Verdict | undefined = side === 'original' ? row.originalVerdict : row.candidateVerdict
  const status = effectiveStatus(row, side)
  const validGrade = Boolean(
    answer &&
      verdict &&
      !row.error &&
      !verdict.invalidCriterion &&
      !verdict.ungraded &&
      (status === 'pass' || status === 'fail') &&
      !scoringConflict(row) &&
      (!row.review || ['accept', 'overlap'].includes(row.review.status)) &&
      (!row.grading || row.grading.status === 'validated') &&
      (!ticket || ticket.status === 'completed' || ticket.status === 'reused'),
  )
  let bucket: keyof VerdictBreakdown
  if (row.error || (!answer && (ticket?.status === 'failed' || ticket?.status === 'interrupted'))) {
    bucket = 'error'
  } else if (!answer) {
    bucket = 'unmeasured'
  } else if (!verdict || verdict.ungraded) {
    bucket = 'ungraded'
  } else if (validGrade && status === 'pass') {
    bucket = 'passed'
  } else if (validGrade && status === 'fail') {
    bucket = 'failed'
  } else {
    bucket = 'uncertain'
  }
  return { answer, verdict, status, validGrade, bucket }
}

function recordExecutionFacts(
  facts: ExecutionFactsSummary,
  answer: Answer,
  validGrade: boolean,
  status: Verdict['status'] | undefined,
) {
  const cmds = answer.commands ?? []
  const execs = answer.executions ?? []
  if (cmds.length > 0 || execs.length > 0) facts.withCommands++
  let hasCmdFailure = false
  let hasCmdSuccess = false
  for (const cmd of cmds) {
    if (cmd.exitCode === 0) {
      facts.commandSuccesses++
      hasCmdSuccess = true
    } else if (cmd.exitCode !== null && cmd.exitCode !== 0) {
      facts.commandFailures++
      hasCmdFailure = true
    }
  }
  for (const exec of execs) {
    if (exec.status === 'succeeded') {
      facts.commandSuccesses++
      hasCmdSuccess = true
    } else if (exec.status === 'failed') {
      facts.commandFailures++
      hasCmdFailure = true
    }
  }
  const artifactCount = Object.keys(answer.artifacts ?? {}).length
  if (artifactCount > 0) {
    facts.withArtifacts++
    facts.recoveredArtifactCount += artifactCount
  }
  facts.extraArtifactCount += answer.extraArtifactCount ?? 0
  if (validGrade && status === 'pass') {
    facts.verdictPassed++
    if (hasCmdFailure) facts.commandFailedButVerdictPassed++
  } else if (validGrade && status === 'fail') {
    facts.verdictFailed++
    if (hasCmdSuccess && !hasCmdFailure) facts.commandSucceededButVerdictFailed++
  }
}

// Count each planned graded side once directly from actual Comparison, Execution
// and Verdict records. Observe-only rows, reused executions, repeats, distinct
// inputs, daily requests, paired deltas, criterion deltas and execution facts
// are kept strictly separated with explicit denominators.
export function experimentSummary(run: Run): ExperimentSummaryReport {
  const report: ExperimentSummaryReport = {
    original: emptySide(),
    candidate: emptySide(),
    distinctInputs: 0,
    comparablePairs: { total: 0, comparable: 0, gains: 0, losses: 0, ties: 0, mixed: 0, inconclusive: 0 },
    criterionChanges: { fixed: 0, regressed: 0, unchanged: 0, unknown: 0 },
    observations: emptyObservations(),
  }
  const receipts = new Map(run.executionHistory?.map(ticket => [ticket.id, ticket]))
  const live = !['ready', 'unchanged', 'failed', 'cancelled'].includes(run.stage)
  const hasCandidateContext = Boolean(run.skills || run.selectedAttempt || run.versionKind === 'bare')
  const sideInputs: Record<Side, Set<string>> = { original: new Set(), candidate: new Set() }
  const allInputs = new Set<string>()

  for (const row of run.comparisons ?? []) {
    const hasCandidate = hasCandidateContext || Boolean(row.candidate)
    if (row.observeOnly) {
      for (const side of ['original', 'candidate'] as const) {
        const id = row.executionIds?.[side]
        const ticket = id ? receipts.get(id) : undefined
        const answer = row[side]
        const active =
          Boolean(answer || ticket || row.error) ||
          (side === 'original' ? !row.candidateOnly : !row.originalOnly && hasCandidate)
        if (!active) continue
        report[side].observations.total++
        report.observations.total++
        if (answer && !row.error && ticket?.status !== 'failed' && ticket?.status !== 'interrupted') {
          report[side].observations.completed++
          report.observations.completed++
        } else if (row.error || ticket?.status === 'failed' || ticket?.status === 'interrupted') {
          report[side].observations.failed++
          report.observations.failed++
        }
      }
      continue
    }

    const inputKey = canonicalInputKey(row.check.prompt, row.check.fileTask)
    const isDaily = Boolean(run.dailyRequest && usesDailyRequest(row.check, run.dailyRequest))

    for (const side of ['original', 'candidate'] as const) {
      const id = row.executionIds?.[side]
      const ticket = id ? receipts.get(id) : undefined
      const { answer, verdict, status, validGrade, bucket } = classifyAttempt(row, side, ticket)
      const reuseRef = row.reusedExecutions?.[side]
      if (
        !answer &&
        !verdict &&
        !ticket &&
        !reuseRef &&
        (side === 'original'
          ? row.candidateOnly && hasCandidate && run.policy !== 'repair'
          : (row.originalOnly && run.policy !== 'repair') || !hasCandidateContext)
      ) {
        continue
      }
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
        count.first.unmeasured++
        if (isDaily) {
          count.daily.total++
          count.daily.unmeasured++
        }
        continue
      }

      count.first[bucket]++

      const isReused = Boolean(
        reuseRef || ticket?.status === 'reused' || ticket?.reusedFrom || verdict?.reusedFrom,
      )
      if (isReused && (answer || reuseRef)) {
        count.reused++
        if (validGrade && status === 'pass') count.reusedPassed++
        else if (validGrade && status === 'fail') count.reusedFailed++
      } else {
        if (answer) count.completed++
        if (ticket?.status === 'failed' && ticket.failureOrigin === 'candidate') {
          count.unavailable++
          count.error++
        } else if (validGrade) {
          count.assessed++
          if (status === 'pass') count.passed++
          else count.failed++
        } else if (live && !verdict && !row.error && (!ticket || answer)) {
          count.pending++
        } else {
          count.unknown++
          if (row.error || ticket?.status === 'failed' || ticket?.status === 'interrupted') count.error++
        }
      }

      if (answer) {
        sideInputs[side].add(inputKey)
        allInputs.add(inputKey)
        recordExecutionFacts(count.executionFacts, answer, validGrade, status)
      }

      if (isDaily) {
        count.daily.total++
        if (!answer) count.daily.unmeasured++
        else if (validGrade && status === 'pass') count.daily.passed++
        else if (validGrade && status === 'fail') count.daily.failed++
        else count.daily.uncertain++
      }

      for (const rep of row.repetitions ?? []) {
        if (rep.observeOnly) continue
        const repId = rep.executionIds?.[side]
        const repTicket = repId ? receipts.get(repId) : undefined
        const repVerdict = side === 'original' ? rep.originalVerdict : rep.candidateVerdict
        if (!rep[side] && !repVerdict && !repTicket && !rep.error) continue
        count.repeats[classifyAttempt(rep, side, repTicket).bucket]++
      }
    }

    const bothPresent = Boolean(row.original && row.candidate)
    const pairedPlanned = bothPresent || (hasCandidate && !row.candidateOnly && !row.originalOnly)
    if (pairedPlanned) {
      report.comparablePairs.total++
      const outcome = bothPresent ? pairOutcome(row) : 'unresolved'
      if (outcome === 'unresolved' || outcome === 'conflict') {
        report.comparablePairs.inconclusive++
      } else {
        report.comparablePairs.comparable++
        const checks = pairedChecks(row)
        for (const ch of checks) report.criterionChanges[ch.change]++
        if (outcome === 'gain') report.comparablePairs.gains++
        else if (outcome === 'loss') report.comparablePairs.losses++
        else if (checks.some(c => c.change === 'fixed') && checks.some(c => c.change === 'regressed'))
          report.comparablePairs.mixed++
        else report.comparablePairs.ties++
      }
    }
  }

  report.original.distinctInputs = sideInputs.original.size
  report.candidate.distinctInputs = sideInputs.candidate.size
  report.distinctInputs = allInputs.size
  return report
}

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
