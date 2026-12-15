import { createHash, randomUUID } from 'node:crypto'
import type { ResearchEvidence, Source } from '../contract.ts'
import type { AgentTool } from './planner.ts'
import { researchSecret } from './research-privacy.ts'

export type AnalysisEvidence = ResearchEvidence & { fileIds?: string[] }
type Options = {
  idPrefix?: string
  sources?: Source[]
  evidence?: AnalysisEvidence[]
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
  exactOutput: boolean,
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
      if (value.ok !== true || typeof value.stdout !== 'string' || !value.stdout.trim()) return
      return {
        kind: 'analysis',
        title: 'Python 计算结果',
        // An exact acceptance file may depend on a BOM, spaces or final newline.
        excerpt: exactOutput ? value.stdout : value.stdout.trim(),
        ...(!researchSecret(args.code) && { code: String(args.code) }),
        sourceIds: sources.flatMap((s) => (s.id ? [s.id] : [])),
        ...(Array.isArray(args.fileIds) && args.fileIds.length && { fileIds: [...args.fileIds] }),
        sha256: createHash('sha256').update(String(args.code)).digest('hex'),
      }
  }
}

export function plannerReceipt(item: ResearchEvidence, runId: string) {
  const { receipt, kind } = item
  if (
    receipt?.runId !== runId ||
    receipt.actor !== 'planner' ||
    receipt.phase !== 'agent' ||
    receipt.status !== 'succeeded'
  )
    return
  if (kind === 'document' && receipt.tool === 'download_source') return receipt
  if (kind === 'passage' && receipt.tool === 'read_source') return receipt
}

// Run identity and action provenance belong to the host. Tools return the
// citation fields without modifying the saved evidence used for verification.
export function modelEvidence({ receipt: _, ...citation }: AnalysisEvidence) {
  return citation
}

export function researchEvidence(input: Options, plannerRunId?: string) {
  const records = [...(input.evidence ?? [])]
  function record(
    name: string,
    args: Record<string, unknown>,
    value: unknown,
    sources: Source[],
    exactOutput = false,
  ) {
    if (researchSecret(value)) return { error: '研究结果包含敏感字段，已拦截。' }
    if (!value || typeof value !== 'object' || 'error' in value) return value
    const entry = describe(name, args, value as Record<string, unknown>, sources, exactOutput)
    if (!entry) return value
    // A network download always creates a new source ID. A cached result
    // already belongs to the snapshot taken before this call, even on resume.
    const accessedAt = entry.kind === 'document' ? (value as Source).accessedAt : undefined
    const downloaded = accessedAt !== undefined && !sources.some((s) => s.id === entry.sourceId)
    if (plannerRunId && (downloaded || entry.kind === 'passage')) {
      entry.receipt = {
        runId: plannerRunId,
        actor: 'planner',
        phase: 'agent',
        tool: downloaded ? 'download_source' : 'read_source',
        status: 'succeeded',
      }
    }
    let item = records.find(
      (r) =>
        // Re-reading a legacy passage can establish a new action. Never
        // attach it retroactively to an older citation or timestamp.
        r.kind === entry.kind &&
        (!entry.receipt || plannerReceipt(r, entry.receipt.runId)) &&
        r.title === entry.title &&
        r.url === entry.url &&
        r.sourceId === entry.sourceId &&
        r.offset === entry.offset &&
        r.length === entry.length &&
        r.sha256 === entry.sha256 &&
        r.excerpt === entry.excerpt &&
        JSON.stringify(r.fileIds) === JSON.stringify(entry.fileIds) &&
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
      records.push(item)
      input.onEvidence?.({ ...item })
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
      const selected = records.filter((r) => (id === undefined || r.id === id) && !researchSecret(r))
      return { evidence: selected.map(modelEvidence) }
    },
  }
  return { list, record, records }
}
