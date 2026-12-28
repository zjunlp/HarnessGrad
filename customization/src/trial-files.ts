import { ifFilesAvailable } from './run-files.ts'
import { isUtf8 } from 'node:buffer'
import type { Answer, Attempt, Comparison, PublicObservation, Run } from '../contract.ts'
import type { Execution, TrialFileEntry } from './project-contract.ts'
import { isUngradedTrial } from './assessment-score.ts'
import { sameCheck, samePublicCase } from './evidence-overlap.ts'
import { comparisonCaseId } from './opinions.ts'
import { currentPublicCase, publicSlots } from './public-cases.ts'
import { deployedComponentDigest } from './components.ts'
import { digest, executionVersion, publicTrialBinding, taskEnvironmentLock, taskInput } from './execution.ts'
import { fileEntry } from './file-contract.ts'
import { collectionScope } from './task-environment-context.ts'
import { observationConflict } from './probe-request.ts'
import { isBase64 } from './file-evaluator.ts'
import { trialContext } from './trial-context.ts'
import { researchSecret } from './research-privacy.ts'
import { matchesWorkspaceRequest } from './environments/workspace.ts'
import { publicFiles, submittedFileIssue } from './file-task.ts'
import { sensitiveRepositoryFile } from './environments/repository-component.ts'
import { repositoryPath, type RepositoryChange } from './environments/repository-tree.ts'
import { sha256 } from './environments/store.ts'
import { CheckIssue } from './trials.ts'

export type { TrialFileEntry }
export type PublicTrialSubmission = {
  context: ReturnType<typeof trialContext>
  submitted: Answer
  artifacts: string[]
  missing: string[]
  collection?: ReturnType<typeof collectionScope>
  extraArtifactCount?: number
  manifest: TrialFileEntry[]
}

function publicRow(row?: Comparison): row is Comparison {
  return row?.kind === 'development' && !row.error
}

function recoveredSameRunTicket(run: Run, row: Comparison, item: Execution, side: 'original' | 'candidate') {
  const reuse = row.reusedExecutions?.[side]
  return (
    item.status === 'interrupted' &&
    Boolean(reuse && reuse.sourceRunId === run.id && reuse.executionId === item.id) &&
    Boolean(item.receipt?.complete && item.receipt.version === item.version && item.receipt.attemptId === item.id)
  )
}

// A private row on an interrupted run must never enter a diagnosis or reviewer input.
export function publicResult(attempt: Attempt, row: Comparison) {
  if (!publicRow(row) || (!row.publicCase && !row.caseId)) return
  const list = attempt.comparisons
  if (!list?.length) return
  const targetCaseId = comparisonCaseId(row)
  if (!targetCaseId) return
  // Recovery can retain an earlier grading contract for this case. Only the
  // current public reference and contract together identify its result.
  const matches = list.filter(item =>
    publicRow(item) && comparisonCaseId(item) === targetCaseId && samePublicCase(item, row))
  if (matches.length !== 1) return
  const [actual] = matches
  const original = row.executionIds?.original
  if (original && actual.executionIds?.original && original !== actual.executionIds.original) return
  return actual
}

// A candidate number alone does not identify a submission. Bind the case
// issued by the host, the bundle and the measured side before showing it.
export function matchesPublicTrial(run: Run, item: Execution, row: Comparison, candidate: number) {
  const side = candidate ? 'candidate' : 'original'
  const usableStatus =
    item.status === 'completed' || item.status === 'reused' || recoveredSameRunTicket(run, row, item, side)
  if (!publicRow(row) || item.side !== side || row.executionIds?.[side] !== item.id ||
      !usableStatus ||
      (item.receipt && (!item.receipt.complete || item.receipt.version !== item.version ||
        (item.status === 'completed' && item.receipt.attemptId !== item.id))) ||
      (run.executionEnvironment !== undefined && run.executionEnvironment !== item.environment)) return false
  // Peer trials may be issued as ordinary public cases without a grading
  // contract. Verify their execution, never treat them as measured grades.
  if (isUngradedTrial(row) && (row.grading || (row.observeOnly && observationConflict(run, row.check)) ||
      [row.originalVerdict, row.candidateVerdict].some(v =>
        v && (!v.ungraded || v.status !== 'uncertain')))) return false
  if (!currentPublicCase(run, row) || row.publicCase.revision !== item.revision || item.grading !== row.grading?.version ||
      item.publicTrial?.candidate !== candidate ||
      item.publicTrial.binding !== publicTrialBinding(run, row, side, candidate)) return false
  const skills = candidate ? run.attempts?.[candidate - 1]?.skills : undefined
  if (candidate && (!skills || digest(skills.map(deployedComponentDigest)) !== item.components)) return false
  return executionVersion(row.check, item, run.browserEnvironment) === item.version
}

