import { hash } from 'node:crypto'
import type { Check, Comparison, PublicObservation, Run } from '../contract.ts'
import type { Execution } from './project-contract.ts'
import { publicTrialExecutionView } from './diagnosis.ts'
import { visibleTrialText } from './knowledge-filter.ts'
import { modelJSON, privateContent } from './planner-data.ts'
import type { Observation } from './planner-journal.ts'
import { boundExample, publicCase, selectionRound } from './public-evidence.ts'
import type { Records } from './records.ts'
import { researchSecret } from './research-privacy.ts'
import type { SessionInput } from './session-tools.ts'
import { publicTrialAnswer } from './task-environment-context.ts'
import { trialJobSnapshot } from './trial-jobs.ts'
import { trialOutcomes } from './trial-outcomes.ts'
import { publicResult, publicTrialExecutions, publicTrialSubmission, verifiedTrialCheck } from './trial-files.ts'
import { publicSlots } from './public-cases.ts'
import {
  findPublicExecutionRow,
  isPublicExecutionAuthorized,
  isPublicRowAuthorized,
  publicObservationResult,
  publicSubmissionIntact,
} from './public-execution-evidence.ts'

// Identify the same logical comparison across rounds by explicit identity
// (publicCase.id, sample.id, or shared execution receipt IDs), NEVER by `.check` deep equality.
function sameComparisonIdentity(a: Comparison | PublicObservation, b: Comparison | PublicObservation): boolean {
  if (a === b) return true
  if ('publicCase' in a && 'publicCase' in b && a.publicCase?.id && b.publicCase?.id) {
    return a.publicCase.id === b.publicCase.id
  }
  if ('sample' in a && 'sample' in b && a.sample?.id && b.sample?.id) {
    return a.sample.id === b.sample.id
  }
  const aExecs = Object.values(a.executionIds ?? {}).filter((v): v is string => !!v)
  const bExecs = Object.values(b.executionIds ?? {}).filter((v): v is string => !!v)
  if (aExecs.length && bExecs.length) return aExecs.some((id) => bExecs.includes(id))
  return false
}

function findRowIndexForExecution(
  run: Run,
  visibleRows: (Comparison | PublicObservation)[],
  ticket: Execution,
  check?: Check,
): number {
  const byExec = visibleRows.findIndex((c) => c.executionIds?.[ticket.side] === ticket.id)
  if (byExec >= 0) return byExec
  const owner = findPublicExecutionRow(run, ticket)
  if (owner) {
    const byIdentity = visibleRows.findIndex((c) => sameComparisonIdentity(c, owner))
    if (byIdentity >= 0) return byIdentity
  }
  if (check) {
    const byRef = visibleRows.findIndex((c) => c.check === check)
    if (byRef >= 0) return byRef
  }
  return -1
}

// Only author observations with a durable public source. Shared knowledge,
// catalog entries, private proofs and notices have their own access lifetimes.
const trials = new Set([
  'prepare_trial', 'propose_candidate', 'check_candidate', 'add_probe', 'compare_variant', 'compare_without',
])
const jobs = new Set(['inspect_trial_job', 'wait_trial_job', 'cancel_trial_job'])
const publicTools = new Set([
  ...trials, ...jobs, 'inspect_trial_execution', 'diagnose_trial', 'probe_candidate_script',
  'recompute_records', 'analyze_python', 'read_candidate', 'list_candidates',
  'read_delivery_evidence',
])

// The coordinator appends a countdown at dispatch time. It cannot be
// regenerated on replay. Only that one numeric field is outside the receipt.
function matchesReceipt(value: Record<string, unknown>, canonical: unknown) {
  const { remainingSeconds, ...receipt } = value
  return (remainingSeconds === undefined || typeof remainingSeconds === 'number' &&
    Number.isSafeInteger(remainingSeconds) && remainingSeconds >= 0) &&
    modelJSON(receipt) === modelJSON(canonical)
}

function inspectionArgs(value: Record<string, unknown>) {
  const { execution, file, artifacts, call, operation } = value
  const args = { execution }
  if (file && typeof file === 'object' && 'path' in file) return { ...args, file: file.path }
  if (artifacts && typeof artifacts === 'object' && !Array.isArray(artifacts))
    return { ...args, artifact: Object.keys(artifacts)[0] }
  if (call && typeof call === 'object' && 'id' in call) return { ...args, call: call.id }
  if (operation && typeof operation === 'object' && 'sequence' in operation)
    return { ...args, operation: operation.sequence }
  if ('audit' in value) return { ...args, view: 'submission' in value ? 'full' : 'operations' }
  if ('output' in value) return { ...args, view: 'answer' }
  if ('inputs' in value && 'outputs' in value && 'scope' in value) return { ...args, view: 'context' }
  if ('submission' in value) return { ...args, view: 'files' }
  return args
}

