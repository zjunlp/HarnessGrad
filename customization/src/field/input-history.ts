import type { Comparison, FileTask, Run } from '../../contract.ts'
import { caseKey, matchesPrior } from '../records.ts'
import { digest, taskInput } from '../execution.ts'
import { inputDigest } from '../file-content.ts'
import { deferredFileHash } from '../file-values.ts'
import { ifFilesAvailable } from '../run-files.ts'
import type { FileReuse } from './types.ts'

export function inputParts(files?: FileTask) {
  return Object.entries(files?.inputs ?? {}).map(([name, body]) =>
    [name, inputDigest(body, files?.encodings?.[name])] as const)
}

export function inputMaterials(files?: FileTask) {
  const parts = inputParts(files).map(([, id]) => id)
  return parts.length ? parts.sort().join('') : undefined
}

// Match a missing original against the stored value's digest without
// restoring or handing its contents to any reader.
export function storedInputKeys(files: FileTask, path: string) {
  const bytes = Buffer.from(files.inputs[path], files.encodings?.[path] ?? 'utf8')
  const text = bytes.toString('utf8')
  return ['base64:' + digest(bytes.toString('base64')),
    ...(Buffer.from(text).equals(bytes) ? ['utf8:' + digest(text)] : [])]
}

type Prior = 'development' | 'review'

// Whole-set identities and individual file identities serve different
// questions. The latter survive adding, dropping and renaming attachments.
export class PriorMaterials<T extends FileReuse = Prior> extends Map<string, T> {
  private inputs = new Map<string, T>()
  private unavailable = new Map<string, T>()

  remember(files: FileTask | undefined, source: T | Record<string, T>) {
    const remember = (index: Map<string, T>, id: string, from: T) => {
      if (from === 'development' || !index.has(id)) index.set(id, from)
    }
    if (!files) return
    const names = Object.keys(files.inputs)
    const parts: string[] = []
    for (const name of names) {
      const from = typeof source === 'string' ? source : Object.hasOwn(source, name) && source[name]
      if (!from) continue
      const encoding = files.encodings?.[name]
      const id = ifFilesAvailable(() => inputDigest(files.inputs[name], encoding))
      if (id) {
        parts.push(id)
        remember(this.inputs, id, from)
      } else {
        // Loss of an old body does not erase an exposure. Its persisted key
        // identifies the exact encoded string, never permission to read it.
        const hash = deferredFileHash(files.inputs, name)
        if (hash) remember(this.unavailable, (encoding ?? 'utf8') + ':' + hash, from)
      }
    }
    if (typeof source === 'string' && parts.length && parts.length === names.length) remember(this, parts.sort().join(''), source)
  }

  priorInputs(files: FileTask) {
    return inputParts(files).flatMap(([path, part]) => {
      let from = this.inputs.get(part)
      if (from !== 'development' && this.unavailable.size) {
        const matches = storedInputKeys(files, path).map(key => this.unavailable.get(key))
        from = matches.find(source => source === 'development') ?? matches.find(Boolean) ?? from
      }
      return from ? [[path, from] as const] : []
    })
  }
}

export function fileHistory(run: Run) {
  const known = new PriorMaterials<FileReuse>()
  function collect(rows: readonly Comparison[] | undefined) {
    for (const row of rows ?? []) {
      if (row.priorInputUse) known.remember(row.check.fileTask, row.priorInputUse)
      if (row.priorFileUse) known.remember(row.check.fileTask, row.priorFileUse)
      if (row.kind === 'development') known.remember(row.check.fileTask, 'development')
      else if (row.source === 'history' || row.review?.status === 'overlap')
        known.remember(row.check.fileTask, 'review')
    }
  }
  known.remember(run.fileTask, 'development')
  const exposed = new Set(run.developmentInputIds)
  for (const entry of run.developmentCases ?? []) {
    if (exposed.has(entry.id)) known.remember(entry.case.fileTask, 'development')
  }
  for (const attempt of run.attempts ?? []) collect(attempt.comparisons)
  collect(run.publicObservations)
  collect(run.unmeasuredProbes)
  collect(run.comparisons)
  return {
    reusedInputs(files?: FileTask) {
      return new Map(files && known.priorInputs(files))
    },
    previous(files?: FileTask) {
      const id = inputMaterials(files)
      return id ? known.get(id) : undefined
    },
    tested(files?: FileTask) { known.remember(files, 'reserved') },
  }
}

// Include inputs seen in development and prior reviews even when absent from the final roster.
export function exposedInputs(run: Partial<Run>) {
  const publicRows = [
    ...(run.comparisons ?? []).filter(row => row.kind !== 'validation' || row.source === 'history' ||
      row.review?.status === 'overlap'),
    ...(run.unmeasuredProbes ?? []), ...(run.publicObservations ?? []),
    ...(run.attempts ?? []).flatMap(attempt => attempt.comparisons ?? []),
  ]
  const observed = new Set<string | undefined>()
  const cases = new Set<string>()
  const unavailable: { prompt: string; files: FileTask }[] = []
  function remember(prompt: string, files?: FileTask) {
    const key = ifFilesAvailable(() => caseKey(prompt, files))
    if (key !== undefined) cases.add(key)
    else if (files) unavailable.push({ prompt, files })
  }
  // File exposure survives an unavailable historical body via fileHistory.
  // Keep recorded input identities even when they can no longer be rebuilt.
  const tickets = new Map(run.executionHistory?.map(item => [item.id, item.input]))
  for (const row of publicRows) {
    remember(row.check.prompt, row.check.fileTask)
    const input = ifFilesAvailable(() => taskInput(row.check))
    if (input) observed.add(input)
    else for (const id of Object.values(row.executionIds ?? {})) observed.add(tickets.get(id))
  }
  if (run.trial || run.fileTask) remember(run.trial ?? '', run.fileTask)
  for (const entry of run.developmentCases ?? [])
    if (run.developmentInputIds?.includes(entry.id)) remember(entry.case.prompt, entry.case.fileTask)
  return ({ check }: Comparison, input: string) => {
    if (observed.has(input)) return true
    const key = caseKey(check.prompt, check.fileTask)
    return cases.has(key) || unavailable.some(old =>
      old.prompt === check.prompt && matchesPrior(key, check.prompt, check.fileTask, old.files))
  }
}
