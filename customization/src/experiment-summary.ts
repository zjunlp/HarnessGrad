import {
  criterionTiming, effectiveStatus, freshPair, isUngradedTrial, pairedChecks, pairOutcome, reusedExecution, supplementalPair,
} from './assessment-score.ts'
import type { Answer, Comparison, Run, Verdict } from '../contract.ts'
import { canonicalInputKey, usesDailyRequest } from './case-identity.ts'
import { currentDisputes, disputeAffects, statusWithDisputes } from './field/disputes.ts'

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
  commandUnknown: number
  withComponents: number
  componentFailures: number
  componentSuccesses: number
  componentUnknown: number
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
    commandUnknown: 0,
    withComponents: 0,
    componentFailures: 0,
    componentSuccesses: 0,
    componentUnknown: 0,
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

function classifyAttempt(row: Comparison, side: Side, ticket: ExecutionTicket | undefined, withheld: boolean, read: typeof effectiveStatus) {
  const answer = row[side]
  const verdict: Verdict | undefined = side === 'original' ? row.originalVerdict : row.candidateVerdict
  const status = withheld ? 'uncertain' : read(row, side)
  const validGrade = Boolean(
    answer &&
      verdict &&
      !row.error &&
      !verdict.invalidCriterion &&
      !verdict.ungraded &&
      (status === 'pass' || status === 'fail') &&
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
  // A script can have both a shell exit and a component receipt. MCP has
  // only the latter. Never add the two counts as separate commands.
  if (cmds.length) facts.withCommands++
  if (execs.length) facts.withComponents++
  let failures = 0, successes = 0
  for (const { exitCode } of cmds) {
    if (exitCode === 0) successes++
    else if (Number.isSafeInteger(exitCode)) failures++
    else facts.commandUnknown++
  }
  facts.commandSuccesses += successes
  facts.commandFailures += failures
  for (const { status } of execs) {
    if (status === 'succeeded') facts.componentSuccesses++
    else if (status === 'failed') facts.componentFailures++
    else facts.componentUnknown++
  }
  const artifactCount = Object.keys(answer.artifacts ?? {}).length
  if (artifactCount > 0) {
    facts.withArtifacts++
    facts.recoveredArtifactCount += artifactCount
  }
  facts.extraArtifactCount += answer.extraArtifactCount ?? 0
  if (validGrade && status === 'pass') {
    facts.verdictPassed++
    if (failures) facts.commandFailedButVerdictPassed++
  } else if (validGrade && status === 'fail') {
    facts.verdictFailed++
    if (successes && successes === cmds.length) facts.commandSucceededButVerdictFailed++
  }
}

export function singleTrialSide(run: Pick<Run, 'variant'>, row: Comparison): Side | undefined {
  if (run.variant) return
  if (row.originalOnly) return 'original'
  if (row.candidateOnly) return 'candidate'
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
  const field = run.acceptance?.field
  const pairs = run.evidenceReport?.pairedCases ?? field?.report?.coverage.pairedCases
  const disputes = currentDisputes(run)
  const read = statusWithDisputes(disputes, run.comparisons)
  const live = !['ready', 'unchanged', 'failed', 'cancelled'].includes(run.stage)
  const hasCandidateContext = Boolean(run.skills || run.selectedAttempt || run.versionKind === 'bare')
  const sideInputs: Record<Side, Set<string>> = { original: new Set(), candidate: new Set() }
  const allInputs = new Set<string>()

  const rows = run.comparisons ?? []
  // When no candidate was locked, each candidate answer remains on the
  // attempt that produced it. Count it once, without implying a comparison.
  const separateAttempts = run.stoppedWithoutTarget || run.versionKind === 'baseline' ||
    (!run.versionKind && !!run.attempts?.length && !run.selectedAttempt)
  const cases: { row: Comparison; sides: Side[] }[] = rows.map(row => ({
    row, sides: separateAttempts ? ['original'] : ['original', 'candidate'],
  }))
  if (separateAttempts) {
    const visible = new Set(rows.flatMap(row => row.publicCase ? [row.publicCase.id] : []))
    for (const attempt of run.attempts ?? []) {
      for (const row of attempt.comparisons ?? []) {
        if (row.publicCase && visible.has(row.publicCase.id) &&
            (row.candidate || row.candidateVerdict || row.executionIds?.candidate))
          cases.push({ row, sides: ['candidate'] })
      }
    }
  }
  for (const [index, { row, sides }] of cases.entries()) {
    const comparison = index + 1
    const withheld = (side: Side, target = row, repeat?: number, criterion?: string) => {
      if (field?.disputes) return disputeAffects(disputes, target, { comparison, side, repeat, criterion })
      // Console snapshots carry the result of checking the private dispute.
      const verdict = side === 'original' ? target.originalVerdict : target.candidateVerdict
      return !!(criterion ? verdict?.findings?.some(f => f.id === criterion && f.disputed) : verdict?.disputed)
    }
    const hasCandidate = hasCandidateContext || Boolean(row.candidate)
    const single = singleTrialSide(run, row)
    const planned = (side: Side) => row.historyOf ? Boolean(row[side] || row.executionIds?.[side])
      : single ? side === single : side === 'original' || hasCandidate
    if (isUngradedTrial(row)) {
      for (const side of sides) {
        for (const repeat of row.repetitions ?? []) {
          const id = repeat.executionIds?.[side]
          const ticket = id ? receipts.get(id) : undefined
          if (ticket?.status === 'failed' || ticket?.status === 'interrupted') report[side].repeats.error++
          else if (repeat[side]) report[side].repeats.ungraded++
        }
        const id = row.executionIds?.[side]
        const ticket = id ? receipts.get(id) : undefined
        const answer = row[side]
        if (!answer && !ticket && !planned(side)) continue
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
    let bothGraded = true
    const prior = row.historyOf ? rows.find(r =>
      (r.caseId ?? r.publicCase?.id ?? r.sample?.id) === row.historyOf) : undefined
    const control = prior && supplementalPair(prior, row, receipts, run.assessment)

    for (const side of sides) {
      // A supplementary row can have a repeat without a first-answer
      // receipt on that side. Its original is counted in development.
      const count = report[side]
      for (const [i, rep] of (row.repetitions ?? []).entries()) {
        if (rep.observeOnly) continue
        const repId = rep.executionIds?.[side]
        const repTicket = repId ? receipts.get(repId) : undefined
        const repVerdict = side === 'original' ? rep.originalVerdict : rep.candidateVerdict
        if (!rep[side] && !repVerdict && !repTicket && !rep.error) continue
        count.repeats[classifyAttempt(rep, side, repTicket, withheld(side, rep, i + 1), read).bucket]++
      }
      if (row.historyOf && !planned(side)) {
        if (prior && control && side === 'candidate') {
          const comparison = rows.indexOf(prior) + 1
          bothGraded &&= !prior.candidateVerdict?.disputed && !disputeAffects(disputes, prior, { comparison, side })
        } else bothGraded = false
        continue
      }
      const id = row.executionIds?.[side]
      const ticket = id ? receipts.get(id) : undefined
      const { answer, verdict, status, validGrade, bucket } = classifyAttempt(row, side, ticket, withheld(side), read)
      if (!validGrade) bothGraded = false
      const reuseRef = row.reusedExecutions?.[side]
      if (!answer && !verdict && !ticket && !reuseRef && !planned(side)) continue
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

      // Identical fresh answers may reuse a verdict without reusing the execution.
      const isReused = reusedExecution(row, side, ticket)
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
        if (!isReused) recordExecutionFacts(count.executionFacts, answer, validGrade, status)
      }

      if (isDaily) {
        count.daily.total++
        if (!answer) count.daily.unmeasured++
        else if (validGrade && status === 'pass') count.daily.passed++
        else if (validGrade && status === 'fail') count.daily.failed++
        else count.daily.uncertain++
      }
    }

    if (separateAttempts) continue
    const bothPresent = Boolean(row.original && row.candidate)
    const pairedPlanned = row.historyOf ? !!row.original && !!prior?.candidate : bothPresent || (hasCandidate && !single)
    if (pairedPlanned) {
      report.comparablePairs.total++
      const measured = !!control || freshPair(row, receipts, run.assessment)
      const ordinary = criterionTiming(row) === 'prior'
      const comparable = bothGraded && ordinary && (!pairs || pairs.includes(comparison)) && measured
      const outcome = comparable ? pairOutcome(control ?? row) : 'unresolved'
      const checks = measured ? pairedChecks(control ?? row, true) : []
      for (const ch of checks) {
        if (!ordinary || sides.some(side => withheld(side, row, undefined, ch.id)))
          ch.change = 'unknown'
        report.criterionChanges[ch.change]++
      }
      if (outcome === 'unresolved' || outcome === 'conflict') {
        report.comparablePairs.inconclusive++
      } else {
        report.comparablePairs.comparable++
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

export function actorUsage(history: Run['executionHistory']): Run['actorUsage'] {
  const seen = new Set<string>()
  const result = { attempts: 0, reportedAttempts: 0, input: 0, output: 0, requests: 0, reportedRequests: 0 }
  for (const ticket of history ?? []) {
    if (ticket.status === 'running' || ticket.status === 'reused' || ticket.reusedFrom) continue
    if (!ticket.operationId && !ticket.trace && !ticket.receipt) continue
    if (seen.has(ticket.id)) continue
    seen.add(ticket.id)
    result.attempts++
    const usage = ticket.trace?.usage
    result.requests += usage?.requests ?? ticket.trace?.requests ?? 0
    if (!usage) continue
    result.reportedAttempts++
    result.input += usage.input
    result.output += usage.output
    result.reportedRequests += usage.reportedRequests
  }
  if (!Object.values(result).every(Number.isSafeInteger)) return
  if (result.reportedAttempts) return result
  if (result.requests) {
    const { input, output, ...counts } = result
    return counts
  }
}
