import type { ResearchEvidence, Run } from '../contract.ts'
import { publicUrl } from './research-client.ts'
import { researchReceipt } from './research-evidence.ts'
import { researchFindings } from './research-findings.ts'

export type ResearchReceipt = Omit<NonNullable<ResearchEvidence['receipt']>, 'runId'> & {
  at: number
  sourceId: string
  evidenceId: string
  url: string
  title: string
  excerpt: string
  offset?: number
  length?: number
}

function preview(value: string, limit: number) {
  if (value.length <= limit) return value
  const head = value.slice(0, limit - 1)
  return (head.isWellFormed() ? head : head.slice(0, -1)) + '…'
}

// Keep the actual reader and commissioning role distinct. Saved sources,
// jobs and citations alone cannot establish who read a passage.
export async function researchReceipts(
  run: Pick<Run, 'id' | 'sources' | 'evidence'>,
  signal: AbortSignal,
  selected?: string,
): Promise<ResearchReceipt[]> {
  signal.throwIfAborted()
  const { id: runId, sources = [], evidence = [] } = run
  const { inspect } = researchFindings({ runId, signal, sources, evidence })
  const results: ResearchReceipt[] = []
  for (const item of evidence) {
    const receipt = researchReceipt(item, runId)
    // A Crossref abstract has no file. Use the evidence ID as the lookup
    // key without inventing a download ID. Computations are not web access.
    const { kind, at, id, offset, length, excerpt } = item
    if (kind === 'analysis') continue
    const sourceId = kind === 'abstract' ? id : item.sourceId
    if (
      !receipt ||
      typeof sourceId !== 'string' ||
      typeof id !== 'string' ||
      typeof item.title !== 'string' ||
      typeof excerpt !== 'string' ||
      (selected !== undefined && selected !== sourceId) ||
      sourceId.startsWith('ace-') ||
      id.startsWith('ace-') ||
      !Number.isSafeInteger(at)
    )
      continue
    if (at < 0 || at > Date.now()) continue
    let { url, title } = item
    if (kind !== 'abstract') {
      const file = sources.find((s) => s.id === sourceId)
      if (!file?.accessedAt || !Number.isSafeInteger(file.accessedAt) || file.accessedAt < 0) continue
      if (at < file.accessedAt || (kind === 'document' && at !== file.accessedAt)) continue
      if (
        kind === 'passage' &&
        !file.passages?.some((p) => p.offset === offset && p.length === length && p.excerpt === excerpt)
      )
        continue
      url = file.url
      title = file.title
    }
    if (!url) continue
    try {
      if (publicUrl(url).href !== url) continue
    } catch {
      continue
    }
    // Reuse citation checks, including both file digests and exact passage
    // replay. Never return the full text, raw tool output or internal paths.
    const checked = await inspect(id)
    if (checked.status !== 'available' || checked.evidence !== item) continue
    results.push({
      actor: receipt.actor,
      ...(receipt.delegatedBy && { delegatedBy: receipt.delegatedBy }),
      phase: receipt.phase,
      tool: receipt.tool,
      ...(receipt.cached && { cached: true }),
      status: receipt.status,
      at,
      sourceId,
      evidenceId: id,
      url,
      title: preview(title, 160),
      excerpt: preview(excerpt, 240),
      ...(kind === 'passage' && { offset, length }),
    })
  }
  return results
}
