import { authorizedReview } from './knowledge.ts'
import { publicLimits } from './probe-feedback.ts'
import { evidenceReport } from './evidence-report.ts'
import { considerationReport } from './acceptance/requirements/index.ts'
import { riskState } from './acceptance-risks.ts'
import { actorUsage } from './experiment-summary.ts'
import { planProgress } from './case-plan.ts'
import { independentRequirements } from './evidence-overlap.ts'
import type { AcceptanceCase, Comparison, Run, Verdict } from '../contract.ts'
import type { GradingRecord } from './evaluation/types.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import type { Runtime } from './config.ts'
import type { FieldState } from './field/types.ts'
import { dailyLimitations, safeText } from './field/publication.ts'
import { describeChoices, selectionFor } from './field/choice-contract.ts'
import type { Selection } from './decision-contract.ts'
import { candidateResults, reviewedPairsLimit } from './delivery-field.ts'
import { privateContent } from './planner-data.ts'
import { consoleAnswer, consoleExecutions } from './console-executions.ts'
import { exchangeText, peerExchange, shareableReply } from './cooperation-text.ts'
import type { Records } from './records.ts'
import { isRootDevelopmentRevoked, isSharedMaterialRevoked, isSnapshotArchived, resolveRunAuthority } from './controls.ts'
import {
  computeOperationPermissions,
  isTextCredentialSafe,
  projectRunOpinions,
  type OpinionProjection,
  type OpinionReader,
} from './opinions.ts'
import type { UserVerificationReport } from './material-groups.ts'
import { applyUserVerificationConstraint } from './user-verification.ts'

// The service keeps drafts, research files and raw tool receipts for recovery.
// Report links can only point to material already available on the run.
// Never forward a tool response, private file or reviewer workspace ID.
function researchLinks(kind: string, detail: string | undefined, visible: Set<string>) {
  if (!detail || (kind !== 'inspect_research' && kind !== 'inspect_citation')) return {}
  try {
    const data = JSON.parse(detail)
    const refs: unknown[] =
      kind === 'inspect_citation'
        ? [data.evidence?.id]
        : data.records.map((r: { evidenceId?: unknown }) => r.evidenceId)
    const ids = refs.filter((id): id is string => typeof id === 'string' && visible.has(id))
    return ids.length ? { sourceEvidenceIds: [...new Set(ids)] } : {}
  } catch {
    return {}
  }
}

const publicKinds = new Set([
  'comparison',
  'inspect_component',
  'inspect_citation',
  'inspect_records',
  'recompute_records',
  'inspect_research',
  'check_evidence',
  'review',
])

function released(run: Run, space?: AcceptanceSpace) {
  return (run.stage === 'ready' || run.stage === 'unchanged') &&
    (!run.acceptance || run.acceptance.status === 'completed') && (!space || space.status === 'completed')
}

function placeholder(row: Comparison): Comparison {
  return {
    kind: row.kind,
    source: row.source,
    check: { label: '', prompt: '', expected: '', purpose: '', match: row.check.match },
  }
}

// During preparation, a zero candidate means selection is still open. Only
// after that choice can a paired plan be reduced to the baseline alone.
function projectedPlan(
  plan: NonNullable<Run['trialPlan']>, rows: Comparison[], candidate: number,
  selecting: boolean, space?: AcceptanceSpace,
) {
  const projectedCandidate = selecting && !candidate
  return {
    ...planProgress(plan, rows, projectedCandidate ? 1 : candidate, space),
    ...(projectedCandidate && { projectedCandidate: true }),
  }
}

function progress(space: AcceptanceSpace, rows: Comparison[]) {
  const cases = rows.filter((row) => row.kind === 'validation')
  const executed = cases.filter((row) => (space.candidate ? row.candidate : row.original))
  const last = space.proofs.at(-1)?.kind
  return {
    reviewed: space.conditions.filter((item) => item.reason).length,
    conditions: space.conditions.length,
    // A draft becomes a comparison when review succeeds. Count that task once.
    cases: cases.length + space.cases.filter((item) => !item.comparison || !rows[item.comparison - 1]).length,
    reviewedCases: cases.filter((row) => row.review?.status === 'accept').length,
    rejectedDrafts: space.cases.reduce((n, item) => n + (item.draft?.rejected?.length ?? 0), 0),
    executedCases: executed.length,
    answers: {
      original: cases.filter((row) => row.original).length,
      candidate: cases.filter((row) => row.candidate).length,
    },
    gradedCases: executed.filter((row) => {
      const verdict = space.candidate ? row.candidateVerdict : row.originalVerdict
      return !row.error && (verdict?.status === 'pass' || verdict?.status === 'fail')
    }).length,
    proofs: space.proofs.length,
    lastKind: last && publicKinds.has(last) ? last : undefined,
  }
}

