import { createHash, randomUUID } from 'node:crypto'
import type { AnalysisInputs, ResearchEvidence, Source } from '../contract.ts'
import type { AgentTool } from './planner.ts'
import { researchSecret } from './research-privacy.ts'
import { bindReceipt } from './tool-operations.ts'

export type AnalysisEvidence = ResearchEvidence

// A workspace can also receive items from another research session. Keep its
// live log, and support hosts whose callback only persists or reports the item.
export function saveResearchItem<T>(log: T[], item: T, save?: (item: T) => void) {
  const before = log.length
  save?.(item)
  if (log.length === before) log.push(item)
}

type Options = {
  actor?: 'planner' | 'reviewer'
  delegatedBy?: 'planner' | 'reviewer'
  idPrefix?: string
  sources?: Source[]
  evidence?: AnalysisEvidence[]
  canRead?: (item: AnalysisEvidence) => boolean
  onEvidence?: (entry: AnalysisEvidence) => void
}
type Entry = Omit<AnalysisEvidence, 'at' | 'id'>

export function firstSentence(text: string) {
  return (
    new Intl.Segmenter(undefined, { granularity: 'sentence' })
      .segment(text.trim())
      [Symbol.iterator]()
      .next()
      .value?.segment.trim() ?? ''
  )
}

function describe(
  name: string,
  args: Record<string, unknown>,
  value: Record<string, unknown>,
  sources: Source[],
): Entry | undefined {
  switch (name) {
    case 'fetch_source':
      return {
        kind: 'abstract',
        title: String(value.title),
        url: String(value.url),
        excerpt: String(value.excerpt),
      }
    case 'download_source':
      return {
        kind: 'document',
        sourceId: String(value.id),
        title: String(value.title),
        url: String(value.url),
        excerpt: String(value.excerpt),
        sha256: value.sha256 as string,
      }
    case 'read_source': {
      const source = sources.find((s) => s.id === value.id)
      if (!source || !value.text || typeof value.text !== 'string') return
      const offset = Number(value.offset)
      const length = Buffer.byteLength(value.text)
      const excerpt = firstSentence(value.text)
      return {
        kind: 'passage',
        title: source.title,
        sourceId: source.id,
        url: source.url,
        offset,
        length,
        excerpt,
        sha256: source.textSha256,
      }
    }
    case 'analyze_python':
      if (value.ok !== true || typeof value.stdout !== 'string' || (!value.stdout.trim() && !value.files)) return
      return {
        kind: 'analysis',
        title: 'Python 计算结果',
        // An exact acceptance file may depend on a BOM, spaces or final newline.
        excerpt: value.stdout,
        ...(Array.isArray(value.files) && { outputs: value.files as AnalysisEvidence['outputs'] }),
        ...(!!value.packages && { packages: value.packages as AnalysisEvidence['packages'] }),
        ...(!researchSecret(args.code) && { code: String(args.code) }),
        ...(value.analysisInputs as AnalysisInputs),
        sha256: createHash('sha256').update(String(args.code)).digest('hex'),
      }
  }
}

const receiptTool = {
  abstract: 'fetch_source',
  document: 'download_source',
  passage: 'read_source',
  analysis: 'analyze_python',
} as const

export function researchReceipt(item: ResearchEvidence, runId: string) {
  const { receipt, kind } = item
  if (
    receipt?.runId !== runId ||
    !(receipt.actor === 'researcher'
      ? receipt.delegatedBy === 'planner' || receipt.delegatedBy === 'reviewer'
      : (receipt.actor === 'planner' || receipt.actor === 'reviewer') && !receipt.delegatedBy) ||
    receipt.phase !== ((receipt.delegatedBy ?? receipt.actor) === 'reviewer' ? 'review' : 'agent') ||
    receipt.status !== 'succeeded' ||
    (receipt.cached !== undefined && (receipt.cached !== true || kind !== 'abstract'))
  )
    return
  if (Object.hasOwn(receiptTool, kind) && receiptTool[kind] === receipt.tool) return receipt
}

// Run identity and action provenance belong to the host. Tools return the
// citation fields without modifying the saved evidence used for verification.
export function modelEvidence({ receipt: _, ...citation }: AnalysisEvidence) {
  return citation
}

