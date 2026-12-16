import type { Comparison, Run } from '../contract.ts'
import type { AcceptanceCheck, AcceptanceSpace } from './acceptance-contract.ts'
import type { Runtime } from './config.ts'
import { privateContent } from './planner-data.ts'
import { safeOutbound } from './research-privacy.ts'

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
  return (run.stage === 'ready' || run.stage === 'unchanged') && (!space || space.status === 'completed')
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
          input?.prompt, check?.prompt, check?.expected, check?.label, check?.purpose,
          ...files.flatMap((items) => Object.entries(items ?? {}).flat()),
        ]) {
          if (typeof field === 'string' && field.trim()) fields.add(field.normalize('NFKC').trim().toLowerCase())
        }
      }
    }
  }
  return [...fields]
}

// A saved calculation can contain multiline code and exact output. Check the
// text without rewriting the whitespace used to grade it. Never return raw
// receipts, stderr, workspace files, or rejected questions and answer keys.
function safeText(value: unknown, space: AcceptanceSpace, runtime: Runtime, rejected: string[]): value is string {
  if (typeof value !== 'string') return false
  if (privateContent(value, runtime.planner.apiKey) || privateContent(value, runtime.actor.apiKey)) return false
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
  const header = { candidate, startedAt, updatedAt, status, progress: progress(space, rows) }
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

// Keep one-based links stable without exposing a held-out prompt or verdict.
// The caller's validation inputs remain editable when a run asks for clarification.
function hideCase(row: Comparison): Comparison {
  if (row.kind !== 'validation') return row
  return {
    kind: row.kind,
    source: row.source,
    check: { label: '', prompt: '', expected: '', purpose: '', match: row.check.match },
  }
}

export function consoleSnapshot(run: Run, runtime: Runtime) {
  const { probeDraft: _draft, reservedChecks: _reserved, ...view } = run
  const visible = new Set(
    run.evidence?.filter((e) => e.kind === 'passage' || e.kind === 'document').map((e) => e.id),
  )
  const rejected = released(run) ? rejectedText(run) : []
  const report = (space: Run['acceptance'], cases: Comparison[] = []) =>
    acceptanceReport(run, space, cases, visible, runtime, rejected)
  if (!released(run, run.acceptance)) {
    delete view.coverage
    delete view.evaluationPlan
    const hasValidation = (rows?: Comparison[]) => rows?.some((row) => row.kind === 'validation')
    const withheld = hasValidation(run.comparisons) || run.reservedChecks?.length ||
      run.rounds?.some((round) => hasValidation(round.comparisons))
    view.comparisons = run.comparisons?.map(hideCase)
    // The first answer and verdict can be duplicated outside the comparison
    // list. Only show these aliases when backed by a public comparison.
    if (withheld) {
      view.original = view.comparisons?.[0]?.original
      view.candidate = view.comparisons?.[0]?.candidate
    }
    view.attempts = run.attempts?.map((attempt) => {
      if (!withheld && !hasValidation(attempt.comparisons)) return attempt
      const comparisons = attempt.comparisons?.map(hideCase)
      return {
        ...attempt,
        comparisons,
        answer: comparisons?.[0]?.candidate,
        verdict: comparisons?.[0]?.candidateVerdict,
      }
    })
    // A component replay can also store the private outcome in its contrast.
    view.contrasts = run.contrasts?.map(({ candidate, report }) => ({
      candidate,
      report: report.control ? report : {
        ...report,
        checks: report.checks.filter(({ example }) => run.comparisons?.[example - 1]?.kind !== 'validation'),
      },
    }))
    if (run.delivery) {
      const { trial, trials, ...checks } = run.delivery
      view.delivery = {
        ...checks,
        trial: trial?.kind === 'validation' ? undefined : trial,
        trials: trials?.filter((row) => row.kind !== 'validation'),
      }
    }
  }
  return {
    ...view,
    acceptance: report(run.acceptance, run.comparisons),
    rounds: run.rounds?.map((round) => ({
      ...round,
      ...(!released(run, round.acceptance) && {
        comparisons: round.comparisons.map(hideCase),
        coverage: undefined,
        evaluationPlan: undefined,
      }),
      acceptance: report(round.acceptance, round.comparisons),
    })),
  }
}