function fieldSnapshot(
  run: Run,
  space: AcceptanceSpace,
  runtime: Runtime,
  records: Records | undefined,
  reader: OpinionReader,
  userVerification: UserVerificationReport | undefined,
  topProjection?: OpinionProjection,
) {
  const { report } = space.field!
  const result: Pick<FieldState, 'report' | 'withheld'> = {}
  const safe = (value: string): boolean => safeText(value, space, runtime)
  const label = (value: string) => {
    if (safe(value)) return value
    result.withheld = true
    return ''
  }
  const projection =
    space === run.acceptance && topProjection
      ? topProjection
      : projectRunOpinions(run, records, runtime, {
          reader,
          space,
          ...(space === run.acceptance && userVerification ? { userVerification } : {}),
        })
  const projectedById = new Map(
    projection.opinions.filter((op) => op.source === 'field_finding').map((op) => [op.id, op]),
  )
  const projectedChoices = projection.choices
  if (report) {
    const projectedFindings = report.findings.map((finding, index) => {
      const id = finding.id?.trim() || `F-${index + 1}`
      const projected = projectedById.get(id)
      const {
        authorNote,
        condition,
        validity: _storedValidity,
        validityReason: _storedValidityReason,
        supersededBy: _storedSupersededBy,
        invalidatedFacts: _storedInvalidatedFacts,
        ...rest
      } = finding
      const safeCondition = condition && safe(condition) ? condition : undefined
      if (projected?.validity === 'withheld_access' || !safe(finding.text)) {
        result.withheld = true
        return {
          ...rest,
          id,
          author: finding.author ?? projected?.author ?? ('reviewer' as const),
          text: '',
          validity: 'withheld_access' as const,
          validityReason:
            projected?.validityReason ?? '该条意见包含受保护凭据或受限路径，按访问边界未展示原文。',
          ...(projected?.invalidatedFacts?.length && { invalidatedFacts: projected.invalidatedFacts }),
        }
      }
      const safeAuthorNote = authorNote !== undefined ? (safe(authorNote) ? authorNote : (result.withheld = true, undefined)) : undefined
      return {
        ...rest,
        id,
        author: finding.author ?? projected?.author ?? ('reviewer' as const),
        ...(safeCondition && { condition: safeCondition }),
        ...(safeAuthorNote && { authorNote: safeAuthorNote }),
        validity: projected?.validity ?? ('valid' as const),
        ...(projected?.validityReason && { validityReason: projected.validityReason }),
        ...(projected?.supersededBy && { supersededBy: projected.supersededBy }),
        ...(projected?.invalidatedFacts?.length && { invalidatedFacts: projected.invalidatedFacts }),
      }
    })
    const rawDisputes = space.field?.disputes ?? []
    const projectedDisputes = report.disputes?.map((item) => {
      const fallback = rawDisputes.find(
        (raw) =>
          raw.link.comparison === item.link.comparison &&
          raw.link.side === item.link.side &&
          raw.link.repeat === item.link.repeat &&
          (!item.criterion || raw.criterion === item.criterion) &&
          (!item.receipt || raw.receipt === item.receipt),
      )
      const rawCite = item.cite ?? fallback?.cite
      const rawCriterion = item.criterion ?? fallback?.criterion
      const rawReason = item.reason ?? fallback?.reason
      const safeCite =
        rawCite !== undefined ? (safe(rawCite) ? rawCite : ((result.withheld = true), undefined)) : undefined
      const safeCriterion =
        rawCriterion !== undefined
          ? safe(rawCriterion)
            ? rawCriterion
            : ((result.withheld = true), undefined)
          : undefined
      const safeReason =
        rawReason !== undefined ? (safe(rawReason) ? rawReason : ((result.withheld = true), undefined)) : undefined
      return {
        link: item.link,
        ...(item.receipt && { receipt: item.receipt }),
        ...(item.ungraded && { ungraded: item.ungraded }),
        ...(safeCite && { cite: safeCite }),
        ...(safeCriterion && { criterion: safeCriterion }),
        ...(safeReason && { reason: safeReason }),
      }
    })
    const limitations = report.limitations.map(label).filter(Boolean)
    if (run.dailyRequest && !isRootDevelopmentRevoked(run)) {
      for (const note of dailyLimitations(
        { ...report, ...(projectedChoices && { choices: projectedChoices }) },
        space === run.acceptance ? run : undefined,
        space.candidate ? 'candidate' : 'original',
      )) {
        if (!limitations.includes(note)) limitations.push(note)
      }
    }
    const selection = projectedChoices ? selectionFor(projectedChoices) : report.selection
    const recommendation = projectedChoices
      ? describeChoices(projectedChoices, !!space.candidate)
      : label(report.recommendation)
    result.report = {
      ...report,
      ...(projectedChoices && { choices: projectedChoices }),
      selection,
      recommendation,
      findings: projectedFindings,
      limitations,
      ...(projectedDisputes && { disputes: projectedDisputes }),
      ...(report.withdrawn !== undefined && { withdrawn: label(report.withdrawn) }),
    }
    delete result.report.requirementEvidence
    delete result.report.interpretation
  }
  return result
}