// The same execution ID cannot authorize both a public trial and a sealed
// answer. Reject ambiguous IDs even when the development record appears first.
export function publicTrialExecutions(run: Run, includeInstallation = false) {
  const hidden = new Set<string>()
  const seen = new Set<string>()
  const entries = run.executionHistory ?? []
  for (const item of entries) {
    if (seen.has(item.id)) hidden.add(item.id)
    seen.add(item.id)
  }
  // A formal trial may be projected into several comparisons. It can never
  // share its execution with an ungraded public observation.
  const observed = new Set<string>()
  const owners = new Map<string, Comparison>()
  const candidates = new Set<string>()
  function protect(row: Comparison, local: Set<string>, privateParent = false, observation = false, attempt = false) {
    if (!row) return
    const restricted = privateParent || row.kind !== 'development'
    for (const [side, id] of Object.entries(row.executionIds ?? {})) {
      const owner = owners.get(id)
      if (restricted || observed.has(id) || local.has(id) || (owner && owner !== row && !ifFilesAvailable(() => samePublicCase(row, owner))))
        hidden.add(id)
      if (attempt && side === 'candidate') {
        if (candidates.has(id)) hidden.add(id)
        candidates.add(id)
      }
      local.add(id)
      owners.set(id, row)
      if (observation) observed.add(id)
    }
    for (const repeat of row.repetitions ?? []) protect(repeat, local, restricted)
  }
  const current = new Set<string>()
  for (const row of run.publicObservations ?? []) protect(row, current, false, true)
  for (const row of run.comparisons ?? []) protect(row, current)
  for (const row of run.unmeasuredProbes ?? []) protect(row, current)
  for (const attempt of run.attempts ?? []) {
    const local = new Set<string>()
    for (const row of attempt.comparisons ?? []) protect(row, local, false, false, true)
  }
  return entries.filter(item => !!item.id &&
    (item.scope === 'development' || (includeInstallation && item.scope === 'installation')) &&
    item.revision === (run.conversation?.revision ?? 1) &&
    !hidden.has(item.id))
}

// Validate the saved sample against its original task.
export function matchesObservationSample(row: PublicObservation) {
  const { sample } = row
  return !sample || (sample.scored === false && sample.source === row.source && sample.id === row.caseId)
}

// Public observations always use the workspace protocol. Verify the recorded request here. A
// reader with access to the workspace store can also collect the original seal.
function validObservation(run: Run, row: PublicObservation, item: Execution) {
  const { candidateNo, check } = row
  const { receipt, dependencies, side } = item
  if (!publicRow(row) || row.source !== 'agent' || row.observeOnly !== true || row.revision !== item.revision ||
      row.review || row.grading || row.originalVerdict || row.candidateVerdict || item.grading ||
      !matchesObservationSample(row) ||
      observationConflict(run, check) || row.repetitions?.length ||
      !Number.isSafeInteger(candidateNo) || candidateNo < 0 || (candidateNo ? 'candidate' : 'original') !== side ||
      row.executionIds?.[side] !== item.id || Object.keys(row.executionIds).length !== 1 ||
      row[side === 'original' ? 'candidate' : 'original']) return false
  if (receipt?.complete !== true || receipt.operationId !== receipt.attemptId || !receipt.sessionId?.trim() ||
      typeof receipt.cleanupPending !== 'boolean' || !/^[a-f0-9]{64}$/.test(receipt.evidenceDigest) ||
      !run.executionEnvironment || !dependencies || !/^[a-f0-9]{64}$/.test(dependencies.sha256) ||
      !/^[a-f0-9]{64}$/.test(item.components)) return false
  if (item.status === 'reused') {
    // observeOnly cannot import an answer from another run. Only the original
    // interrupted attempt may have sealed the answer just before recovery.
    const prior = item.reusedFrom
    if (!prior || prior.runId !== run.id || prior.id !== receipt.attemptId || item.retryOf !== prior.id) return false
    const saved = publicTrialExecutions(run).find(t => t.id === prior.id)
    if (saved?.status !== 'interrupted' || saved.side !== side || saved.version !== item.version) return false
  } else if (item.status === 'interrupted') {
    if (!recoveredSameRunTicket(run, row, item, side) || item.reusedFrom) return false
  } else if (item.reusedFrom) return false
  if (candidateNo) {
    const skills = run.attempts?.[candidateNo - 1]?.skills
    if (!skills || item.components !== digest(skills.map(deployedComponentDigest))) return false
  } else {
    // Starting with a selected installation requires a nonempty bundle. Its
    // exact fingerprints are bound into the version and workspace request.
    const empty = item.components === digest([])
    if (run.baselineId ? empty : !empty) return false
  }
  return executionVersion(check, item, run.browserEnvironment) === item.version &&
    matchesWorkspaceRequest(run.projectId ?? run.id, receipt, {
      prompt: check.prompt, files: publicFiles(check), service: check.fileTask?.service,
      ...(check.fileTask?.environment && item.taskEnvironment &&
        { plan: { id: check.fileTask.environment, digest: item.taskEnvironment } }),
    })
}