export function researchEvidence(input: Options, ownerRunId?: string) {
  const records = input.evidence ?? []
  const { actor = 'planner', delegatedBy } = input
  function record(
    name: string,
    args: Record<string, unknown>,
    value: unknown,
    sources: Source[],
  ) {
    if (researchSecret(value))
      return bindReceipt({ error: '研究结果含疑似凭据或受保护字段，已拦截。请核对已保存记录或换用其他来源。' }, value)
    if (!value || typeof value !== 'object' || 'error' in value) return value
    const entry = describe(name, args, value as Record<string, unknown>, sources)
    if (!entry) return value
    // A network download always creates a new source ID. A cached result
    // already belongs to the snapshot taken before this call, even on resume.
    const accessedAt = entry.kind === 'document' ? (value as Source).accessedAt : undefined
    const downloaded = accessedAt !== undefined && !sources.some((s) => s.id === entry.sourceId)
    // fetch_source returns the retained record on a cache hit, and a new
    // object on an actual fetch even when its contents have not changed.
    const cached = entry.kind === 'abstract' && sources.includes(value as Source)
    if (ownerRunId && (downloaded || entry.kind !== 'document')) {
      entry.receipt = {
        runId: ownerRunId,
        actor: delegatedBy ? 'researcher' : actor,
        ...(delegatedBy && { delegatedBy }),
        phase: (delegatedBy ?? actor) === 'reviewer' ? 'review' : 'agent',
        tool: receiptTool[entry.kind],
        ...(cached && { cached: true }),
        status: 'succeeded',
      }
    }
    let item = records.find(
      (r) =>
        r.kind === entry.kind &&
        (!entry.receipt || ((entry.kind !== 'abstract' || cached) &&
          researchReceipt(r, entry.receipt.runId)?.actor === entry.receipt.actor &&
          r.receipt?.delegatedBy === entry.receipt.delegatedBy &&
          r.receipt?.cached === entry.receipt.cached)) &&
        r.title === entry.title &&
        r.url === entry.url &&
        r.sourceId === entry.sourceId &&
        r.offset === entry.offset &&
        r.length === entry.length &&
        r.sha256 === entry.sha256 &&
        r.excerpt === entry.excerpt &&
        !entry.outputs && !r.outputs &&
        r.packages?.sha256 === entry.packages?.sha256 &&
        JSON.stringify(r.materials) === JSON.stringify(entry.materials) &&
        JSON.stringify(r.fileIds) === JSON.stringify(entry.fileIds) &&
        JSON.stringify(r.pluginFiles) === JSON.stringify(entry.pluginFiles) &&
        JSON.stringify(r.sourceIds) === JSON.stringify(entry.sourceIds),
    )
    if (!item) {
      const at = downloaded && entry.receipt ? accessedAt : Date.now()
      item = { id: (input.idPrefix ?? '') + randomUUID(), at, ...entry }
      if (entry.kind === 'passage') {
        const source = sources.find((s) => s.id === entry.sourceId)
        if (
          source &&
          !source.passages?.some((p) => p.offset === entry.offset && p.length === entry.length)
        )
          (source.passages ??= []).push({
            offset: entry.offset!,
            length: entry.length!,
            excerpt: entry.excerpt,
          })
      }
      saveResearchItem(records, item, input.onEvidence)
    }
    if (item.outputs) {
      const files = item.outputs.map(file => ({ ...file, evidenceId: item!.id }))
      return { ...value, evidenceId: item.id, files, ...(files[0].stdout && { file: files[0] }) }
    }
    return { ...value, evidenceId: item.id }
  }
  const list: AgentTool = {
    name: 'list_evidence',
    description:
      '列出本次运行保存的摘要、下载原件、读取片段和成功计算。引用前用 check_evidence 核对材料。区分摘要与全文。分析记录的 sha256 是代码哈希，sourceIds 是当时挂载的资料，不表示全部用过。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: '可选证据编号。' } },
    },
    async execute({ id }) {
      const selected = records.filter((r) => (id === undefined || r.id === id) && !researchSecret(r) && (!input.canRead || input.canRead(r)))
      return { evidence: selected.map(modelEvidence) }
    },
  }
  return { list, record, records }
}
