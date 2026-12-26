import type { ResearchEvidence, Run } from '../contract.ts'
import { publicUrl } from './research-client.ts'
import { plannerReceipt } from './research-evidence.ts'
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

// Only actions witnessed by the authoring session qualify. Saved sources,
// jobs, citations and the reviewer's own research cannot establish an action.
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
    const receipt = plannerReceipt(item, runId)
    const { kind, at, id, sourceId, offset, length, excerpt } = item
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
    const file = sources.find((s) => s.id === sourceId)
    if (!file?.accessedAt || !Number.isSafeInteger(file.accessedAt) || file.accessedAt < 0) continue
    if (at < file.accessedAt || at > Date.now()) continue
    if (kind === 'document' && at !== file.accessedAt) continue
    if (
      kind === 'passage' &&
      !file.passages?.some((p) => p.offset === offset && p.length === length && p.excerpt === excerpt)
    )
      continue

    const { url, title } = file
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
      phase: receipt.phase,
      tool: receipt.tool,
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