function acceptanceReport(
  run: Run,
  space: Run['acceptance'],
  rows: Comparison[],
  visible: Set<string>,
  runtime: Runtime,
  records: Records | undefined,
  reader: OpinionReader,
  userVerification: UserVerificationReport | undefined,
  topProjection?: OpinionProjection,
) {
  if (!space) return
  const { candidate, startedAt, updatedAt, status, conditions, proofs, cases } = space
  const plan = space.casePlan
  const counts = plan && projectedPlan(plan, rows, candidate, false, space)
  const label = (value: string) => safeText(value, space, runtime) ? value : ''
  const header = {
    candidate, startedAt, updatedAt, status, progress: {
      ...progress(space, rows),
    },
    ...(plan && counts && {
      casePlan: released(run, space)
        ? {
            rationale: label(plan.rationale),
            ...(plan.version && { version: plan.version }),
            ...(plan.obligations && { obligations: plan.obligations }),
            ...(plan.revisions && {
              revisions: plan.revisions.map(({ version, before, reason, impact, replacementId }) => ({
                version, reason: label(reason), impact: label(impact), replacementId,
                before: {
                  ...before, capability: label(before.capability), purpose: label(before.purpose),
                  evidence: label(before.evidence), ...(before.reason && { reason: label(before.reason) }),
                  ...(before.commitmentQuote && { commitmentQuote: label(before.commitmentQuote) }),
                },
              })),
            }),
            ...(plan.stopReason && { stopReason: label(plan.stopReason) }),
            items: plan.items.map(item => ({
              ...item, capability: label(item.capability), purpose: label(item.purpose),
              ...(item.commitmentQuote && { commitmentQuote: label(item.commitmentQuote) }),
              evidence: label(item.evidence), ...(item.reason && { reason: label(item.reason) }),
            })),
            progress: counts,
          }
        : { rationale: '', items: [], progress: {
            planned: counts.planned, measured: counts.measured, remaining: counts.remaining,
            plannedCalls: counts.plannedCalls, plannedRepeats: counts.plannedRepeats,
            measuredRepeats: counts.measuredRepeats, observedInputs: counts.observedInputs,
            observedRepeats: counts.observedRepeats,
            ...(counts.projectedCandidate && { projectedCandidate: true }),
          } },
    }),
  }
  if (!released(run, space)) {
    return {
      ...header,
      ...(run.stage === 'waiting' && status === 'waiting' && { question: space.question }),
      conditions: [],
      proofs: [],
      cases: [],
    }
  }
  return {
    ...header,
    ...considerationReport(space, label),
    ...(space.field && {
      field: fieldSnapshot(run, space, runtime, records, reader, userVerification, topProjection),
    }),
    ...(space.basis && {
      basis: {
        purpose: space.basis.purpose,
        at: space.basis.at,
        conditions: space.basis.conditions.map(label).filter(Boolean),
        ...(space.basis.improvementIds && { improvementIds: [...space.basis.improvementIds] }),
        objectives: space.basis.objectives.map(label).filter(Boolean),
        tradeoffs: space.basis.tradeoffs.map(label).filter(Boolean),
      },
    }),
    ...(space.risks && {
      risks: riskState(rows, candidate ? 'candidate' : 'original', space).map(
        ({ id, conditionId, hypothesis, purpose, scope, open, status, hypothesisStatus, change, checks, coverage, planIds }) => ({
          id, conditionId, hypothesis: label(hypothesis), purpose, scope, open, status, hypothesisStatus,
          ...(coverage && { coverage }), ...(planIds && { planIds }),
          ...(change && { change }),
          checks: checks.map(({ comparison, status, source, changes, supportsHypothesis }) => ({
            comparison, status, source, criterion: '',
            ...(supportsHypothesis !== undefined && { supportsHypothesis }),
            ...(changes && { changes: changes.map(({ path, kind }) => ({ path: label(path), kind })) }),
          })),
        }),
      ),
    }),
    summary: space.summary,
    deferred: space.deferred,
    conditions,
    proofs: proofs.map(
      ({ id, at, kind, summary, status, conditionIds, comparison, detail, authorActivity, operationId }) => ({
        ...researchLinks(kind, detail, visible),
        ...(authorActivity && { authorActivity }),
        ...(operationId && { operationId }),
        id,
        at,
        kind,
        summary,
        status,
        conditionIds,
        comparison,
      }),
    ),
    cases: cases.map(({ id, purpose, conditionIds, comparison, draft }) => ({
      id,
      purpose,
      conditionIds,
      comparison,
      rejections: draft?.rejected?.map(({ stage, reason }) => ({
        stage,
        ...(safeText(reason, space, runtime) && { reason }),
      })),
    })),
  }
}

