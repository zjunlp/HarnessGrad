import { isUtf8 } from 'node:buffer'
import type { Answer, Attempt, Comparison, Run } from '../contract.ts'
import type { Execution, TrialFileEntry } from './project-contract.ts'
import { sameCheck } from './evidence-overlap.ts'
import { digest, taskInput } from './execution.ts'
import { deliveryPaths } from './file-contract.ts'
import { isBase64 } from './file-evaluator.ts'
import { trialContext } from './trial-context.ts'
import { researchSecret } from './research-privacy.ts'
import { submittedFileIssue } from './file-task.ts'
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
  extraArtifactCount?: number
  manifest: TrialFileEntry[]
}

function publicRow(row?: Comparison): row is Comparison {
  return row?.kind === 'development' && !row.seal && !row.sealed && !row.error
}

// A private row on an interrupted run must never enter a diagnosis or reviewer input.
export function publicResult(attempt: Attempt, row: Comparison, index: number) {
  const actual = attempt.comparisons?.[index]
  if (publicRow(row) && publicRow(actual) && sameCheck(actual, row)) return actual
}

// The same execution ID cannot authorize both a public trial and a sealed
// answer. Reject ambiguous IDs even when the development record appears first.
export function publicTrialExecutions(run: Run) {
  const hidden = new Set<string>()
  const seen = new Set<string>()
  const entries = run.executionHistory ?? []
  for (const item of entries) {
    if (seen.has(item.id)) hidden.add(item.id)
    seen.add(item.id)
  }
  function protect(row: Comparison, privateParent = false) {
    if (!row) return
    const restricted = privateParent || row.kind !== 'development' || !!row.seal || !!row.sealed
    if (restricted) for (const id of Object.values(row.executionIds ?? {})) hidden.add(id)
    for (const repeat of row.repetitions ?? []) protect(repeat, restricted)
  }
  for (const row of run.comparisons ?? []) protect(row)
  for (const round of run.rounds ?? []) for (const row of round.comparisons) protect(row)
  for (const attempt of run.attempts ?? []) for (const row of attempt.comparisons ?? []) protect(row)
  return entries.filter(item => !!item.id && item.scope === 'development' && item.revision === (run.conversation?.revision ?? 1) &&
    !hidden.has(item.id))
}

function submittedRow(item: Execution, publicCases: Comparison[], attempts: Attempt[]) {
  for (const [index, base] of publicCases.entries()) {
    if (!publicRow(base)) continue
    // Selected-side repeats are saved on the public row. Earlier candidates
    // live in the matching slot of each attempt. Never scan displaced slots.
    const rows = item.side === 'original' ? [base] : [base, ...attempts.map(a => a.comparisons?.[index])]
    for (const row of rows) {
      if (!publicRow(row)) continue
      for (const trial of [row, ...(row.repetitions ?? [])]) {
        if (trial?.executionIds?.[item.side] !== item.id) continue
        if (publicRow(trial) && sameCheck(row, base) && sameCheck(trial, base)) return trial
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
  if ((item.status !== 'completed' && item.status !== 'reused') || !publicTrialExecutions(run).includes(item) ||
      (item.side !== 'original' && item.side !== 'candidate') ||
      (item.receipt && (!item.receipt.complete || item.receipt.version !== item.version ||
        (item.status === 'completed' && item.receipt.attemptId !== item.id))) ||
      (run.executionEnvironment !== undefined && run.executionEnvironment !== item.environment)) return
  const row = submittedRow(item, publicCases, attempts)
  const submitted = row?.[item.side]
  if (!row || !submitted || digest(submitted) !== item.answerDigest) return
  const task = row.check.fileTask
  const profile = task?.environment
  if (!!profile !== !!submitted.environment || (profile && profile !== run.fileTask?.environment) ||
      profile !== submitted.environment?.id ||
      submitted.environment?.digest !== item.taskEnvironment ||
      (profile && (!item.taskEnvironment || run.taskEnvironments?.[profile] !== item.taskEnvironment))) return

  const manifest: TrialFileEntry[] = []
  const files: Record<string, Buffer> = {}
  function add(entry: TrialFileEntry, bytes: Buffer) {
    const binary = !!entry.binary || !isUtf8(bytes) || bytes.includes(0)
    const hash = entry.sha256 ?? sha256(bytes)
    manifest.push({ ...entry, sha256: hash, bytes: bytes.length, binary })
    files[entry.path] = bytes
  }
  const artifacts: string[] = []
  const missing: string[] = []
  let context: ReturnType<typeof trialContext>
  try {
    // taskInput validates the public delivery paths and encodings.
    if (taskInput(row.check) !== item.input) return
    for (const path of task ? deliveryPaths(task) : []) {
      if (!submitted.artifacts || !Object.hasOwn(submitted.artifacts, path)) {
        missing.push(path)
        continue
      }
      const value = submitted.artifacts[path]
      const encoding = task?.encodings?.[path]
      if (submittedFileIssue(submitted, path, encoding) ||
          (encoding && (submitted.artifactEncodings?.[path] !== encoding || !isBase64(value)))) return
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
  return { summary: { submitted, artifacts, missing, manifest, extraArtifactCount, context }, files, inputs: task?.inputs, encodings: task?.encodings }
}

export function publicTrialSubmission(
  run: Run, item: Execution,
  publicCases = (run.comparisons ?? []).filter(row => row.kind === 'development'),
  attempts = run.attempts ?? [],
): PublicTrialSubmission | undefined {
  return trialSnapshot(run, item, publicCases, attempts)?.summary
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