function submittedRow(run: Run, item: Execution, publicCases: Comparison[], attempts: Attempt[]) {
  const observed = run.publicObservations?.filter(row => Object.values(row.executionIds ?? {}).includes(item.id))
  if (observed?.length) {
    try {
      if (observed.length === 1 && validObservation(run, observed[0], item)) return observed[0]
    } catch { /* malformed or inaccessible observation */ }
    return
  }
  if (item.scope === 'installation') {
    const deliveries = run.delivery ? [run.delivery] : []
    for (const d of deliveries) {
      const trials = [
        ...(d.trials ?? []),
        ...(d.history ?? []).flatMap((h) => h.trials ?? []),
      ]
      for (const trial of trials) {
        if (trial.executionIds?.candidate === item.id && publicRow(trial) && trial.candidate) return trial
      }
    }
    return
  }
  if (!item.publicTrial) return
  const { candidate } = item.publicTrial
  for (const { row: base } of publicSlots(run, publicCases)) {
    if (!publicRow(base)) continue
    // Selected-side repeats are saved on the public row. Earlier candidates
    // live in the matching case of each attempt. Never scan displaced slots.
    const rows = [base, ...attempts.map(a => publicResult(a, base))]
    const candidateAttempt = candidate ? run.attempts?.[candidate - 1] : undefined
    const boundCandidateRow = candidateAttempt && publicResult(candidateAttempt, base)
    for (const row of rows) {
      if (!publicRow(row)) continue
      // A paired repeat can be recorded on an earlier candidate even for the baseline side.
      const first = item.side === 'original' && row !== base ? [] : [row]
      for (const trial of [...first, ...(row.repetitions ?? [])]) {
        if (trial?.executionIds?.[item.side] !== item.id) continue
        if (candidate && trial === row && boundCandidateRow?.executionIds?.candidate !== item.id) continue
        if (trial.source === base.source && sameCheck(trial, base) && matchesPublicTrial(run, item, trial, candidate))
          return trial
      }
    }
  }
}

// Reconstruct only exportable fields, including for the Console download.
export function checkedRepositoryChange(item: RepositoryChange): { change: RepositoryChange; bytes?: Buffer } {
  const path = repositoryPath(item.path)
  const { kind } = item
  if (kind === 'delete') {
    if (sensitiveRepositoryFile(path, Buffer.alloc(0))) throw new Error()
    return { change: { path, kind } }
  }
  const { mode, base64, sha256: hash } = item
  if ((kind !== 'modify' && kind !== 'add') || (mode !== '100644' && mode !== '100755') ||
      !isBase64(base64)) throw new Error()
  const bytes = Buffer.from(base64, 'base64')
  if (sha256(bytes) !== hash || sensitiveRepositoryFile(path, bytes)) throw new Error()
  return { change: { path, kind, mode, base64, sha256: hash }, bytes }
}