// A report presents the method and control outcomes, never its executable
// plan, test answers, sample files or proposed replacement code.
function gradingSnapshot(record: GradingRecord): GradingRecord {
  const { version, explicit, status, reason, methods, checks } = record
  return {
    version,
    explicit,
    status,
    reason,
    methods: methods.map(({ id, requirement, kind, path, trace, reads }) => ({
      id,
      requirement,
      kind,
      path,
      trace,
      ...(reads && { reads }),
    })),
    checks: checks.map(({ name, passed, expected, actual, expectedValues, actualValues, source, triggered, joint }) => ({
      name,
      passed,
      expected,
      actual,
      ...(source && { source }),
      ...(triggered && { triggered }),
      ...(joint !== undefined && { joint }),
      ...(expectedValues && { expectedValues, actualValues }),
    })),
  }
}

// A custom criterion's reference is private. Its line numbers are not
// coordinates in check.expected. Preserve citations to answers and artifacts.
function customVerdict(verdict: Verdict | undefined) {
  if (!verdict) return
  const findings = (rows: Verdict['findings']) =>
    rows?.map((item) => (item.evidence?.source === 'expected' ? { ...item, evidence: undefined } : item))
  return {
    ...verdict,
    evidence: verdict.evidence?.source === 'answer' ? verdict.evidence : undefined,
    findings: findings(verdict.findings),
    initialFindings: findings(verdict.initialFindings),
  }
}

// Keep one-based links stable without exposing a held-out prompt or verdict.
// All aliases of a comparison, including delivery and rescore reports, use
// this projection even after the full set of results has been released.
export function comparisonSnapshot(row: Comparison, full: boolean, space?: AcceptanceSpace): Comparison {
  if (!full && row.kind === 'validation') return placeholder(row)
  const {
    check: { scoring, originalRequirements: _wording, ...check },
    review,
    grading,
    revisions,
    repetitions,
    repeatRequests: _repeatRequests,
    ...fields
  } = row
  const result: Comparison = { ...fields, check }
  if (row.original) result.original = consoleAnswer(row.original, check.fileTask)
  if (row.candidate) result.candidate = consoleAnswer(row.candidate, check.fileTask)
  if (repetitions) result.repetitions = repetitions.map(repeat => comparisonSnapshot(repeat, full, space))
  if (scoring) {
    result.originalVerdict = customVerdict(row.originalVerdict)
    result.candidateVerdict = customVerdict(row.candidateVerdict)
    if (row.reassessment) {
      result.reassessment = {
        ...row.reassessment,
        original: customVerdict(row.reassessment.original),
        candidate: customVerdict(row.reassessment.candidate),
      }
    }
  }
  if (review) {
    const { status, reason, literalBasis, independentCoverage, covers, novelCoverage } = review
    const sourceEvidenceIds = review.sourceEvidenceIds?.filter((id) => !id.startsWith('ace-'))
    const scopeLimits = publicLimits(row)
    result.review = {
      ...(scopeLimits.length && { scopeLimits }),
      status,
      reason,
      literalBasis,
      independentCoverage: review.origins || space?.conditions.some(c => c.verification === 'fixed')
        ? independentRequirements(row, space?.conditions, space?.candidate ? 'candidate' : 'original') : independentCoverage,
      covers,
      novelCoverage,
      ...(sourceEvidenceIds?.length && { sourceEvidenceIds }),
    }
  }
  if (grading) result.grading = gradingSnapshot(grading)
  if (full && revisions) {
    result.revisions = revisions.map(({ scoring: prior, pendingScript: _patch, grading, ...item }) => ({
      ...item,
      ...(prior && { original: customVerdict(item.original), candidate: customVerdict(item.candidate) }),
      ...(grading && { grading: gradingSnapshot(grading) }),
    }))
  }
  return result
}

function caseSnapshot({ scoring, ...row }: AcceptanceCase): AcceptanceCase {
  return scoring ? { ...row, hasScoring: true } : row
}

