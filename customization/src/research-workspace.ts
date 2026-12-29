import { ifFilesAvailable } from './run-files.ts'
import { isUtf8 } from 'node:buffer'
import { hash, randomUUID } from 'node:crypto'
import type { AnalysisOutput, DevelopmentFileSource, FileTask, ResearchEvidence, Run, Source } from '../contract.ts'
import type { AnalysisFile } from './analysis-tool.ts'
import { checkSessionDependencies, developmentFilesRevoked, type AuthorityRecords } from './controls.ts'
import { readSelectedOriginal, retainAnalysisFiles, SensitiveSource } from './research-files.ts'
import { researchSecret } from './research-privacy.ts'
import { selectedFile, selectedText } from './search-inputs.ts'

type Attachment = {
  source: DevelopmentFileSource
  task: Pick<FileTask, 'inputs' | 'encodings'>
  output?: true
  range?: [number, number]
}
export type ResearchInputs = {
  readAttachments?: (requested?: unknown[]) => Attachment[]
  canUseInputs?: (files: DevelopmentFileSource[]) => boolean
}
type Scope = {
  runId?: string
  idPrefix?: string
  sources?: Source[]
  evidence?: ResearchEvidence[]
  readAttachments?: ResearchInputs['readAttachments']
  canRead?: (item: ResearchEvidence) => boolean
}

export function researchInputs(run: Run, records?: AuthorityRecords) {
  const canUseInputs = (files: DevelopmentFileSource[]) => !developmentFilesRevoked(run, files, records)
  const readAttachments = (requested?: unknown[]) => {
    const inputs: Attachment[] = []
    function add(source: DevelopmentFileSource, task?: FileTask) {
      if (!task || !canUseInputs([source])) return
      inputs.push({ source, task })
      // Reopen an isolated calculation's exact file IDs without listing an
      // answer key or an excerpt as a second default trial input.
      if (!requested?.some(id => typeof id === 'string' && id.includes('input-search-'))) return
      const group = run.materialGroups?.find(g => g.id === source.groupId)
      if (group?.allowOutboundSearch) inputs.push({ source, task: { inputs: task.outputs, encodings: task.encodings }, output: true })
      for (const ref of group?.searchInputs ?? []) {
        if (ref.caseId !== source.caseId || !ref.file || (ref.field !== 'output' && !ref.range)) continue
        const raw = ifFilesAvailable(() => selectedFile(task, ref))
        const text = raw !== undefined && selectedText(raw, ref.range)
        if (typeof text === 'string') inputs.push({
          source, task: { inputs: { [ref.file]: text }, encodings: task.encodings }, range: ref.range,
          ...(ref.field === 'output' && { output: true }),
        })
      }
    }
    add({ groupId: 'development-inputs' }, run.fileTask)
    for (const { id, groupId, case: item } of run.developmentCases ?? []) {
      add({ groupId, caseId: id }, item.fileTask)
    }
    return inputs
  }
  return { readAttachments, canUseInputs, checkDependencies: (packages: string[]) => checkSessionDependencies(run, records, packages) }
}

export function inputSources(files: AnalysisFile[], root = false) {
  const sources: DevelopmentFileSource[] = root ? [{ groupId: 'development-inputs' }] : []
  for (const file of files) for (const ref of file.developmentFiles ?? []) {
    if (!sources.some(item => item.groupId === ref.groupId && item.caseId === ref.caseId)) sources.push(ref)
  }
  return sources.length ? { developmentFiles: sources } : {}
}

export function researchFilename(name: unknown): name is string {
  return typeof name === 'string' && name.isWellFormed() && Buffer.byteLength(name) < 4090 &&
    !/[\\:\p{Cc}\p{Cf}]/u.test(name) &&
    name.split('/').every(part => !!part.trim() && !part.startsWith('.') && Buffer.byteLength(part) <= 255 &&
      !researchSecret({ [part]: true }))
}

function binary(data: Buffer) {
  return data.includes(0) || !isUtf8(data)
}

// Keep binary payloads out of model context. The original bytes remain
// addressable by the same ID inside analyze_python, including for text files.
export const attachmentOffset = { type: 'integer', minimum: 0, description: 'UTF-8 字节位置，沿 nextOffset 继续。' }

export function attachmentPage(file: Pick<AnalysisFile, 'content' | 'encoding'>, offset: unknown = 0) {
  const data = Buffer.from(file.content, file.encoding)
  if (binary(data)) return { binary: true, read: '用 analyze_python 的 fileIds 读取原始字节。如无法计算，请说明未能核实。' }
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > data.length ||
      (data[offset] & 0xc0) === 0x80) return { error: '请使用有效 UTF-8 字节位置。' }
  const content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(data.subarray(offset, offset + 8192), { stream: true })
  const nextOffset = offset + Buffer.byteLength(content)
  return { content, contentEncoding: 'utf8', offset, ...(nextOffset < data.length && { nextOffset }) }
}

function readable(data: Buffer) {
  return !researchSecret(data.toString('utf8').replaceAll('\0', ''))
}

