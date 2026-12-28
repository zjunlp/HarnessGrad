import type { Comparison, Run } from '../contract.ts'
import type { AnswerReading, EvidenceCaseItem, EvidenceReport } from './evidence-report-contract.ts'
import { criterionTiming, freshPair, isUngradedTrial, reusedExecution, supplementalPair } from './assessment-score.ts'
import { evidenceScope } from './acceptance-evidence.ts'
import { conditionStatus, counts, observe, firstResult, omittedSide, taskScope } from './acceptance/assessment/fulfillment.ts'
import { comparablePairs } from './acceptance/assessment/comparison.ts'
import { taskInput } from './execution.ts'
import { publicAttempts } from './trial-outcomes.ts'
import { developmentCoverage } from './case-obligations.ts'
import { comparisonCaseId } from './opinions.ts'
import { exposedInputs } from './field/input-history.ts'
import { currentDisputes, disputeAffects, statusWithDisputes } from './field/disputes.ts'
import type { Records } from './records.ts'
import { repeatEvidence, type RepeatReading } from './repeat-evidence.ts'
import { usesDailyRequest, validationScenarios } from './usage-scenarios.ts'

const controls = (): EvidenceReport['controls'] => ({
  verified: 0, joint: 0, indistinguishable: 0, unverified: 0, not_applicable: 0,
})

