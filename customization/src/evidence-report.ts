import type { Run } from '../contract.ts'
import type { EvidenceCaseItem, EvidenceReport } from './evidence-report-contract.ts'
import { evidenceScope } from './acceptance-evidence.ts'
import { counts, observe, firstResult, taskScope } from './acceptance/assessment/fulfillment.ts'
import { comparablePairs } from './acceptance/assessment/comparison.ts'
import { independentMeasurements, independentRequirements, invalidFor } from './evidence-overlap.ts'
import { taskInput } from './execution.ts'
import { comparisonCaseId } from './opinions.ts'
import { caseKey } from './records.ts'
import { triggerMeasured, usesDailyRequest, validationScenarios } from './usage-scenarios.ts'

const controls = (): EvidenceReport['controls'] => ({
  verified: 0, joint: 0, indistinguishable: 0, unverified: 0, not_applicable: 0,
})

// Only link facts released by the current review. No task bodies, scorer
// programs, private notes or counterexample contents belong in this index.
export function evidenceReport(run: Run): EvidenceReport | undefined {
  if (!run.assessment || !['ready', 'unchanged'].includes(run.stage) ||
      (run.acceptance && run.acceptance.status !== 'completed')) return
  const rows = run.comparisons ?? []
  const scope = taskScope(rows, run.policy ?? 'independent', run)
  if (scope.ablation) return
  const paired = comparablePairs(scope)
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
    development: counts(), independent: counts(), regression: counts(), specified: counts(),
    repeats,
    items,
    gaps: run.assessment.gapDetails ?? { selected: [], baseline: [], comparison: [] },
    scenarios: validationScenarios(run).map(scenario => ({ scenario, tested: [], independent: [] })),
  }
  const numbers = new Map(rows.map((row, index) => [row, index + 1]))
  const tickets = new Map(run.executionHistory?.map(ticket => [ticket.id, ticket]))
  const fresh = new Set<number>()
  const field = run.acceptance?.field?.report?.coverage
  const reusedFiles = new Set(field?.reusedFiles?.map(r => r.comparison) ?? [])
  const fieldDisputes = new Set(run.acceptance?.field?.report?.disputes?.map(d => d.link.comparison) ?? [])
  const publicInputRows = [...rows, ...(run.unmeasuredProbes ?? []), ...(run.publicObservations ?? [])].filter(
    r => r.kind !== 'validation' || r.source === 'history' || r.review?.status === 'overlap',
  )
  const publicTaskInputs = new Set(publicInputRows.map(r => taskInput(r.check)))
  const publicCaseKeys = new Set(publicInputRows.map(r => caseKey(r.check.prompt, r.check.fileTask)))
  const seenValidationTaskInputs = new Set<string>()
  const seenValidationCaseKeys = new Set<string>()

  for (const row of scope.cases) {
    if (row.observeOnly && !row.originalVerdict && !row.candidateVerdict) continue
    const n = numbers.get(row)!
    const caseId = comparisonCaseId(row)
    const status = firstResult(scope, row, side)
    const measured = status === 'pass' || status === 'fail'
    const rowTaskInput = taskInput(row.check)
    const rowCaseKey = caseKey(row.check.prompt, row.check.fileTask)
    const overlapsPublic =
      row.kind === 'validation' && (publicTaskInputs.has(rowTaskInput) || publicCaseKeys.has(rowCaseKey))
    const duplicateValidation =
      row.kind === 'validation' &&
      (seenValidationTaskInputs.has(rowTaskInput) || seenValidationCaseKeys.has(rowCaseKey))
    if (row.kind === 'validation') {
      seenValidationTaskInputs.add(rowTaskInput)
      seenValidationCaseKeys.add(rowCaseKey)
    }
    const coverage = scope.fresh.has(row) && !overlapsPublic && !duplicateValidation
      ? (measured ? independentMeasurements : independentRequirements)(row, scope.space?.conditions, side)
      : []
    // Derive independence strictly aligned with `scope.fresh` and `field/observations.ts`:
    // never mark a validation row overlapping public inputs or prior validation inputs as independent.
    const eligibleIndependent =
      !overlapsPublic &&
      !duplicateValidation &&
      !invalidFor(row) &&
      !reusedFiles.has(n) &&
      !fieldDisputes.has(n)
    const executionIndependent =
      eligibleIndependent &&
      (scope.fresh.has(row)
        ? coverage?.length !== 0
        : Boolean(
            field &&
              !field.independent &&
              row.kind === 'validation' &&
              row.source !== 'history' &&
              !row.observeOnly &&
              (!row.review || row.review.status === 'accept') &&
              !(row.review?.independentCoverage && row.review.independentCoverage.length === 0) &&
              measured,
          ))
    const independent = Boolean(
      eligibleIndependent && (field?.independent?.[side]?.includes(n) || executionIndependent),
    )
    const bucketKind: EvidenceCaseItem['bucket'] =
      row.kind === 'development'
        ? 'development'
        : independent
          ? 'independent'
          : row.kind === 'regression' || row.source === 'history' || row.review?.status === 'overlap' || overlapsPublic
            ? 'regression'
            : 'specified'
    observe(report[bucketKind], row, side, status)

    const isPaired = run.assessment.comparison !== 'repeat' &&
      Boolean(field?.pairedCases ? field.pairedCases.includes(n) : paired.has(row))
    if (isPaired) report.pairedCases.push(n)

    let itemRepeats: ReturnType<typeof counts> | undefined
    if (row.repetitions?.length) {
      itemRepeats = counts()
      for (const rep of row.repetitions) {
        if (rep.observeOnly && !rep.originalVerdict && !rep.candidateVerdict) continue
        const repStatus = firstResult(scope, rep, side)
        observe(repeats, rep, side, repStatus)
        observe(itemRepeats, rep, side, repStatus)
      }
    }

    const ticket = row.executionIds?.[side] ? tickets.get(row.executionIds[side]!) : undefined
    const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
    const reused = Boolean(
      row.reusedExecutions?.[side] || ticket?.status === 'reused' || ticket?.reusedFrom || verdict?.reusedFrom,
    )
    items.push({
      comparison: n,
      ...(caseId && { caseId }),
      bucket: bucketKind,
      paired: isPaired,
      independent,
      ...(status && { status }),
      ...(reused && { reused: true }),
      ...(itemRepeats && { repeats: itemRepeats }),
    })

    if (!measured) continue
    if (independent) fresh.add(n)
    for (const item of report.scenarios) {
      if (row.check.scenarioVersion !== item.scenario.version || !usesDailyRequest(row.check, item.scenario.request)) continue
      item.tested.push(n)
      const required = !field && run.dailyRequest === item.scenario.request
      if (independent && triggerMeasured(item.scenario.request, scope.space?.conditions, coverage, required))
        item.independent.push(n)
    }
  }

  const pairedCaseIds = report.pairedCases
    .map(n => comparisonCaseId(rows[n - 1]))
    .filter((id): id is string => Boolean(id))
  if (pairedCaseIds.length) report.pairedCaseIds = pairedCaseIds

  const space = scope.space
  if (!space) return report
  const evidence = evidenceScope(run, space)
  const proofs = new Map(space.proofs.map(p => [p.id, p]))
  for (const c of space.conditions) {
    const checks = controls()
    for (const contrast of c.contrasts ?? []) {
      if (!rows[contrast.comparison - 1]) continue
      checks[contrast.status]++
      report.controls[contrast.status]++
    }
    const cases = new Set<number>(), independent = new Set<number>()
    const linked: string[] = []
    for (const id of c.proofIds ?? []) {
      const proof = proofs.get(id)
      if (!proof || !proof.conditionIds.includes(c.id)) continue
      const n = proof.comparison
      if (n !== undefined) {
        if (!rows[n - 1]) continue
        cases.add(n)
        if (fresh.has(n) && (c.kind === 'behavior' ? evidence.independentFor(c, proof) :
          c.kind === 'execution' && evidence.supports(c, proof))) independent.add(n)
      }
      linked.push(id)
    }
    const caseList = [...cases]
    const independentList = [...independent]
    const caseIds = caseList.map(n => comparisonCaseId(rows[n - 1])).filter((id): id is string => Boolean(id))
    const independentCaseIds = independentList
      .map(n => comparisonCaseId(rows[n - 1]))
      .filter((id): id is string => Boolean(id))
    report.claims.push({
      conditionId: c.id, status: evidence.currentStatus(c), subject: c.kind ?? 'behavior', proofIds: linked,
      controls: checks, cases: caseList, ...(caseIds.length && { caseIds }),
      independent: independentList, ...(independentCaseIds.length && { independentCaseIds }),
    })
  }
  return report
}