export function consoleSnapshot(
  run: Run,
  runtime: Runtime,
  records?: Records,
  options?: { reader?: OpinionReader },
) {
  const reader: OpinionReader = options?.reader ?? 'user'
  const userVerification =
    reader === 'user' ? (records?.userVerificationReport(run.id) ?? run.userVerification) : undefined
  const {
    fieldReview: _reviewCapability,
    responseDigest: _response,
    actorRoute: _actorRoute,
    selectionRationale: _rationale,
    projectSelection: _selection,
    evidenceReport: _derived,
    probeDraft: _draft,
    // The replay lock also lists profiles used only by reserved tasks.
    taskEnvironments: _environmentLocks,
    manualRegrades: _history,
    researchCache: _research,
    deliveryProbes: _probes,
    userVerification: _storedUserVerification,
    scoring,
    ...view
  } = run
  if (scoring) view.hasScoring = true
  if (run.rejectedGrading) view.rejectedGrading = gradingSnapshot(run.rejectedGrading)
  if (run.validation) view.validation = caseSnapshot(run.validation)
  if (run.additionalValidations) view.additionalValidations = run.additionalValidations.map(caseSnapshot)
  if (run.developmentCases) {
    const revoked = new Set(
      (run.materialGroups ?? []).filter((g) => g.revokedAt !== undefined).map((g) => g.id),
    )
    const active = run.developmentCases
      .filter((entry) => {
        if (revoked.has(entry.groupId)) return false
        if (
          entry.sharedFromUserVerification &&
          isSharedMaterialRevoked(
            run,
            {
              groupId: entry.groupId,
              sourceRunId: entry.sharedFromUserVerification.sourceRunId,
              sourceGroupId: entry.sharedFromUserVerification.sourceGroupId,
            },
            records,
          )
        ) {
          return false
        }
        return true
      })
      .map((entry) => ({ ...entry, case: caseSnapshot(entry.case) }))
    if (active.length) view.developmentCases = active
    else delete view.developmentCases
  }
  if (run.sharedUserMaterials) {
    const active = run.sharedUserMaterials
      .filter((entry) => !isSharedMaterialRevoked(run, entry, records))
      .map((entry) => ({ ...entry, case: caseSnapshot(entry.case) }))
    if (active.length) view.sharedUserMaterials = active
    else delete view.sharedUserMaterials
  }
  const visible = new Set(
    run.evidence?.filter((e) => e.kind === 'passage' || e.kind === 'document').map((e) => e.id),
  )
  const projection = projectRunOpinions(run, records, runtime, { reader, userVerification })
  const devProjection = projection.userVerificationConstraint
    ? projectRunOpinions(run, records, runtime, { reader: 'delivery' })
    : undefined
  const operationPermissions = computeOperationPermissions(run, records)
  const report = (space: Run['acceptance'], cases: Comparison[] = []) =>
    acceptanceReport(run, space, cases, visible, runtime, records, reader, userVerification, projection)
  const full = released(run, run.acceptance)
  const measured = actorUsage(run.executionHistory)
  if (measured) view.actorUsage = measured
  Object.assign(view, consoleExecutions(run, full, new Set()))
  // On an interrupted delivery the stored summary is a retry checkpoint.
  // Keep it private when the report can no longer be read.
  const maySeeAssessment = full || ((run.stage === 'failed' || run.stage === 'paused') &&
    authorizedReview(run, records, run.acceptance?.field?.reportGrants ?? []))
  if (!maySeeAssessment) delete view.assessment
  const project = (row: Comparison) => comparisonSnapshot(row, full, run.acceptance)
  view.publicObservations = run.publicObservations?.flatMap(row => {
    if (row.kind !== 'development' || !row.observeOnly) return []
    const side = row.candidateNo ? 'candidate' : 'original'
    const visible = project(row)
    const id = row.executionIds?.[side]
    const verified = view.executionHistory?.some(t => t.id === id && t.trialSubmission === 'verified')
    return [{
      kind: row.kind, source: row.source, observeOnly: true as const, check: visible.check,
      candidateNo: row.candidateNo, revision: row.revision,
      ...(id && { executionIds: { [side]: id } }),
      ...(verified && { [side]: visible[side] }),
    }]
  })
  view.unmeasuredProbes = run.unmeasuredProbes?.map(project)
  if (run.trialPlan) view.trialPlan = {
    ...run.trialPlan,
    progress: projectedPlan(run.trialPlan, run.comparisons ?? [], run.selectedAttempt ?? 0,
      run.phase === 'agent' && !released(run)),
  }
  view.comparisons = run.comparisons?.map(project)
  const hasValidation = (rows?: Comparison[]) => rows?.some((row) => row.kind === 'validation')
  const withheld =
    !full &&
    (hasValidation(run.comparisons) ||
      run.rounds?.some((round) => hasValidation(round.comparisons)))
  view.attempts = run.attempts?.map(({ reasonGrants: _, authorDigest: _source, ...attempt }) => {
    const comparisons = attempt.comparisons?.map(project)
    if (full || (!withheld && !hasValidation(attempt.comparisons))) {
      const verdict = attempt.comparisons?.[0]?.check.scoring
        ? customVerdict(attempt.verdict)
        : attempt.verdict
      const task = comparisons?.[0]?.check.fileTask ?? run.fileTask
      return { ...attempt, comparisons, verdict, ...(attempt.answer && { answer: consoleAnswer(attempt.answer, task) }) }
    }
    return {
      ...attempt,
      comparisons,
      answer: comparisons?.[0]?.candidate,
      verdict: comparisons?.[0]?.candidateVerdict,
    }
  })
  if (run.delivery) {
    const { trial, trials, history, ...checks } = run.delivery
    view.delivery = {
      ...checks,
      trial: trial && (full || trial.kind !== 'validation') ? project(trial) : undefined,
      trials: trials?.filter((row) => full || row.kind !== 'validation').map(project),
      history: history?.map(({ trials, ...attempt }) => ({
        ...attempt,
        trials: trials?.filter((row) => full || row.kind !== 'validation').map(project),
      })),
    }
    if (!maySeeAssessment) delete view.delivery.assessment
  }
  if (withheld) {
    view.original = view.comparisons?.[0]?.original
    view.candidate = view.comparisons?.[0]?.candidate
  } else {
    const task = view.comparisons?.[0]?.check.fileTask ?? run.fileTask
    if (run.original) view.original = consoleAnswer(run.original, task)
    if (run.candidate) view.candidate = consoleAnswer(run.candidate, task)
  }
  if (!full) {
    delete view.coverage
    view.contrasts = run.contrasts?.map(({ candidate, report }) => ({
      candidate,
      report: report.control
        ? report
        : {
            ...report,
            checks: report.checks.filter(
              ({ example }) => run.comparisons?.[example - 1]?.kind !== 'validation',
            ),
          },
    }))
  }
  if (view.collaboration) {
    const collaboration = view.collaboration
    const host = { run, records }
    const exchanges = collaboration.exchanges.flatMap(item => {
      if (!peerExchange(host, runtime.planner.apiKey, item) ||
          privateContent([item.question, item.reply, item.findings], runtime.actor.apiKey)) return []
      const { id, revision, candidate, requestedAt, repliedAt, focus, files, examples, findings, trialExecutions } = item
      const question = exchangeText(host, runtime.planner.apiKey, item.question) ?? ''
      const reply = item.reply && shareableReply(host, runtime.planner.apiKey, item.reply)
      return [{
        id, revision, candidate, requestedAt, repliedAt, question,
        ...(focus && { focus }),
        ...(files?.length && { files }),
        ...(examples?.length && { examples }),
        ...(findings?.length && { findings }),
        ...(reply && { reply }),
        ...(trialExecutions?.length && { trialExecutions }),
      }]
    })
    view.collaboration = { ...collaboration, exchanges }
  }

  // Attach same-package delivery supplements and unified supplementRestriction from projection.
  if (run.stage === 'ready' && view.delivery?.archiveSha256 && records) {
    const supplements = records.deliverySupplements(run.id, view.delivery.archiveSha256)
    if (supplements.length) view.delivery.supplements = supplements
  }
  if (projection.supplementRestriction && view.delivery) {
    view.delivery.supplementRestriction = projection.supplementRestriction
  }

  const fieldReport = run.acceptance?.field?.report
  const effectiveChoices = projection.choices
  const effectiveDecision =
    view.decision === 'clarify' ? 'clarify' : (projection.decision ?? view.decision)
  const suspensionNotice = projection.suspensionNotice

  // Preserve original development opinion before applying user_only verification constraints.
  const preConstraintDevelopmentOpinion = projection.userVerificationConstraint
    ? (() => {
        const devDecision =
          run.decision === 'clarify' ? 'clarify' : (devProjection?.decision ?? run.decision)
        return {
          ...(devDecision !== undefined && { decision: devDecision }),
          ...(run.conclusion !== undefined && { conclusion: run.conclusion }),
          ...(run.assessment?.fulfillment !== undefined && { fulfillment: run.assessment.fulfillment }),
          ...(run.assessment?.recommendation !== undefined && {
            recommendation: run.assessment.recommendation,
          }),
        }
      })()
    : undefined

  // Synchronize view.delivery.assessment with unified projection (never mutating stored records).
  const hasWithheldOpinion = projection.opinions.some((op) => op.validity === 'withheld_access')
  const hasInvalidatedOpinion = projection.opinions.some(
    (op) => op.validity === 'invalidated' || op.validity === 'pending_review',
  )

  if (view.delivery?.assessment) {
    const stored = view.delivery.assessment
    if ('checked' in stored) {
      const cleanLimitations = stored.limitations.filter(
        (text) =>
          isTextCredentialSafe(text, runtime) &&
          (text !== reviewedPairsLimit || Boolean(effectiveChoices?.reviewedPairs)),
      )
      const mergedLimitations = [
        ...new Set([...cleanLimitations, ...(full ? projection.limitations : [])]),
      ]
      if (effectiveChoices && stored.fieldResults) {
        const deliveryDecision = selectionFor(effectiveChoices)
        const updatedFieldResults = { ...stored.fieldResults, choices: effectiveChoices }
        const needsConclusionRebuild =
          deliveryDecision !== stored.decision ||
          hasWithheldOpinion ||
          hasInvalidatedOpinion ||
          Boolean(projection.supplementRestriction) ||
          !isTextCredentialSafe(stored.conclusion, runtime)
        const deliveryConclusion = needsConclusionRebuild
          ? (projection.supplementRestriction ? projection.supplementRestriction.reason + ' ' : '') +
            describeChoices(effectiveChoices, !!run.acceptance?.candidate) +
            candidateResults(updatedFieldResults)
          : stored.conclusion
        view.delivery.assessment = {
          ...stored,
          decision: deliveryDecision,
          conclusion: deliveryConclusion,
          limitations: mergedLimitations,
          fieldResults: updatedFieldResults,
        }
      } else {
        const businessDecision = projection.businessDecision ?? effectiveDecision
        const decisionChanged =
          (businessDecision !== undefined && businessDecision !== run.decision) ||
          hasInvalidatedOpinion ||
          hasWithheldOpinion ||
          Boolean(projection.supplementRestriction)
        const syncedDecision =
          decisionChanged && businessDecision && businessDecision !== 'clarify'
            ? (businessDecision as Selection)
            : stored.decision
        const safeConclusion = isTextCredentialSafe(stored.conclusion, runtime) ? stored.conclusion : ''
        view.delivery.assessment = {
          ...stored,
          decision: syncedDecision,
          conclusion: safeConclusion,
          limitations: mergedLimitations,
        }
      }
    }
  }

  // Synchronize top-level decision, recommendation, assessment, limitations, conclusion and activities.
  if (view.decision !== 'clarify' && effectiveDecision !== undefined) {
    view.decision = effectiveDecision
    if (effectiveDecision === 'no_selection') {
      delete view.recommendation
    } else if (view.recommendation !== undefined) {
      view.recommendation = effectiveDecision as Selection
    }
  }

  const authority = resolveRunAuthority(run, records)
  const factualInvalidation = Boolean(
    fieldReport?.withdrawn !== undefined ||
      projection.supplementRestriction ||
      authority.revokedBlocks.length > 0 ||
      run.regradeSuspension ||
      hasWithheldOpinion ||
      (effectiveDecision === 'no_selection' &&
        (run.decision === 'adopt' || run.decision === 'alternatives')),
  )
  if (view.assessment?.recommendation === 'proposed' && factualInvalidation) {
    const unrelatedKeep =
      effectiveDecision === 'keep' &&
      !projection.supplementRestriction &&
      !authority.revokedBlocks.length &&
      !run.regradeSuspension
    if (!unrelatedKeep) {
      view.assessment = { ...view.assessment, recommendation: 'stale' }
    }
  }

  // Collect unified limitations from projection plus direct authority/archive notices
  // without letting user `block_publication` hide business opinions.
  const extraLimitations: string[] = full ? [...projection.limitations] : []
  if (run.publicationBlocked) {
    extraLimitations.push(
      run.publicationBlocked.by === 'user'
        ? `已按用户控制阻止该交付包的导出与发布（不影响已形成的业务意见、本地隔离试用、只读报告或授权重判）：${run.publicationBlocked.reason}`
        : `该版本存在生效的撤权或限制控制：${run.publicationBlocked.reason}`,
    )
  }
  for (const block of authority.revokedBlocks) {
    if (block.sourceRunId === run.id && run.publicationBlocked) {
      const group = block.groupId ? run.materialGroups?.find((g) => g.id === block.groupId) : undefined
      if (group && run.publicationBlocked.reason.includes(`材料组「${group.label}」`)) continue
    }
    const fromOther = Boolean(block.sourceRunId && block.sourceRunId !== run.id)
    extraLimitations.push(
      fromOther
        ? `来源版本 ${block.sourceRunId} 的有效限制：${block.reason}`
        : `该版本存在生效的撤权或限制控制：${block.reason}`,
    )
  }
  if (run.restoreContinuity) {
    if (isSnapshotArchived(run)) {
      extraLimitations.push(
        '该记录来自历史时点快照归档（只读）：已排除自动续跑、外发、知识召回和默认基线继承；如需复用请在委托或操作中显式选择并核实当前许可。',
      )
    }
    if (run.restoreContinuity.unverifiedIndependence) {
      extraLimitations.push('该记录来自历史快照，其中独立性未核实的证据不能自动证明未见表现。')
    }
  }
  if (extraLimitations.length) {
    view.limitations = [...new Set([...(view.limitations ?? []), ...extraLimitations])]
  }

  // Keep conclusion and matching service activity consistent when opinions were invalidated or withheld.
  const conclusionNeedsSync =
    hasWithheldOpinion ||
    (effectiveDecision !== undefined && effectiveDecision !== run.decision) ||
    Boolean(projection.supplementRestriction) ||
    Boolean(suspensionNotice) ||
    authority.revokedBlocks.length > 0
  if (conclusionNeedsSync) {
    const currentDelivery = view.delivery?.assessment
    if (
      hasWithheldOpinion ||
      (effectiveDecision !== undefined && effectiveDecision !== run.decision)
    ) {
      const rebuilt =
        currentDelivery && 'checked' in currentDelivery && fieldReport?.withdrawn === undefined
          ? currentDelivery.conclusion
          : effectiveChoices
            ? describeChoices(effectiveChoices, !!run.acceptance?.candidate)
            : view.conclusion
      if (rebuilt !== undefined) view.conclusion = rebuilt
    }
    const prefixes = [
      projection.supplementRestriction?.reason,
      effectiveDecision === 'no_selection' && projection.businessDecision !== 'no_selection'
        ? projection.unverifiedDeliveryReason
        : undefined,
      suspensionNotice,
      authority.revokedBlocks[0]
        ? authority.revokedBlocks[0].sourceRunId && authority.revokedBlocks[0].sourceRunId !== run.id
          ? `来源版本 ${authority.revokedBlocks[0].sourceRunId} 的有效限制：${authority.revokedBlocks[0].reason}`
          : `该版本存在生效的撤权或限制控制：${authority.revokedBlocks[0].reason}`
        : undefined,
    ].filter((item): item is string => Boolean(item))
    for (const prefix of prefixes) {
      if (view.conclusion && !view.conclusion.includes(prefix)) view.conclusion = `${prefix} ${view.conclusion}`
      else if (!view.conclusion) view.conclusion = prefix
    }
    if (run.conclusion && view.conclusion && view.conclusion !== run.conclusion) {
      view.activities = run.activities.map((activity) =>
        activity.role === 'service' && activity.text === run.conclusion
          ? { ...activity, text: view.conclusion! }
          : activity,
      )
    }
  }

  // Derive selectionRestriction and downloadUrl directly from computeOperationPermissions.
  if (
    (run.stage === 'ready' || run.stage === 'unchanged') &&
    !operationPermissions.selectForProject.allowed &&
    operationPermissions.selectForProject.reason
  ) {
    view.selectionRestriction = operationPermissions.selectForProject.reason
  } else {
    delete view.selectionRestriction
  }

  if (!operationPermissions.selfDownload.allowed) {
    delete view.downloadUrl
    if (
      view.delivery &&
      operationPermissions.selfDownload.reason &&
      operationPermissions.selfDownload.code !== 'no_bundle'
    ) {
      view.delivery = {
        ...view.delivery,
        distributionRestricted: { reason: operationPermissions.selfDownload.reason },
      }
    }
  }

  const visibleOpinions = full
    ? projection.opinions
    : projection.opinions.filter((op) => op.source === 'opinion_revision')

  // Attach isolated user-only verification report strictly on the authorized user snapshot,
  // and constrain effective recommendation without mutating development or delivery records.
  const assembled = {
    ...view,
    ...(records && { viewMeta: records.currentViewMeta() }),
    ...((full || visibleOpinions.length > 0) && { opinions: visibleOpinions }),
    operationPermissions,
    ...(preConstraintDevelopmentOpinion && { developmentOpinion: preConstraintDevelopmentOpinion }),
    ...(userVerification && { userVerification }),
    ...(run.acceptance?.field && { fieldReview: true as const }),
    ...(full && { evidenceReport: evidenceReport(run) }),
    acceptance: report(run.acceptance, run.comparisons),
    rounds: run.rounds?.map(({ delivery, ...round }) => ({
      ...round,
      ...(delivery && { delivery: {
        candidate: delivery.candidate, status: delivery.status, smoke: delivery.smoke,
        packageSha256: delivery.packageSha256, counterevidence: delivery.counterevidence,
      } }),
      comparisons: round.comparisons.map((row) => comparisonSnapshot(row, released(run, round.acceptance), round.acceptance)),
      ...(!released(run, round.acceptance) && {
        coverage: undefined,
      }),
      acceptance: report(round.acceptance, round.comparisons),
    })),
  }
  if (reader === 'user' && userVerification) {
    return applyUserVerificationConstraint(assembled, userVerification)
  }
  if (reader === 'user' && projection.userVerificationConstraint) {
    const reason = projection.userVerificationConstraint.reason
    const originalDecision = assembled.developmentOpinion?.decision ?? run.decision
    const unrelatedBaselineKeep = assembled.decision === 'keep' && originalDecision === 'keep'
    const constrained = { ...assembled }
    if (constrained.assessment) {
      constrained.assessment = {
        ...constrained.assessment,
        fulfillment:
          constrained.assessment.fulfillment === 'unmet' ? 'unmet' : ('unverified' as const),
        ...(constrained.assessment.recommendation === 'proposed' &&
          !unrelatedBaselineKeep && { recommendation: 'stale' as const }),
      }
    }
    constrained.conclusion =
      unrelatedBaselineKeep && constrained.conclusion ? `${reason} ${constrained.conclusion}` : reason
    return constrained
  }
  return assembled
}

// Delivery/export reader snapshot: strictly excludes user_only verification outcomes and constraints.
export function deliverySnapshot(run: Run, runtime: Runtime, records?: Records) {
  const { userVerification: _uv, ...clean } = run
  return consoleSnapshot(clean, runtime, records, { reader: 'delivery' })
}