// Only link facts released by the current review. No task bodies, scorer
// programs, private notes or counterexample contents belong in this index.
export function evidenceReport(
  run: Run, records?: Pick<Records, 'get'>,
  visibility?: { permitted(row: Comparison): boolean; sealed: Set<string>; commissionRun: Run; rootRevoked: boolean },
): EvidenceReport | undefined {
  if (!run.assessment || !['ready', 'unchanged'].includes(run.stage) ||
      (run.acceptance && run.acceptance.status !== 'completed')) return
  const rows = run.comparisons ?? []
  const all = taskScope(rows, run)
  const paired = comparablePairs(all)
  const side: 'candidate' | 'original' =
    run.versionKind === 'baseline'
      ? 'original'
      : run.versionKind === 'bare' ||
          run.versionKind === 'bundle' ||
          Boolean(run.assessment.observations?.baseline) ||
          Boolean(run.acceptance?.candidate) ||
          Boolean(run.selectedAttempt) ||
          (!run.assessment.observations && rows.some(row => row.candidate))
        ? 'candidate'
        : 'original'
  const repeats = counts()
  const items: EvidenceCaseItem[] = []
  const report: EvidenceReport = {
    pairedCases: [], controls: controls(), claims: [],
    development: counts(), validation: counts(), regression: counts(), specified: counts(),
    repeats,
    items,
    gaps: run.assessment.gapDetails ?? { selected: [], baseline: [], comparison: [] },
    scenarios: visibility?.rootRevoked ? [] : validationScenarios(run).map(scenario => ({ scenario, tested: [], scored: [] })),
  }
  const commissioned = developmentCoverage(visibility?.commissionRun ?? run, undefined, records)
  if (commissioned.length) report.commissioned = commissioned
  const numbers = new Map(rows.map((row, index) => [row, index + 1]))
  const tickets = new Map(run.executionHistory?.map(ticket => [ticket.id, ticket]))
  const attempts = publicAttempts(run, records).filter(a => !visibility?.sealed.has(a.executionId))
  if (attempts.length) report.publicAttempts = attempts
  const field = all.reviewCoverage
  const disputes = currentDisputes(run)
  const read = statusWithDisputes(disputes, rows)
  const exposed = exposedInputs(run)
  // Use the same receipt and conflict checks as the two sides' assessments.
  const attemptsBySide = (tested: 'original' | 'candidate') => {
    const index = new Map<Comparison, Map<number, RepeatReading['status']>>()
    for (const kind of new Set(rows.filter(row => row.repetitions?.length).map(row => row.kind))) {
      for (const [row, entries] of repeatEvidence(rows, tested, kind, all.space?.conditions, undefined, read))
        index.set(row, new Map(entries.map(entry => [entry.repeat, entry.status])))
    }
    return index
  }
  const repeated = { original: attemptsBySide('original'), candidate: attemptsBySide('candidate') }
  function readingsFor(row: Comparison, comparison: number, repeat?: number): AnswerReading[] {
    if (visibility && !visibility.permitted(row)) return []
    const readings: AnswerReading[] = []
    for (const tested of ['original', 'candidate'] as const) {
      const executionId = row.executionIds?.[tested]
      const verdict = tested === 'original' ? row.originalVerdict : row.candidateVerdict
      if (!executionId && !row[tested] && !verdict) continue
      if (executionId && visibility?.sealed.has(executionId)) continue
      const source = row.reusedExecutions?.[tested]
      const ticket = !source && executionId ? tickets.get(executionId) : undefined
      const disputed = disputeAffects(disputes, row, { comparison, side: tested, repeat })
      const ungraded = isUngradedTrial(row)
      const status = !row[tested] ? 'missing' : row.error || disputed ? 'uncertain'
        : ungraded ? 'observed' : repeat ? repeated[tested].get(rows[comparison - 1])?.get(repeat) ?? 'uncertain'
          : firstResult(all, row, tested) ?? 'uncertain'
      readings.push({
        side: tested, repeat, executionId,
        ...(executionId && { sourceRunId: source?.sourceRunId ?? run.id }),
        ...(source ? { executionStatus: 'reused' as const } : ticket && { executionStatus: ticket.status }),
        criteriaVersion: row.grading?.version, evaluationVersion: verdict?.version, status,
        ...(!ungraded && verdict && { recorded: verdict.status }),
        ...(disputed && { disputed: true }),
        ...(reusedExecution(row, tested, ticket) && { reused: true }),
        ...(criterionTiming(row) !== 'prior' && { postHoc: 'observation' as const }),
      })
    }
    return readings
  }

  for (const row of rows) {
    if (visibility && !visibility.permitted(row)) continue
    const n = numbers.get(row)!
    const caseId = comparisonCaseId(row)
    const readings = readingsFor(row, n)
    const first = readings.find(r => r.side === side)
    const omitted = omittedSide(all, row, side) || (!!row.historyOf && !first)
    const observed = first?.status === 'observed'
    const timing = criterionTiming(row)
    const recorded = first?.recorded
    const disputed = first?.disputed
    const status = first?.status === 'missing' || first?.status === 'observed' ? undefined : first?.status
    const bucketKind: EvidenceCaseItem['bucket'] = row.kind === 'development' ? 'development' :
      row.kind === 'regression' || row.source === 'history' || row.review?.status === 'overlap' ||
        (row.kind === 'validation' && exposed(row, taskInput(row.check))) ? 'regression' :
      row.kind === 'validation' ? 'validation' : 'specified'
    if (!omitted && !isUngradedTrial(row)) observe(report[bucketKind], row, side, status)

    const peer = side === 'candidate' ? 'original' : 'candidate'
    const prior = row.historyOf && rows.find(r => comparisonCaseId(r) === row.historyOf)
    const control = prior && supplementalPair(prior, row, tickets, run.assessment) &&
      !disputeAffects(disputes, prior, { comparison: numbers.get(prior)!, side: 'candidate' })
    const isPaired = (control || freshPair(row, tickets, run.assessment)) && timing === 'prior' &&
      !disputed && !disputeAffects(disputes, row, { comparison: n, side: peer }) &&
      Boolean(field?.pairedCases ? field.pairedCases.includes(n) : paired.has(row))
    if (isPaired) report.pairedCases.push(n)

    let itemRepeats: ReturnType<typeof counts> | undefined
    if (row.repetitions?.length) {
      itemRepeats = counts()
      for (const [index, rep] of row.repetitions.entries()) {
        if (visibility && !visibility.permitted(rep)) continue
        readings.push(...readingsFor(rep, n, index + 1))
        const repStatus = repeated[side].get(row)?.get(index + 1)
        if (!repStatus || repStatus === 'observed' || isUngradedTrial(row) || isUngradedTrial(rep)) continue
        observe(repeats, rep, side, repStatus)
        observe(itemRepeats, rep, side, repStatus)
      }
    }

    items.push({
      comparison: n,
      ...(caseId && { caseId }),
      bucket: bucketKind,
      scope: all.scopes.get(row),
      paired: isPaired,
      readings,
      ...(row.sourceRunId && { taskRunId: row.sourceRunId }),
      ...(row.historyOf && { historyOf: row.historyOf }),
      ...(observed && { observed }),
      ...(status && { status }),
      ...(disputed && { disputed: true, recorded }),
      ...(timing !== 'prior' && { postHoc: timing }),
      ...(first?.reused && { reused: true }),
      ...(itemRepeats && { repeats: itemRepeats }),
    })

    if (!row[side] || row.error) continue
    for (const item of report.scenarios) {
      if (row.check.scenarioVersion !== item.scenario.version || !usesDailyRequest(row.check, item.scenario.request)) continue
      item.tested.push(n)
      if (status === 'pass' || status === 'fail') item.scored.push(n)
    }
  }

  const pairedCaseIds = report.pairedCases
    .map(n => comparisonCaseId(rows[n - 1]))
    .filter((id): id is string => Boolean(id))
  if (pairedCaseIds.length) report.pairedCaseIds = pairedCaseIds

  const space = all.space
  if (!space) return report
  const evidence = evidenceScope({ comparisons: rows }, space)
  const proofs = new Map(space.proofs.map(p => [p.id, p]))
  for (const c of space.conditions) {
    const checks = controls()
    for (const contrast of c.contrasts ?? []) {
      if (!rows[contrast.comparison - 1]) continue
      checks[contrast.status]++
      report.controls[contrast.status]++
    }
    const cases = new Set<number>()
    const linked: string[] = []
    for (const id of c.proofIds ?? []) {
      const proof = proofs.get(id)
      if (!proof || !proof.conditionIds.includes(c.id)) continue
      const n = proof.comparison
      if (n !== undefined) {
        if (!rows[n - 1] || (visibility && !visibility.permitted(rows[n - 1]))) continue
        cases.add(n)
      }
      linked.push(id)
    }
    const caseList = [...cases]
    const caseIds = caseList.map(n => comparisonCaseId(rows[n - 1])).filter((id): id is string => Boolean(id))
    report.claims.push({
      conditionId: c.id, status: conditionStatus(all, c, evidence), subject: c.kind ?? 'behavior', proofIds: linked,
      controls: checks, cases: caseList, ...(caseIds.length && { caseIds }),
    })
  }
  return report
}
