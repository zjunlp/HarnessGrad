import { inbox, messageAllowed } from './conversation.ts'
import { ifFilesAvailable } from './run-files.ts'
import { withDeliveryChecks } from './delivery-status.ts'
import { primaryComparison } from './public-cases.ts'
import { authorizedReview } from './knowledge.ts'
import { publicLimits } from './probe-feedback.ts'
import { acceptanceCoverage, assessmentSummary, evidenceScope } from './acceptance-evidence.ts'
import { evidenceReport } from './evidence-report.ts'
import { diagnosticObservations, releasedAssessments } from './diagnostic-observations.ts'
import { considerationReport } from './acceptance/requirements/index.ts'
import { actorUsage } from './experiment-summary.ts'
import { repeatEvidence } from './repeat-evidence.ts'
import { commissionProgress } from './case-obligations.ts'
import { independentRequirements } from './evidence-overlap.ts'
import type { AcceptanceCase, Comparison, Run, Verdict } from '../contract.ts'
import type { GradingRecord } from './evaluation/types.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import { modelKeys, type Runtime } from './config.ts'
import type { FieldState } from './field/types.ts'
import { currentDisputes, disputeAffects, disputeState, statusForReview } from './field/disputes.ts'
import { safeText } from './field/publication.ts'
import { privateContent } from './planner-data.ts'
import { consoleAnswer, consoleExecutions } from './console-executions.ts'
import { observationAssessmentsFor, publicResearch, publicTrialMaterials } from './public-research.ts'
import { researchReceipt } from './research-evidence.ts'
import { exchangeText, peerExchange, shareableReply } from './cooperation-text.ts'
import type { Records } from './records.ts'
import { developmentFilesRevoked, isMaterialGroupRevokedLive, isRootDevelopmentRevoked, isSnapshotArchived, resolveComparisonSource, resolvePackageAuthority } from './controls.ts'
import {
  computeOperationPermissions,
  isTextCredentialSafe,
  comparisonCaseId,
  projectRunOpinions,
  publicLink,
  type OpinionProjection,
  type OpinionReader,
} from './opinions.ts'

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

function released(run: Run) {
  return (run.stage === 'ready' || run.stage === 'unchanged') &&
    (!run.acceptance || run.acceptance.status === 'completed')
}

