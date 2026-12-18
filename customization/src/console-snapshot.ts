import { considerationReport } from './acceptance/requirements/index.ts'
import { proposalReport } from './acceptance/decision/proposal.ts'
import { riskState } from './acceptance-risks.ts'
import { actorUsage } from './experiment-summary.ts'
import { planProgress } from './case-plan.ts'
import { independentRequirements } from './evidence-overlap.ts'
import type { AcceptanceCase, Comparison, Run, Verdict } from '../contract.ts'
import type { GradingRecord } from './evaluation/types.ts'
import type { AcceptanceCheck, AcceptanceSpace } from './acceptance-contract.ts'
import type { Runtime } from './config.ts'
import { privateContent } from './planner-data.ts'
import { safeOutbound } from './research-privacy.ts'
import { consoleAnswer, consoleExecutions } from './console-executions.ts'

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

const checkKinds = new Set(['verify_python', 'probe_script'])
const publicKinds = new Set([
  ...checkKinds,
  'comparison',
  'inspect_component',
  'inspect_citation',
  'inspect_execution',
  'inspect_research',
  'check_evidence',
  'review',
])

function released(run: Run, space?: AcceptanceSpace) {
  return (run.stage === 'ready' || run.stage === 'unchanged') &&
    (!run.acceptance || run.acceptance.status === 'completed') && (!space || space.status === 'completed')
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

// A later draft or calculation can quote a rejected example from an earlier
// review. Match against the original material, never the feedback itself.
function rejectedText(run: Run) {
  const fields = new Set<string>()
  for (const space of [run.acceptance, ...(run.rounds ?? []).map((round) => round.acceptance)]) {
    for (const { draft } of space?.cases ?? []) {
      for (const { input, check } of draft?.rejected ?? []) {
        const files = [input?.inputs, check?.fileTask?.inputs, check?.fileTask?.outputs]
        for (const field of [
          ...(input?.deliverables ?? []),
          ...(check?.fileTask?.deliverables ?? []),
          input?.prompt,
          check?.prompt,
          check?.expected,
          check?.label,
          check?.purpose,
          ...files.flatMap((items) => Object.entries(items ?? {}).flat()),
        ]) {
          if (typeof field === 'string' && field.trim())
            fields.add(field.normalize('NFKC').trim().toLowerCase())
        }
      }
    }
  }
  return [...fields]
}

// A saved calculation can contain multiline code and exact output. Check the
// text without rewriting the whitespace used to grade it. Never return raw
// receipts, stderr, workspace files, or rejected questions and answer keys.
function safeText(
  value: unknown,
  space: AcceptanceSpace,
  runtime: Runtime,
  rejected: string[],
): value is string {
  if (typeof value !== 'string') return false
  if (privateContent(value, runtime.planner.apiKey) || privateContent(value, runtime.actor.apiKey))
    return false
  if (!value.trim()) return !/[^\n\t\r ]/u.test(value)
  if (rejected.length) {
    // The outbound filter skips short substrings. Check short answer tokens
    // such as "A" and "042" without suppressing ordinary words like "data".
    const text = value.normalize('NFKC').toLowerCase()
    const tokens = new Set(text.match(/[a-z0-9]+/g))
    if (rejected.some((field) => (/^[a-z0-9]{1,3}$/.test(field) ? tokens.has(field) : text.includes(field))))
      return false
  }
  return safeOutbound(value.replace(/[\r\n\t]/g, ' '), [space.notes, space.resources, rejected])
}

export function acceptanceCheck(
  run: Run,
  round: string,
  proofId: string,
  runtime: Runtime,
): AcceptanceCheck | undefined {
  if (!/^(?:0|[1-9]\d*)$/.test(round)) return
  const space = round === '0' ? run.acceptance : run.rounds?.[Number(round) - 1]?.acceptance
  if (!space || !released(run, space)) return
  const proof = space.proofs.find((item) => item.id === proofId)
  if (!proof?.detail || !checkKinds.has(proof.kind)) return
  try {
    const rejected = rejectedText(run)
    const safe = (value: unknown) => safeText(value, space, runtime, rejected)
    const { executed, code, component, path, expected, stdout } = JSON.parse(proof.detail)
    if (typeof executed !== 'boolean' || !safe(expected)) return
    if (executed && !safe(stdout)) return
    const output = { expected, ...(executed && { stdout }) }
    if (proof.kind === 'verify_python') {
      if (safe(code)) return { code, ...output }
    } else if (safe(component) && safe(path)) {
      return { script: component + '/' + path, ...output }
    }
  } catch {
    // Malformed legacy details are unavailable.
  }
}

function acceptanceReport(
  run: Run,
  space: Run['acceptance'],
  rows: Comparison[],
  visible: Set<string>,
  runtime: Runtime,
  rejected: string[],
) {
  if (!space) return
  const { candidate, startedAt, updatedAt, status, conditions, proofs, cases } = space
  const plan = space.casePlan
  const counts = plan && projectedPlan(plan, rows, candidate, status === 'preparing' || status === 'prepared', space)
  const label = (value: string) => safeText(value, space, runtime, rejected) ? value : ''
  const header = {
    candidate, startedAt, updatedAt, status, progress: {
      ...progress(space, rows),
      ...(space === run.acceptance && run.pendingReviews?.length && { pendingReviews: run.pendingReviews.length }),
      ...(rows.some(r => r.seal) && { sealedCases: rows.filter(r => r.seal).length }),
    },
    ...(plan && counts && {
      casePlan: released(run, space)
        ? {
            rationale: label(plan.rationale),
            ...(plan.stopReason && { stopReason: label(plan.stopReason) }),
            items: plan.items.map(item => ({
              ...item, capability: label(item.capability), purpose: label(item.purpose),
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
    ...proposalReport(space, label),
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
        ({ id, conditionId, hypothesis, purpose, scope, open, status, checks, coverage, planIds }) => ({
          id, conditionId, hypothesis: label(hypothesis), purpose, scope, open, status,
          ...(coverage && { coverage }), ...(planIds && { planIds }),
          checks: checks.map(({ comparison, status, source }) => ({ comparison, status, source, criterion: '' })),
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
        ...(detail && checkKinds.has(kind) && { hasCheck: true }),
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
        ...(safeText(reason, space, runtime, rejected) && { reason }),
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
  if ((!full || row.seal) && row.kind === 'validation') {
    return {
      kind: row.kind,
      ...(row.seal && { sealed: true }),
      source: row.source,
      check: { label: '', prompt: '', expected: '', purpose: '', match: row.check.match },
    }
  }
  const {
    check: { scoring, originalRequirements: _wording, ...check },
    review,
    grading,
    revisions,
    repetitions,
    repeatRequests: _repeatRequests,
    seal: _seal,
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
    result.review = {
      status,
      reason,
      literalBasis,
      independentCoverage: review.origins || row.usedInReview?.length || space?.conditions.some(c => c.verification === 'fixed')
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

export function consoleSnapshot(run: Run, runtime: Runtime) {
  const {
    responseDigest: _response,
    probeDraft: _draft,
    reservedChecks: _reserved,
    reservedDrafts: _reservedDrafts,
    pendingReviews: _pendingReviews,
    manualRegrades: _history,
    researchCache: _research,
    deliveryProbes: _probes,
    scoring,
    ...view
  } = run
  if (scoring) view.hasScoring = true
  if (run.rejectedGrading) view.rejectedGrading = gradingSnapshot(run.rejectedGrading)
  if (run.validation) view.validation = caseSnapshot(run.validation)
  if (run.additionalValidations) view.additionalValidations = run.additionalValidations.map(caseSnapshot)
  const visible = new Set(
    run.evidence?.filter((e) => e.kind === 'passage' || e.kind === 'document').map((e) => e.id),
  )
  const rejected = released(run) ? rejectedText(run) : []
  const report = (space: Run['acceptance'], cases: Comparison[] = []) =>
    acceptanceReport(run, space, cases, visible, runtime, rejected)
  const full = released(run, run.acceptance)
  const sealed = new Set([...(run.comparisons ?? []), ...(run.rounds ?? []).flatMap(r => r.comparisons)]
    .flatMap(row => row.seal ? Object.values(row.executionIds ?? {}) : []))
  const measured = actorUsage(run.executionHistory)
  if (measured) view.actorUsage = measured
  Object.assign(view, consoleExecutions(run, full, sealed))
  if (!full && run.stage !== 'failed' && run.stage !== 'paused') delete view.assessment
  const project = (row: Comparison) => comparisonSnapshot(row, full, run.acceptance)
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
      run.reservedChecks?.length ||
      run.rounds?.some((round) => hasValidation(round.comparisons)))
  view.attempts = run.attempts?.map((attempt) => {
    const comparisons = attempt.comparisons?.map(project)
    if (!comparisons?.[0]?.sealed && (full || (!withheld && !hasValidation(attempt.comparisons)))) {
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
    if (!full && run.stage !== 'failed' && run.stage !== 'paused') delete view.delivery.assessment
  }
  // Even after release, a sealed answer must not reappear through an alias.
  if (withheld || view.comparisons?.[0]?.sealed) {
    view.original = view.comparisons?.[0]?.original
    view.candidate = view.comparisons?.[0]?.candidate
  } else {
    const task = view.comparisons?.[0]?.check.fileTask ?? run.fileTask
    if (run.original) view.original = consoleAnswer(run.original, task)
    if (run.candidate) view.candidate = consoleAnswer(run.candidate, task)
  }
  if (!full) {
    delete view.coverage
    delete view.evaluationPlan
    // A component replay can also store the private outcome in its contrast.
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
  return {
    ...view,
    acceptance: report(run.acceptance, run.comparisons),
    rounds: run.rounds?.map((round) => ({
      ...round,
      comparisons: round.comparisons.map((row) => comparisonSnapshot(row, released(run, round.acceptance), round.acceptance)),
      ...(!released(run, round.acceptance) && {
        coverage: undefined,
        evaluationPlan: undefined,
      }),
      acceptance: report(round.acceptance, round.comparisons),
    })),
  }
}