// Resolve only recorded bytes. Never re-open a host path, source repository,
// private review, previous run, failed upload or an unconfirmed workspace.
export function trialSnapshot(
  run: Run, item: Execution, publicCases: Comparison[], attempts: Attempt[],
) {
  const maybeRecovered =
    item.status === 'interrupted' &&
    Boolean(item.receipt?.complete && item.receipt.version === item.version && item.receipt.attemptId === item.id)
  if ((item.status !== 'completed' && item.status !== 'reused' && !maybeRecovered) || !publicTrialExecutions(run).includes(item) ||
      (item.side !== 'original' && item.side !== 'candidate') ||
      (item.receipt && (!item.receipt.complete || item.receipt.version !== item.version ||
        (item.status === 'completed' && item.receipt.attemptId !== item.id))) ||
      (run.executionEnvironment !== undefined && run.executionEnvironment !== item.environment)) return
  const row = submittedRow(run, item, publicCases, attempts)
  const submitted = row?.[item.side]
  if (!row || !submitted || digest(submitted) !== item.answerDigest) return
  if (item.status === 'interrupted' && !recoveredSameRunTicket(run, row, item, item.side)) return
  const task = row.check.fileTask
  const profile = task?.environment
  if (!!profile !== !!submitted.environment ||
      profile !== submitted.environment?.id ||
      submitted.environment?.digest !== item.taskEnvironment ||
      (profile && (!item.taskEnvironment || taskEnvironmentLock(run, row) !== item.taskEnvironment))) return

  const manifest: TrialFileEntry[] = []
  const files: Record<string, Buffer> = {}
  function add(entry: TrialFileEntry, bytes: Buffer) {
    const binary = !!entry.binary || !isUtf8(bytes) || bytes.includes(0)
    const hash = entry.sha256 ?? sha256(bytes)
    manifest.push({ ...entry, sha256: hash, bytes: bytes.length, binary })
    files[entry.path] = bytes
  }
  const artifacts: string[] = []
  const collection = task && collectionScope(task, submitted)
  const missing = collection?.missing ?? []
  let context: ReturnType<typeof trialContext>
  try {
    // taskInput validates the public delivery paths and encodings.
    if (taskInput(row.check) !== item.input) return
    for (const path of collection?.present ?? []) {
      const value = submitted.artifacts![path]
      const encoding = fileEntry(submitted.artifactEncodings, path)
      if ((!collection?.open && encoding !== fileEntry(task?.encodings, path)) ||
          submittedFileIssue(submitted, path, encoding) ||
          (encoding !== undefined && (encoding !== 'base64' || !isBase64(value)))) return
      add({ path: 'artifacts/' + path, source: 'artifact', kind: 'file', binary: !!encoding }, Buffer.from(value, encoding))
      artifacts.push(path)
    }
    const seen = new Set<string>()
    for (const component of submitted.environment?.components ?? []) {
      if (component.type !== 'repository' || !component.details) continue
      const changes = component.details.changes
      if (!Array.isArray(changes)) return
      for (const item of changes as RepositoryChange[]) {
        const { change, bytes } = checkedRepositoryChange(item)
        const path = 'repo/' + change.path
        if (seen.has(path)) return
        seen.add(path)
        const entry = { path, kind: change.kind, source: 'repository' } as const
        if (change.kind === 'delete') manifest.push(entry)
        else add({ ...entry, sha256: change.sha256 }, bytes!)
      }
    }
    context = trialContext(row.check, submitted)
  } catch {
    // A malformed record cannot authorize even a partial diagnostic mount.
    return
  }
  const extra = Object.keys(submitted.artifacts ?? {}).length - artifacts.length
  const extraArtifactCount = extra ? extra + (submitted.extraArtifactCount ?? 0) : submitted.extraArtifactCount
  return { row, summary: { submitted, artifacts, missing, manifest, extraArtifactCount, context, collection },
    files, inputs: task?.inputs, encodings: task?.encodings }
}

export function publicTrialSubmission(
  run: Run, item: Execution,
  publicCases = (run.comparisons ?? []).filter(row => row.kind === 'development'),
  attempts = run.attempts ?? [],
): PublicTrialSubmission | undefined {
  return ifFilesAvailable(() => trialSnapshot(run, item, publicCases, attempts)?.summary)
}

// The visible input digest alone does not identify a daily trial's
// collection paths. Resolve the same slot as the verified submission.
export function verifiedTrialCheck(run: Run, item: Execution, reply?: string) {
  const rows = (run.comparisons ?? []).filter(row => row.kind === 'development')
  const attempts = run.attempts ?? []
  const snapshot = publicTrialSubmission(run, item, rows, attempts)
  if (snapshot && (reply === undefined || snapshot.submitted.output === reply))
    return submittedRow(run, item, rows, attempts)?.check
}

export function trialFiles(
  run: Run, publicCases: Comparison[], attempts: Attempt[], execution: string, includeContext = false,
): Record<string, Buffer> {
  const item = run.executionHistory?.find(e => e.id === execution)
  const snapshot = item && trialSnapshot(run, item, publicCases, attempts)
  if (!snapshot) throw new CheckIssue('请选择本次公开试用中已有完整提交且摘要匹配的执行编号。')
  if (includeContext) {
    const context = snapshot.summary.context
    if (researchSecret(context)) throw new CheckIssue('本次快照含受保护的字段。')
    for (const [path, content] of Object.entries(snapshot.inputs ?? {})) {
      const bytes = Buffer.from(content, snapshot.encodings?.[path])
      if (researchSecret(snapshot.encodings?.[path] === 'base64' ? bytes.toString('utf8').replaceAll('\0', '') : content)) throw new CheckIssue('输入文件含受保护字段。')
      snapshot.files['inputs/' + path] = bytes
    }
    snapshot.files['trial.json'] = Buffer.from(JSON.stringify(context))
  }
  return snapshot.files
}