// A result may identify several executions, including nested job results.
// Answer.executions also contains component calls without receipt IDs.
function permittedExecutions(value: unknown, permitted: Set<string>, strings: string[]): boolean {
  if (typeof value === 'string' && value.trim()) strings.push(value)
  if (!value || typeof value !== 'object') return true
  return Object.entries(value).every(([key, item]) => {
    if ((key === 'execution' || key === 'retryOf') && typeof item === 'string') return permitted.has(item)
    if (key === 'executions' && Array.isArray(item)) {
      for (const row of item) {
        const id = typeof row === 'string' ? row : row?.id
        if (typeof id === 'string' && !permitted.has(id)) return false
      }
    }
    if (key === 'executionIds' && item && typeof item === 'object' &&
        Object.values(item).some(id => typeof id === 'string' && !permitted.has(id))) return false
    return permittedExecutions(item, permitted, strings)
  })
}

// Unlike a checkpoint, this key must survive new operations and candidate
// switches during the same public round. It is never provided by Pi.
export function authorEvidence(run: Run, records: Records, input: SessionInput, locked = false) {
  const { id, projectId, parentId, modelRoute } = run
  const revision = run.conversation?.revision ?? 1
  const activeRound = run.rounds?.length ?? 0
  const round = locked ? selectionRound(run) : activeRound
  const { baseUrl, model, wireApi, thinkingLevel } = input.model
  const scope = hash('sha256', JSON.stringify([
    'author-v1', projectId ?? id, id, parentId, revision, round, modelRoute, baseUrl, model, wireApi, thinkingLevel,
  ]))
  const current = () =>
    run.id === id && run.projectId === projectId && run.parentId === parentId && run.modelRoute === modelRoute &&
    (run.conversation?.revision ?? 1) === revision && (run.rounds?.length ?? 0) === activeRound &&
    (!locked || selectionRound(run) === round) &&
    !run.conversation?.nextRunId && !input.signal.aborted && !input.isDone()
  const journal = records.plannerJournal(id, scope)
  return {
    journal,
    ...(locked && { round }),
    current,
    eligible: (tool: string) => publicTools.has(tool),
    // Recheck access to the original records for each page of history.
    check() {
      const tools = new Set(input.tools.map(t => t.name))
      const receipts = publicTrialExecutions(run, true)
      const executions = new Set(receipts.map(e => e.id))
      const roster = (run.comparisons ?? []).filter(c => c.kind === 'development')
      const slots = new Map(publicSlots(run, roster).map(({ row, example }) => [example, row]))
      const observations = run.publicObservations ?? []
      const visibleRows = [...roster, ...observations]
      const publicPaths = roster.filter(publicCase)
      let cachedOutcomeKeys: Set<string> | undefined
      const verifiedOutcomes = (items: unknown): items is unknown[] => {
        if (!Array.isArray(items) || !items.length) return false
        cachedOutcomeKeys ??= new Set(trialOutcomes(run).map((o) => modelJSON(o)))
        return items.every((o) => cachedOutcomeKeys!.has(modelJSON(o)))
      }
      return function authorize(entry: Observation, allowSummary = false): boolean | { body: string } {
        const { tool, body } = entry
        // The frozen decision can reopen previously journaled public observations
        // and script probes without re-executing authoring tools.
        const enabled = locked
          ? (tool === 'probe_candidate_script' && !!entry.probeRef && !!entry.probeOrigin) || publicTools.has(tool)
          : tools.has(tool)
        if (!publicTools.has(tool) || !enabled || !current()) return false
        try {
          const value = JSON.parse(body)
          if (modelJSON(value) !== body) return false
          if (input.model.apiKey && body.includes(input.model.apiKey) && privateContent(value, input.model.apiKey)) {
            return false
          }
          const restricted = researchSecret(value) || privateContent(value, input.model.apiKey)
          // A credential in free text must never enter the journal. A trial can
          // still return the independently bound execution receipt below.
          if (restricted && (!allowSummary || (!trials.has(tool) && !jobs.has(tool) && entry.probeOrigin === undefined))) {
            return false
          }
          if (tool === 'inspect_trial_execution' && !value?.error) {
            const ticket = receipts.find(item => item.id === value.execution)
            if (!ticket || !isPublicExecutionAuthorized(run, ticket)) return false
            const canonical = publicTrialExecutionView(run, roster, run.attempts ?? [], inspectionArgs(value), records.environmentRoot, records)
            return matchesReceipt(value, canonical)
          }
          if (entry.probeOrigin !== undefined) {
            if (tool !== 'probe_candidate_script' || !value?.timing || !permittedExecutions(value, executions, [])) return false
            const bound = boundExample(roster, entry.probeOrigin, value.invocation?.example, run)
            if (!bound) return false
            // The isolated runner has no access to the private test set.
            // Keys are requested paths, not output contents. Its own verified
            // file lines can overlap a private file (for example JSON keys).
            const inputs = entry.probeFiles && JSON.parse(entry.probeFiles)
            const files = Object.values(value.artifacts ?? {}) as string[]
            if (inputs) files.push(...Object.values(inputs.inputs).filter((v): v is string => typeof v === 'string'))
            const stored = entry.probeRef ? journal.probe(entry.probeRef) : undefined
            const admittedProbe = !allowSummary && !!stored && stored.sequence === entry.sequence &&
              stored.tool === tool && stored.body === body && stored.probeFiles === entry.probeFiles &&
              stored.probeOrigin === entry.probeOrigin && stored.resultRef === entry.resultRef
            if (entry.probeRef && !allowSummary && !admittedProbe) return false
            const row = admittedProbe && bound.example && slots.get(bound.example)
            if (row && !isPublicRowAuthorized(run, row)) return false
            const rows = row ? [row] : []
            const visible = visibleTrialText(run, records, rows, {
              publicPaths, collectedFiles: files, probe: admittedProbe ? 'issued' : 'new',
            })
            const { ok, timing, exitCode, truncated, componentSha256 } = value
            const receipt = modelJSON({ ok, timing, exitCode, truncated, componentSha256, detailsWithheld: true })
            if (body === receipt) return true
            const prose = [value.stdout, value.stderr, value.error, ...files].filter(Boolean)
            if (!privateContent(inputs, input.model.apiKey) && !researchSecret(inputs) &&
                !(allowSummary && stored) &&
                prose.every(v => visible(v)) && (!prose.length || visible(prose.join(' ')))) return true
            return allowSummary && { body: receipt }
          }
          // Diagnostics of files still require an authorized public or installation submission.
          let submittedReceipt: Execution | undefined
          let submittedCheck: Check | undefined
          if (value?.execution && tool === 'diagnose_trial') {
            submittedReceipt = receipts.find(item => item.id === value.execution)
            submittedCheck = submittedReceipt && verifiedTrialCheck(run, submittedReceipt)
            if (!submittedReceipt || !submittedCheck || !isPublicExecutionAuthorized(run, submittedReceipt)) return false
          }
          let result = trials.has(tool) ? value : undefined
          let matchedJob: NonNullable<Run['trialJobs']>[number] | undefined
          if ((jobs.has(tool) || trials.has(tool) && value?.job) && value?.result !== undefined) {
            const job = run.trialJobs?.find(item => item.id === value?.job?.id)
            if (!job || job.tool !== value.job.tool || job.status !== value.job.status || !trials.has(job.tool)) return false
            matchedJob = job
            if (job.status === 'completed') result = value.result
          }
          const bound = new Set<number>()
          const reports: { outcomes?: unknown }[] = jobs.has(tool) && Array.isArray(value?.jobs) ? value.jobs : []
          const links = jobs.has(tool) || trials.has(tool) && value?.job
            ? [value?.outcomes, value?.job?.outcomes, value?.receipts, ...reports.map(j => j?.outcomes)] :
            tool === 'inspect_trial_execution' ? [value?.outcomes, value?.executions] : []
          if (result) links.push(result.outcomes)
          const checked = new Set<string>()
          for (const item of links.flatMap(list => Array.isArray(list) ? list : [])) {
            const execution = item?.execution ?? item?.id
            if (typeof execution !== 'string' || checked.has(execution)) continue
            checked.add(execution)
            const ticket = receipts.find(t => t.id === execution)
            if (!ticket) return false
            const check = verifiedTrialCheck(run, ticket)
            if (!check && item?.grade) return false
            if (check) bound.add(findRowIndexForExecution(run, visibleRows, ticket, check))
          }
          if (result?.observeOnly === true && (!result.error || result.answer)) {
            if (!result.answer || (value === result && tool !== 'add_probe')) return false
            if (value !== result) {
              if (matchedJob?.tool !== 'add_probe' ||
                  !matchesReceipt(value, { job: trialJobSnapshot(run, matchedJob), result })) return false
            }
            const ticket = receipts.find(t => t.id === result.execution)
            const row = ticket && observations.find(r => r.executionIds?.[ticket.side] === ticket.id)
            if (!ticket || !row || row.candidateNo !== result.candidate ||
                modelJSON(publicTrialAnswer(row, ticket.side)) !== modelJSON(result.answer) ||
                verifiedTrialCheck(run, ticket) !== row.check || !isPublicRowAuthorized(run, row)) return false
            const submission = publicTrialSubmission(run, ticket)
            if (!submission || !publicSubmissionIntact(run, ticket, submission.submitted, records.environmentRoot) ||
                typeof result.reused !== 'boolean' || ticket.status === 'reused' && !result.reused) return false
            const canonical = publicObservationResult(run, row, ticket, result.reused, records.environmentRoot)
            return !restricted && matchesReceipt(result, canonical)
          }
          const strings: string[] = []
          if (!permittedExecutions(value, executions, strings)) return false
          if (submittedReceipt && submittedCheck) {
            bound.add(findRowIndexForExecution(run, visibleRows, submittedReceipt, submittedCheck))
          }
          const rows = [result, ...[result?.cases, result?.extra].flatMap(items => Array.isArray(items) ? items : [])]
          const candidate = Number.isSafeInteger(result?.candidate) && result.candidate > 0 && !result.check
          const attempt = candidate && run.attempts?.[result.candidate - 1]
          const matchesAnswer = (index: number, answer: unknown) => {
            const row = attempt && roster[index] && publicResult(attempt, roster[index])
            return row && modelJSON(publicTrialAnswer(row, 'candidate')) === modelJSON(answer)
          }
          for (const row of rows) {
            if (!row?.check?.fileTask) continue
            const matches = ({ check }: Comparison) => row.check.prompt === check.prompt &&
              modelJSON(row.check.fileTask) === modelJSON(check.fileTask)
            const index = row.example === undefined ? roster.findIndex(matches) : roster.indexOf(slots.get(row.example)!)
            if (!roster[index] || !matches(roster[index])) return false
            if (candidate && row.answer && !matchesAnswer(index, row.answer)) return false
            bound.add(index)
          }
          if (candidate && result.answer && roster[0]?.check.fileTask) {
            if (!matchesAnswer(0, result.answer)) return false
            bound.add(0)
          }
          const boundRows: Comparison[] = []
          for (const index of bound) {
            const row = visibleRows[index]
            if (!row || !isPublicRowAuthorized(run, row)) return false
            boundRows.push(row)
          }
          const visible = visibleTrialText(run, records, boundRows, {
            ...(tool === 'probe_candidate_script' && { publicPaths }),
          })
          // A previously degraded summary containing only verified public outcomes
          // remains readable on replay as long as the underlying public outcomes stay valid.
          if (value?.detailsWithheld === true && Array.isArray(value?.outcomes)) {
            if (restricted || !verifiedOutcomes(value.outcomes)) return false
            const expected: Record<string, unknown> = { detailsWithheld: true, outcomes: value.outcomes }
            if (value.job) {
              const job = run.trialJobs?.find((j) => j.id === value.job.id)
              if (!job || job.tool !== value.job.tool || job.status !== value.job.status) return false
              expected.job = { id: job.id, tool: job.tool, status: job.status }
            }
            return modelJSON(value) === modelJSON(expected)
          }
          if (!restricted && strings.every((text) => !!visible(text))) return true
          // A withheld instruction or change summary does not undo a saved
          // draft. Reconstruct only the receipt, also on journal replay.
          if (tool === 'propose_candidate' && result?.draft === true && attempt && !value.error) {
            const receipt = modelJSON({ candidate: result.candidate, draft: true, detailsWithheld: true })
            if (body === receipt) return true
            if (allowSummary && !result.answer && !result.job) return { body: receipt }
          }
          // Recheck the reduced receipt using the same authorization as journal replay.
          if (allowSummary && (trials.has(tool) || jobs.has(tool))) {
            const rawOutcomes = result?.outcomes ?? value?.job?.outcomes ?? value?.outcomes
            if (verifiedOutcomes(rawOutcomes)) {
              const summary: Record<string, unknown> = { detailsWithheld: true, outcomes: rawOutcomes }
              if (matchedJob) summary.job = { id: matchedJob.id, tool: matchedJob.tool, status: matchedJob.status }
              const reduced = modelJSON(summary)
              return authorize({ ...entry, body: reduced }) === true && { body: reduced }
            }
          }
          return false
        } catch {
          return false
        }
      }
    },
  }
}

export type AuthorEvidence = ReturnType<typeof authorEvidence>
