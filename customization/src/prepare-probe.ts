import type { Run } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import type { EvaluationFile } from './acceptance-resources-contract.ts'
import { developmentFilesRevoked, type AuthorityRecords } from './controls.ts'
import { checkReferenceFiles } from './evaluation/library.ts'
import { privateContent } from './planner-data.ts'
import { flattenProbeFiles, probeRequest } from './probe-request.ts'
import { researchSecret } from './research-privacy.ts'
import { researchReference } from './research-review.ts'
import { bindTrialMaterials } from './trial-materials.ts'
import {
  CheckIssue, previewDirectComparison, delegatedProbeInput, parseDirectProvenance,
  parseDirectStringArray, type DirectTrialSpec,
} from './trials.ts'

type Options = {
  fallback: 'delegate' | 'observe' | 'reject'
  read: (id: string) => EvaluationFile | undefined
  records?: AuthorityRecords
  apiKey?: string
  signal?: AbortSignal
  authorize?: () => void
  // Only independent acceptance can resolve its registered evaluation scripts
  // and reference output receipts. These are never taken from tool arguments.
  acceptance?: { space: AcceptanceSpace; scoring: (raw: unknown) => unknown }
  task?: Pick<DirectTrialSpec,
    'purpose' | 'label' | 'requirements' | 'candidateOnly' | 'originalOnly' |
    'reviewExchangeId'>
}

function provenanceOf(raw: Record<string, unknown>, reviewer: boolean) {
  const provenance = parseDirectProvenance(raw.provenance)
  if (!reviewer) return provenance
  const shorthand = parseDirectProvenance({ source: raw.source, url: raw.url, note: raw.provenanceNote })
  if (!shorthand) return provenance
  if (provenance && Object.entries(shorthand).some(([key, value]) =>
    key in provenance && provenance[key as keyof typeof provenance] !== value))
    throw new CheckIssue('来源与 provenance 中的记录冲突，请明确本次试验的来源。')
  return { ...provenance, ...shorthand }
}

// Resolve the submitting workspace before routing. The preview and any later
// scoring pass use the same DirectTrialSpec, never a re-read of the tool call.
export async function prepareProbe(run: Run, args: Record<string, unknown>, options: Options) {
  const { acceptance, task, records, signal, authorize } = options
  signal?.throwIfAborted()
  authorize?.()
  const { raw, metadata } = bindTrialMaterials(flattenProbeFiles(args), options.read)
  const scoring = acceptance ? acceptance.scoring(raw.scoring) : raw.scoring
  const resolved = { ...raw, scoring, ...metadata }
  if (privateContent(resolved, options.apiKey) || researchSecret(resolved))
    throw new CheckIssue('请移除凭据或受保护的敏感内容后再提交探测输入。')
  const parsed = probeRequest(run, resolved, options.fallback, !!acceptance)
  const { mode } = parsed
  const fields = { ...parsed.fields, ...metadata }
  if (raw.reviewDraft !== undefined && (typeof raw.reviewDraft !== 'boolean' || (raw.reviewDraft && mode !== 'delegated')))
    throw new CheckIssue('reviewDraft 仅可在委托生成题目时启用。')
  const { prompt } = raw
  if (prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim() || !prompt.isWellFormed()))
    throw new CheckIssue('请提供完整的日常输入 prompt。')
  if (!prompt && (fields.inputs || fields.service || fields.deliverables ||
      fields.outputMode || fields.presenceOnly || fields.reply))
    throw new CheckIssue('提供输入文件、服务、交付约定或判据时请同时提供 prompt。')
  if (acceptance && prompt && args.outputFileIds !== undefined)
    checkReferenceFiles(acceptance.space, args.outputFileIds, prompt, fields.inputs ?? {})

  const reviewer = task?.reviewExchangeId !== undefined
  const provenance = provenanceOf(raw, reviewer)
  const conditions = parseDirectStringArray(raw.conditions, 'conditions')
  const doubts = parseDirectStringArray(raw.doubts, 'doubts')
  const { trialMaterials } = metadata
  const context = {
    ...(trialMaterials && { trialMaterials }),
    ...(provenance && { provenance }),
    ...(conditions?.length && { conditions }),
    ...(doubts?.length && { doubts }),
  }
  // For a delegated draft the task writer resolves its own permitted library.
  const { evidenceIds, files } = trialMaterials ?? {}
  if (mode !== 'delegated' && (evidenceIds?.length || files?.some(f => f.use === 'input' && f.evidenceId))) {
    await researchReference(run, signal ?? new AbortController().signal, !!acceptance, evidenceIds, undefined, records, files)
    signal?.throwIfAborted()
    authorize?.()
  }
  if (files?.some(file => developmentFilesRevoked(run, file.developmentFiles, records)))
    throw new CheckIssue('工作区文件不可用，请核对文件编号及授权。')
  if (mode === 'delegated') {
    const input = prompt ? delegatedProbeInput(run, prompt, fields) : undefined
    return { mode, raw, fields, context, input } as const
  }
  if (!prompt) throw new CheckIssue('提供判据或仅观察时请给出完整的日常输入 prompt。')
  const spec: DirectTrialSpec = {
    ...fields, ...context, prompt,
    ...(typeof raw.purpose === 'string' && raw.purpose.trim() && { purpose: raw.purpose.trim() }),
    ...(acceptance && { kind: 'validation', source: 'agent' }),
    ...(reviewer && { source: 'reviewer' }),
    ...task,
  }
  const preview = previewDirectComparison(run, spec, parsed)
  return { mode, raw, fields, context, spec, preview } as const
}