// An isolated researcher may see fewer attachments than its owner. Both
// must bind a selected input to the same version when an analysis is handed back.
export function* attachmentFiles(runId: string, attachments: Attachment[], idPrefix = '') {
  for (const { source, task, output, range } of attachments) {
    for (const name of Object.keys(task.inputs)) {
      if (!researchFilename(name)) continue
      const inline = ifFilesAvailable(() => task.inputs[name])
      if (inline === undefined) continue
      const encoding = task.encodings?.[name]
      const data = Buffer.from(inline, encoding)
      if (!readable(data)) continue
      const sha256 = hash('sha256', data)
      const scope = { ...(output && { output }), ...(range && { range }) }
      const key = JSON.stringify([runId, source.groupId, source.caseId, name, encoding, sha256,
        ...(output || range ? [scope] : [])])
      const id = idPrefix + (output || range ? 'input-search-' : 'input-') + hash('sha256', key)
      yield { id, name, bytes: data.length, sha256, encoding, inline, developmentFiles: [source], origin: 'attachment' as const, ...scope }
    }
  }
}

// This is a model-facing projection only. Trial execution and computation
// always use the original task. Never issue an ID for an unavailable file.
export function describeTaskInputs(runId: string, task: FileTask, source: DevelopmentFileSource) {
  const describe = (files: Record<string, string>) => Object.fromEntries(Object.keys(files).map(name => [
    name, ifFilesAvailable(() => files[name]) ?? { unavailable: true, reason: '原件缺失或校验失败，不能作为空文件使用。' },
  ]))
  const inputs: Record<string, unknown> = describe(task.inputs)
  if (task.encodings) {
    for (const { inline: _, ...file } of attachmentFiles(runId, [{ task, source }])) {
      if (file.encoding !== 'base64') continue
      inputs[file.name] = { ...file, read: '用 analyze_python 的 fileIds 读取原始字节。如无法计算，请说明未能核实。' }
    }
  }
  return { ...task, inputs, outputs: describe(task.outputs) }
}

export async function preserveOutputs(
  runId: string, idPrefix: string, stdout: string, saveAs: string | undefined,
  named: string[], contents: Buffer[], signal: AbortSignal, permitted: () => boolean,
) {
  function output(name: string, data: Buffer): AnalysisOutput {
    if (!readable(data)) throw new SensitiveSource()
    return {
      id: idPrefix + randomUUID(), name, bytes: data.length, sha256: hash('sha256', data),
      ...(binary(data) && { encoding: 'base64' }),
    }
  }
  const files = named.map((name, i) => ({ output: output(name, contents[i]), data: contents[i] }))
  const outputs = files.map(f => f.output)
  // The evidence excerpt already retains the complete stdout, including any BOM.
  if (saveAs) outputs.unshift({ ...output(saveAs, Buffer.from(stdout)), stdout: true })
  if (files.length) await retainAnalysisFiles(runId, files, signal, permitted)
  return outputs
}

// Identifiers belong to the original source, computation or task revision.
// Same content from two different origins never grants access to either one.
export function researchWorkspace(scope: Scope) {
  type Entry = Omit<AnalysisOutput, 'stdout'> & {
    origin: 'attachment' | 'download' | 'analysis'
    developmentFiles?: DevelopmentFileSource[]
    pluginFiles?: ResearchEvidence['pluginFiles']
    evidenceId?: string
    inline?: string
  }
  function* entries(ids?: unknown[]): Generator<Entry> {
    const { runId, evidence = [], sources = [] } = scope
    if (!runId) return
    // Selecting a download or a calculation does not require attachment
    // contents, including the bytes otherwise needed to derive their IDs.
    if (!ids || ids.some(id => typeof id === 'string' && id.startsWith((scope.idPrefix ?? '') + 'input-')))
      yield* attachmentFiles(runId, scope.readAttachments?.(ids) ?? [], scope.idPrefix)
    for (const source of sources) {
      const { id, filename: name, bytes, sha256 } = source
      if (!id || !researchFilename(name) || bytes === undefined || !sha256) continue
      const document = evidence.find(e => e.kind === 'document' && e.sourceId === id)
      if (document && scope.canRead && !scope.canRead(document)) continue
      yield { id, name, bytes, sha256, origin: 'download', evidenceId: document?.id }
    }
    for (const item of evidence) {
      if (item.kind !== 'analysis' || !item.outputs?.length || researchSecret(item)) continue
      if (scope.canRead ? !scope.canRead(item) : item.developmentFiles?.length || item.pluginFiles?.length) continue
      for (const { stdout, ...out } of item.outputs) {
        if (!researchFilename(out.name)) continue
        yield { ...out, origin: 'analysis', evidenceId: item.id, developmentFiles: item.developmentFiles,
          ...(item.pluginFiles?.length && { pluginFiles: item.pluginFiles }),
          ...(stdout && { inline: item.excerpt }) }
      }
    }
  }
  function select(ids: unknown) {
    if (!Array.isArray(ids)) return
    if (!ids.length) return []
    const available = new Map(Array.from(entries(ids), e => [e.id, e]))
    const selected: AnalysisFile[] = []
    const names = new Set<string>()
    for (const id of ids) {
      const entry = available.get(id)
      if (!entry || names.has(entry.name)) return
      names.add(entry.name)
      const { inline, ...info } = entry
      try {
        const data = inline === undefined ? readSelectedOriginal(scope.runId!, info) : Buffer.from(inline, info.encoding)
        if (inline !== undefined && (data.length !== info.bytes || hash('sha256', data) !== info.sha256)) return
        if (!readable(data)) return
        const encoding = info.encoding ?? (binary(data) ? 'base64' : undefined)
        selected.push({ ...info, content: data.toString(encoding), encoding })
      } catch {
        return
      }
    }
    return selected
  }
  function list(ids?: string[]) {
    const selected = ids && new Set(ids)
    return Array.from(entries(ids), ({ inline: _, ...entry }) => entry).filter(e => !selected || selected.has(e.id))
  }
  return { select, list }
}