function placeholder(row: Comparison): Comparison {
  return {
    kind: row.kind,
    source: row.source,
    check: { label: '', prompt: '', expected: '', purpose: '', match: row.check.match },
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
    observedRepeats: [...repeatEvidence(rows, space.candidate ? 'candidate' : 'original', 'validation').values()].flat().length,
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
  projection: OpinionProjection,
) {
  const report = space.field?.report
  const result: Pick<FieldState, 'report' | 'withheld'> = {}
  if (!authorizedReview(run, records, space.field?.reportGrants ?? [])) return { ...result, withheld: true }
  const safe = (value: string): boolean => safeText(value, space, runtime)
  const label = (value: string) => {
    if (safe(value)) return value
    result.withheld = true
    return ''
  }
  const projectedById = new Map(
    projection.opinions.filter((op) => op.source === 'field_finding').map((op) => [op.id, op]),
  )
  if (report) {
    const projectedFindings = report.findings.map((finding, index) => {
      const id = finding.id?.trim() || `F-${index + 1}`
      const projected = projectedById.get(id)
      const {
        authorNote,
        condition,
        originalRefs: _originalRefs,
        ...rest
      } = finding
      rest.links = projected?.links ?? rest.links.map(link => publicLink(link, runtime))
      if (rest.links.some(link => link.criterion === '')) result.withheld = true
      const safeCondition = condition && safe(condition) ? condition : undefined
      if (projected?.withheld || !safe(finding.text) || (condition && !safeCondition)) {
        delete rest.action
        delete rest.assessment
        result.withheld = true
        return {
          ...rest,
          id,
          author: 'reviewer' as const,
          text: '',
          withheld: projected?.withheld ?? '该条意见包含受保护凭据或受限路径，按访问边界未展示原文。',
        }
      }
      const safeAuthorNote = authorNote !== undefined ? (safe(authorNote) ? authorNote : (result.withheld = true, undefined)) : undefined
      return {
        ...rest,
        id,
        author: 'reviewer' as const,
        ...(safeCondition && { condition: safeCondition }),
        ...(projected?.originalRefs?.length && { originalRefs: projected.originalRefs }),
        ...(safeAuthorNote && { authorNote: safeAuthorNote }),
        ...(projected?.notices && { notices: projected.notices }),
        ...(projected?.supersededBy && { supersededBy: projected.supersededBy }),
        ...(projected?.rebuttedBy && { rebuttedBy: projected.rebuttedBy }),
      }
    })
    // Use the original one-to-one ordering. Two protected IDs on the same
    // answer cannot be reconstructed by matching their redacted summaries.
    const projectedDisputes = report.disputes?.map((item, index) => {
      const source = space.field?.disputes?.[index]
      const raw = source?.link.observation === item.link.observation ? source : undefined
      const { cite, criterion, reason } = raw ?? item
      const scope = raw ? (raw.criterion === undefined ? 'answer' as const : 'criterion' as const) : item.scope
      const state = raw ? disputeState(run, raw) : item.state
      return {
        link: publicLink(item.link, runtime),
        ...(scope && { scope }),
        ...(state && { state }),
        ...(item.ungraded && { ungraded: item.ungraded }),
        ...(cite && label(cite) && { cite }),
        ...(criterion && label(criterion) && { criterion }),
        ...(reason && label(reason) && { reason }),
      }
    })
    const limitations = report.limitations.map(note => label(note) || '该条限制涉及受保护凭据或受限内容，原文未展示。')
    for (const note of projection.limitations) if (!limitations.includes(note)) limitations.push(note)
    result.report = {
      ...report,
      findings: projectedFindings,
      limitations,
      ...(projectedDisputes && { disputes: projectedDisputes }),
    }
  }
  return result
}

function acceptanceReport(
  run: Run,
  visible: Set<string>,
  runtime: Runtime,
  records: Records | undefined,
  projection: OpinionProjection,
) {
  const space = run.acceptance
  if (!space) return
  const rows = run.comparisons ?? []
  const full = released(run)
  const { candidate, startedAt, updatedAt, status, conditions, proofs, cases } = space
  const label = (value: string) => safeText(value, space, runtime) ? value : ''
  const header = {
    candidate, startedAt, updatedAt, status, progress: {
      ...progress(space, rows),
    },
  }
  if (!full) {
    return {
      ...header,
      conditions: [],
      proofs: [],
      cases: [],
    }
  }
  return {
    ...header,
    ...considerationReport(space, label),
    ...(space.field && {
      field: fieldSnapshot(run, space, runtime, records, projection),
    }),
    summary: space.summary,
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
// plan, test answers or sample files.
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
// All aliases of a comparison, including installation trials, use
// this projection even after the full set of results has been released.
export function comparisonSnapshot(row: Comparison, full: boolean, space?: AcceptanceSpace,
  permitted?: (row: Comparison) => boolean, visible?: ReadonlySet<string>): Comparison {
  if ((permitted && !permitted(row)) || (!full && row.kind === 'validation')) return placeholder(row)
  const {
    check: { scoring, originalRequirements: _wording, ...check },
    review,
    grading,
    repetitions,
    repeatRequests: _repeatRequests,
    ...fields
  } = row
  // The evaluator's local file handles and private evidence are not public receipts.
  if (visible && check.trialMaterials) {
    const materials = publicTrialMaterials(check.trialMaterials, visible, row.kind !== 'validation')
    if (materials) check.trialMaterials = materials
    else delete check.trialMaterials
  } else if (row.kind === 'validation') delete check.trialMaterials
  const result: Comparison = { ...fields, check }
  if (row.original) result.original = consoleAnswer(row.original, check.fileTask)
  if (row.candidate) result.candidate = consoleAnswer(row.candidate, check.fileTask)
  if (repetitions) result.repetitions = repetitions.map(repeat => comparisonSnapshot(repeat, full, space, permitted, visible))
  if (scoring) {
    result.originalVerdict = customVerdict(row.originalVerdict)
    result.candidateVerdict = customVerdict(row.candidateVerdict)
  }
  if (review) {
    const { status, reason, literalBasis, independentCoverage, covers, novelCoverage } = review
    const sourceEvidenceIds = review.sourceEvidenceIds?.filter((id) => visible ? visible.has(id) : !id.startsWith('ace-'))
    const scopeLimits = publicLimits(row)
    result.review = {
      ...(scopeLimits.length && { scopeLimits }),
      status,
      reason,
      literalBasis,
      independentCoverage: review.origins || space?.conditions.some(c => c.verification === 'fixed')
        ? ifFilesAvailable(() => independentRequirements(row, space?.conditions, space?.candidate ? 'candidate' : 'original')) : independentCoverage,
      covers,
      novelCoverage,
      ...(sourceEvidenceIds?.length && { sourceEvidenceIds }),
    }
  }
  if (grading) result.grading = gradingSnapshot(grading)
  return result
}

export function caseSnapshot({ scoring, ...row }: AcceptanceCase): AcceptanceCase {
  return scoring ? { ...row, hasScoring: true } : row
}

export function consoleExecutionVisibility(run: Run, records?: Records) {
  const sealed = new Set<string>()
  const allowed = new Map<Comparison, boolean>()
  const permitted = (row: Comparison) => {
    if (!allowed.has(row)) allowed.set(row, resolveComparisonSource(run, row, records).usable)
    return allowed.get(row)!
  }
  const seal = (row: Comparison, inherited = false) => {
    const blocked = inherited || !permitted(row)
    if (blocked) for (const id of Object.values(row.executionIds ?? {})) if (id) sealed.add(id)
    for (const repeat of row.repetitions ?? []) seal(repeat, blocked)
  }
  for (const row of run.comparisons ?? []) seal(row)
  for (const row of run.publicObservations ?? []) seal(row)
  for (const attempt of run.attempts ?? []) for (const row of attempt.comparisons ?? []) seal(row)
  for (const delivery of [...(run.delivery?.history ?? []), run.delivery]) {
    for (const row of delivery?.trials ?? []) seal(row)
  }
  if (run.delivery?.trial) seal(run.delivery.trial)
  return { sealed, permitted }
}

export function consoleSnapshot(
  run: Run,
  runtime: Runtime,
  records?: Records,
  options?: { reader?: OpinionReader },
) {
  run = withDeliveryChecks(run)
  const reader: OpinionReader = options?.reader ?? 'user'
  const {
    fieldReview: _reviewCapability,
    responseDigest: _response,
    actorRoute: _actorRoute,
    selectionRationale: _rationale,
    opinionOperationDigests: _opinionDigests,
    stopReason: _stop,
    stopReasonGrants: _stopGrants,
    projectSelection: _selection,
    evidenceReport: _derived,
    diagnosticObservations: _diagnostics,
    postHocAssessments: _postHoc,
    probeDraft: _draft,
    // The replay lock can include profiles used only during independent review.
    taskEnvironments: _environmentLocks,
    researchCache: _research,
    reusedComponentSources: _componentSources,
    deliveryProbes: _probes,
    scoring,
    ...view
  } = run
  delete view.commissionProgress
  delete view.repeatReadings
  delete view.selectionReview
  delete view.selectionReceipts
  if (view.conversation) {
    const pending = new Set(inbox(run).map(m => m.id))
    const messages = view.conversation.messages.map(m => {
      if (!messageAllowed(m.text, ...modelKeys(runtime)))
        return { ...m, text: '', ...(pending.has(m.id) && { pendingReason: '无法送达，消息与当前凭据冲突。请撤回后重新发送。' }) }
      if (!pending.has(m.id)) return m
      const pendingReason = run.stage === 'cancelled' ? '运行已停止，未处理。'
        : run.stage === 'failed' || run.stage === 'paused'
          ? run.error ?? '运行已中断，尚未处理。'
          : run.stage === 'waiting' ? (view.conversation?.nextRunId ? '已交后续版本处理。' : '等待确认后处理。')
          : undefined
      return pendingReason ? { ...m, pendingReason } : m
    })
    view.conversation = { ...view.conversation, messages }
  }
  if (reader !== 'user') {
    delete view.conversation
    delete view.browserEnvironment
  }
  const shareInterpretation = (item: NonNullable<Run['interpretation']>) => {
    const safe = (entry: unknown) => isTextCredentialSafe(JSON.stringify(entry), runtime)
    return {
      version: item.version, at: item.at, revision: item.revision,
      ...(item.reason && isTextCredentialSafe(item.reason, runtime) && { reason: item.reason }),
      requirements: item.requirements?.filter(safe),
      measurements: item.measurements?.filter(safe),
      efficiency: item.efficiency?.filter(safe),
    }
  }
  const rootRevoked = isMaterialGroupRevokedLive(run, 'development-inputs', records)
  if (rootRevoked) {
    delete view.interpretation
    delete view.interpretationHistory
    delete view.reference
    delete view.protocol
    delete view.trial
    delete view.trialId
    delete view.expected
    delete view.fileTask
    delete view.dailyRequest
    delete view.usageScenarios
  } else {
    if (view.interpretation) view.interpretation = shareInterpretation(view.interpretation)
    if (view.interpretationHistory) view.interpretationHistory = view.interpretationHistory.map(shareInterpretation)
  }
  const { evidence, findings, visible, sources } = publicResearch(run, records)
  if (view.sources) view.sources = sources
  if (view.evidence) view.evidence = evidence.map(item =>
    item.receipt && !researchReceipt(item, run.id) ? { ...item, receipt: undefined } : item)
  if (view.findings) view.findings = findings
  if (scoring) view.hasScoring = true
  if (run.rejectedGrading) view.rejectedGrading = gradingSnapshot(run.rejectedGrading)
  if (run.developmentCases) {
    const active = run.developmentCases
      .filter(({ groupId, id }) => !developmentFilesRevoked(run, [{ groupId, caseId: id }], records))
      .map((entry) => ({ ...entry, case: caseSnapshot(entry.case) }))
    if (active.length) view.developmentCases = active
    else delete view.developmentCases
  }
  const projection = projectRunOpinions(run, records, runtime, { reader })
  delete view.opinionRevisions
  const operationPermissions = computeOperationPermissions(run, records)
  const full = released(run)
  const measured = actorUsage(run.executionHistory)
  if (measured) view.actorUsage = measured
  else delete view.actorUsage
  const { permitted, sealed } = consoleExecutionVisibility(run, records)
  Object.assign(view, consoleExecutions(run, full, sealed))
  // On an interrupted delivery the stored summary is a retry checkpoint.
  // Keep it private when the report can no longer be read.
  const maySeeAssessment = full || ((run.stage === 'failed' || run.stage === 'paused') &&
    authorizedReview(run, records, run.acceptance?.field?.reportGrants ?? []))
  if (!maySeeAssessment) delete view.assessment
  // Attempts and delivery trials may refer to the same execution. Mark
  // only aliases of the current measurement, using its private reference.
  const disputes = full ? currentDisputes(run) : []
  const references = new Map(disputes.map(d => [d.execution, d.link]))
  function markDisputes(target: Comparison) {
    for (const side of ['candidate', 'original'] as const) {
      const id = target.executionIds?.[side]
      const ref = id && references.get(id)
      if (!ref || ref.side !== side) continue
      const base = run.comparisons?.[ref.comparison - 1]
      const row = ref.repeat ? base?.repetitions?.[ref.repeat - 1] : base
      const key = side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'
      const verdict = target[key]
      if (!row || !verdict || row[key]?.version !== verdict.version || row[key]?.status !== verdict.status) continue
      const affected = (criterion?: string) => disputeAffects(disputes, row, { ...ref, criterion })
      target[key] = {
        ...verdict,
        ...(affected() && { disputed: true }),
        ...(verdict.findings && { findings: verdict.findings.map(item =>
          item.id && affected(item.id) ? { ...item, disputed: true } : item) }),
      }
    }
  }
  // Keep one-based links stable while withholding a withdrawn comparison
  // and copies of its answer in candidate attempts and delivery trials.
  const mainAllowed = (rows?: Comparison[]) => {
    const main = primaryComparison(run, rows)
    return main ? permitted(main) : !rootRevoked
  }
  const project = (row: Comparison) => {
    const target = comparisonSnapshot(row, full, run.acceptance, permitted, visible)
    if (references.size) {
      markDisputes(target)
      target.repetitions?.forEach(markDisputes)
    }
    return target
  }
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
      ...(verified && permitted(row) && { caseId: comparisonCaseId(row), [side]: visible[side], repeatOf: row.repeatOf }),
    }]
  })
  // Rebuild from authorized executions, never from links in a cached snapshot.
  const diagnostics = full && !rootRevoked ? ifFilesAvailable(() => diagnosticObservations(run, records)) : undefined
  const postHoc = full && !rootRevoked ? ifFilesAvailable(() => releasedAssessments(run, records)) : undefined
  if (!full || rootRevoked) delete view.observationAssessments
  else if (view.observationAssessments) {
    view.observationAssessments = observationAssessmentsFor(run, undefined, records)
      .filter(a => !sealed.has(a.execution) && postHoc?.some(p => p.author === 'planner' && p.request === a.request) &&
        (a.sourceRunId !== run.id || view.executionHistory?.some(t => t.id === a.execution && t.trialSubmission === 'verified')))
      .map(({ criteria: { scoring, trialMaterials, ...criteria }, grading, verdict, ...entry }) => ({
        ...entry,
        criteria: { ...criteria, ...(trialMaterials && { trialMaterials: publicTrialMaterials(trialMaterials, visible, true) }) },
        grading: gradingSnapshot(grading),
        verdict: scoring ? customVerdict(verdict)! : verdict,
      }))
  }
  view.unmeasuredProbes = run.unmeasuredProbes?.map(project)
  view.comparisons = run.comparisons?.map(project)
  const hasValidation = (rows?: Comparison[]) => rows?.some((row) => row.kind === 'validation')
  const withheld = !full && hasValidation(run.comparisons)
  view.attempts = run.attempts?.map(({ reasonGrants: _, authorDigest: _source, ...attempt }) => {
    if (attempt.citations) attempt.citations = attempt.citations.filter(c => visible.has(c.evidenceId))
    const comparisons = attempt.comparisons?.map(project)
    const main = primaryComparison(run, comparisons)
    if (mainAllowed(attempt.comparisons) && (full || (!withheld && !hasValidation(attempt.comparisons)))) {
      const verdict = primaryComparison(run, attempt.comparisons)?.check.scoring
        ? customVerdict(attempt.verdict)
        : attempt.verdict
      const task = main?.check.fileTask ?? run.fileTask
      return { ...attempt, comparisons, verdict, ...(attempt.answer && { answer: consoleAnswer(attempt.answer, task) }) }
    }
    return {
      ...attempt,
      comparisons,
      answer: main?.candidate,
      verdict: main?.candidateVerdict,
    }
  })
  if (run.delivery) {
    const { trial, trials, history, diagnostics: _details, ...checks } = run.delivery
    view.delivery = {
      ...checks,
      trial: trial && (full || trial.kind !== 'validation') ? project(trial) : undefined,
      trials: trials?.filter((row) => full || row.kind !== 'validation').map(project),
      history: history?.map(({ trials, diagnostics: _details, ...attempt }) => ({
        ...attempt,
        trials: trials?.filter((row) => full || row.kind !== 'validation').map(project),
      })),
    }
    if (!maySeeAssessment) delete view.delivery.assessment
  }
  if (withheld || !mainAllowed(run.comparisons)) {
    view.original = primaryComparison(run, view.comparisons)?.original
    view.candidate = primaryComparison(run, view.comparisons)?.candidate
  } else {
    const task = primaryComparison(run, view.comparisons)?.check.fileTask ?? run.fileTask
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
          modelKeys(runtime).some(key => privateContent([item.question, item.reply, item.findings], key))) return []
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

  const fieldReport = run.acceptance?.field?.report
  // Preserve historical text as written. Evidence changes appear with
  // the affected opinion and in the current limitations.
  const currentNote = (note: string) => isTextCredentialSafe(note, runtime) &&
    (!projection.reviewUnavailable || !fieldReport?.limitations.includes(note))
  if (view.limitations) view.limitations = view.limitations.filter(currentNote)
  if (projection.reviewUnavailable && view.delivery?.assessment) delete view.delivery.assessment
  if (view.delivery?.assessment) {
    const stored = view.delivery.assessment
    view.delivery.assessment = {
      ...stored,
      conclusion: isTextCredentialSafe(stored.conclusion, runtime) ? stored.conclusion : '',
      limitations: [...new Set([...stored.limitations.filter(currentNote), ...(full ? projection.limitations : [])])],
    }
  }
  const authority = resolvePackageAuthority(run, records)
  // Collect unified limitations from projection plus direct authority/archive notices
  // without letting user `block_publication` hide business opinions.
  const extraLimitations: string[] = full ? [...projection.limitations] : []
  if (run.publicationBlocked) {
    extraLimitations.push(
      run.publicationBlocked.by === 'user'
        ? `已按用户控制阻止该交付包的导出与发布（不影响已形成的业务意见、本地隔离试用和只读报告）：${run.publicationBlocked.reason}`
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
        '快照归档保留只读测量结果，允许撤回材料、禁止发布或收紧外发许可。服务不会自动续跑、外发、召回知识或继承为默认基线。复用时请显式选择并核实当前许可。',
      )
    }
  }
  if (extraLimitations.length) {
    view.limitations = [...new Set([...(view.limitations ?? []), ...extraLimitations])]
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

  if (operationPermissions.selfDownload.allowed && run.stage === 'ready') {
    view.downloadUrl = '/api/customization/runs/' + run.id + '/download'
    if (view.delivery) delete view.delivery.distributionRestricted
  } else {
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

  // Derive the scope from the same authorized inputs as the task list.
  // Keep private review observations sealed until release.
  const available = (row: Comparison) => (full || row.kind !== 'validation') && permitted(row)
  const visibleRows = (rows?: Comparison[]) => rows?.map(row => {
    if (!available(row)) return placeholder(row)
    if (!row.repetitions?.length) return row
    return { ...row, repetitions: row.repetitions.map(r => available(r) ? r : placeholder(r)) }
  })
  const commissionRun = {
    ...run, interpretation: view.interpretation,
    trial: view.trial, trialId: view.trialId, fileTask: view.fileTask,
    developmentCases: view.developmentCases,
    attempts: run.attempts?.map(attempt => ({ ...attempt, comparisons: visibleRows(attempt.comparisons) })),
    comparisons: visibleRows(run.comparisons),
    publicObservations: run.publicObservations?.filter(available),
  }
  const commission = ifFilesAvailable(() => commissionProgress(commissionRun, undefined, undefined, records))
  if (commission?.requirements.length) {
    for (const item of [...commission.requirements, ...(commission.candidates ?? []).flatMap(c => c.requirements)])
      if (!isTextCredentialSafe(item.quote, runtime)) item.quote = ''
    view.commissionProgress = commission
  }
  if (full && run.comparisons?.some(row => row.repetitions?.length)) {
    const rows = run.comparisons
    const read = statusForReview(rows, run.acceptance?.field)
    view.repeatReadings = (['validation', 'development'] as const).flatMap(kind =>
      [...repeatEvidence(rows, run.selectedAttempt ? 'candidate' : 'original',
        kind, run.acceptance?.conditions, undefined, read).values()].flat()
    ).filter(item => {
      const row = rows[item.comparison - 1]
      const repeat = row.repetitions?.[item.repeat - 1]
      return permitted(row) && repeat && permitted(repeat)
    })
  }
  const acceptance = acceptanceReport(run, visible, runtime, records, projection)
  const space = run.acceptance
  if (full && acceptance && space?.conditions.length && space.field?.report && space.field.disputes?.length) {
    // Recompute condition readings on a copy. The stored verdicts and the
    // reviewer's original assessment remain available at their source.
    const refreshed = { ...space, conditions: space.conditions.map(c => ({ ...c })) }
    view.coverage = ifFilesAvailable(() => {
      const scope = evidenceScope(run, refreshed)
      const coverage = acceptanceCoverage(run, refreshed, scope)
      acceptance.conditions = refreshed.conditions.map(c => ({ ...c, status: scope.currentStatus(c) }))
      if ('summary' in acceptance) acceptance.summary = assessmentSummary(acceptance.conditions)
      return coverage
    })
  }
  return {
    ...view,
    ...(records && { viewMeta: records.currentViewMeta() }),
    ...((full || visibleOpinions.length > 0) && { opinions: visibleOpinions }),
    operationPermissions,
    ...(run.acceptance?.field && { fieldReview: true as const }),
    ...(diagnostics?.length && { diagnosticObservations: diagnostics }),
    ...(postHoc?.length && { postHocAssessments: postHoc }),
    ...(full && { evidenceReport: ifFilesAvailable(() => evidenceReport(run, records, { permitted, sealed, commissionRun, rootRevoked })) }),
    acceptance,
  }
}

export function deliverySnapshot(run: Run, runtime: Runtime, records?: Records) {
  return consoleSnapshot(run, runtime, records, { reader: 'delivery' })
}
