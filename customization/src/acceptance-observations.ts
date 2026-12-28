import { randomUUID } from 'node:crypto'
import { currentActivity } from './activity.ts'
import type { ResearchEvidence } from '../contract.ts'
import type { AcceptanceProof, AcceptanceSpace } from './acceptance-contract.ts'

// Reuse only an identical observation after rechecking its source. Comparing
// the saved redacted JSON also works on resume and requires no digest index.
// A second sandbox invocation is a separate measurement even if it agrees.
export function recordProof(
  space: AcceptanceSpace,
  observation: Omit<AcceptanceProof, 'id' | 'at' | 'detail'>,
  detail: string,
  onCreate: () => void,
  prefix = '',
): AcceptanceProof {
  const { kind, status, summary, comparison, conditionIds } = observation
  if (status === 'uncertain') {
    const saved = space.proofs.find(
      (p) =>
        p.kind === kind &&
        p.status === status &&
        p.authorActivity === observation.authorActivity &&
        p.comparison === comparison &&
        p.summary === summary &&
        p.conditionIds.length === conditionIds.length &&
        conditionIds.every((id) => p.conditionIds.includes(id)) &&
        p.detail === detail,
    )
    if (saved) {
      const { detail: _, operationId: _operation, ...proof } = saved
      return proof
    }
  }
  const proof = { ...observation, id: prefix + randomUUID(), at: Date.now() }
  const operationId = currentActivity()?.operationId
  space.proofs.push({ ...proof, detail, ...(operationId && { operationId }) })
  space.updatedAt = proof.at
  onCreate()
  return proof
}

export const previewBytes = 1024

// The original files, digests and exact cited range remain in the run's
// research records. The evaluator can page the text by absolute byte offset.
export function evidencePreview(checked: Record<string, unknown>) {
  const item = checked.evidence as ResearchEvidence | undefined
  if (item?.kind !== 'document' && item?.kind !== 'passage') return checked
  const { sha256: _hash, receipt: _receipt, excerpt, ...evidence } = item
  const { status, scope, changed, notice, researchFindings } = checked
  const originals = checked.originals as { accessedAt?: number }[]
  const value = typeof checked.text === 'string' ? checked.text : excerpt
  const bytes = Buffer.from(value)
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, previewBytes), {
    stream: true,
  })
  const clipped = text.length < value.length
  return {
    status,
    scope,
    changed,
    notice,
    ...(Array.isArray(researchFindings) && { researchFindings }),
    accessedAt: originals[0]?.accessedAt,
    ...(item.kind === 'document'
      ? { evidence: { ...evidence, excerpt: text, ...(clipped && { excerptTruncated: true }) } }
      : { evidence, text, ...(clipped && { nextOffset: item.offset! + Buffer.byteLength(text) }) }),
  }
}
