import type { Check, FileTask, Run } from '../contract.ts'
import type { AuthorityRecords } from './controls.ts'
import type { EvaluationFile } from './acceptance-resources-contract.ts'
import { submittedFiles } from './file-probes.ts'
import { SubmissionIssue } from './planner.ts'
import { evidenceIds, evidenceSelection, researchReference } from './research-review.ts'
import { criterionEvidenceSchema, readCriterionEvidence } from './trial-citations.ts'

const ids = { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true }
export const trialFileSelection = {
  criterionEvidence: criterionEvidenceSchema,
  inputFileIds: { ...ids, description: '选取本工作区的文件作为输入，保留原文件名与字节。' },
  outputFileIds: { ...ids, description: '选取本工作区的文件作为隐藏参考，按名称核对交付。' },
  expectedFileId: { type: 'string', minLength: 1, description: '选取本工作区的文本文件作为正文期望，不能与 expected 同时提供。' },
}

export const gradingMaterialSelection = {
  outputFileIds: trialFileSelection.outputFileIds, expectedFileId: trialFileSelection.expectedFileId,
  evidenceIds: evidenceSelection, criterionEvidence: criterionEvidenceSchema,
}

type Materials = NonNullable<Check['trialMaterials']>

// Resolve references before deciding whether the author supplied a grader.
// Record the selected sources separately from the files visible to the actor.
export function bindTrialMaterials(
  args: Record<string, unknown>,
  read: (id: string) => EvaluationFile | undefined,
) {
  const { inputFileIds, outputFileIds, expectedFileId, evidenceIds: evidence, criterionEvidence: refs, ...raw } = args
  const ids = evidenceIds(evidence)
  const criterionEvidence = readCriterionEvidence(refs)
  if (criterionEvidence && args.observeOnly) throw new SubmissionIssue('纯观察没有判项，可在补判时再提交判项引用。')
  const files: NonNullable<Materials['files']> = []
  const encodings: NonNullable<FileTask['encodings']> = {}
  function select(id: unknown, use: NonNullable<Materials['files']>[number]['use']) {
    if (typeof id !== 'string' || !id.trim()) throw new SubmissionIssue('请提供本工作区有效的文件编号。')
    const f = read(id)
    if (!f || f.id !== id) throw new SubmissionIssue('工作区文件不可用，请核对文件编号及授权。')
    if (f.referenceId && use !== 'output') throw new SubmissionIssue('参考实现的结果只能作为本题的 outputFileIds。')
    if (use === 'expected' && f.encoding) throw new SubmissionIssue('expectedFileId 只接受文本文件。')
    if (f.encoding) encodings[f.name] = f.encoding
    files.push({ id, name: f.name, use, ...(f.evidenceId && { evidenceId: f.evidenceId }),
      ...(f.developmentFiles?.length && { developmentFiles: f.developmentFiles }) })
    return f
  }
  for (const [use, selected] of [['input', inputFileIds], ['output', outputFileIds]] as const) {
    if (selected === undefined) continue
    if (!Array.isArray(selected)) throw new SubmissionIssue(use + 'FileIds 请提交工作区文件编号数组。')
    if (!selected.length) continue
    const key = use === 'input' ? 'inputs' : 'outputs'
    const inline = raw[key]
    const entries = new Map(Object.entries(inline === undefined ? {} : submittedFiles(inline, Object.keys(inline ?? {}))))
    for (const id of selected) {
      const f = select(id, use)
      if (Object.hasOwn(inline ?? {}, f.name)) throw new SubmissionIssue(use + 'FileIds 与内联文件重复。')
      if (entries.has(f.name)) throw new SubmissionIssue(use + 'FileIds 同名文件只能选择一个版本。')
      entries.set(f.name, f.content)
    }
    raw[key] = Object.fromEntries(entries)
  }
  if (expectedFileId !== undefined) {
    if (raw.expected !== undefined) throw new SubmissionIssue('expected 与 expectedFileId 不能同时提供。')
    raw.expected = select(expectedFileId, 'expected').content
  }
  const metadata: Pick<Check, 'trialMaterials'> & Pick<FileTask, 'encodings'> = {}
  if (Object.keys(encodings).length) metadata.encodings = encodings
  if (ids?.length || files.length || criterionEvidence) metadata.trialMaterials = {
    ...(criterionEvidence && { criterionEvidence }),
    ...(ids?.length && { evidenceIds: ids }), ...(files.length && { files }),
  }
  return { raw, metadata }
}

// A post-hoc criterion can select a new reference, never new actor inputs.
export async function gradingMaterials(
  run: Run, signal: AbortSignal, records: AuthorityRecords | undefined, validation: boolean,
  { expected, expectedFileId, outputFileIds, evidenceIds, criterionEvidence }: Record<string, unknown>,
  read: (id: string) => EvaluationFile | undefined,
) {
  const { raw, metadata } = bindTrialMaterials({ expected, expectedFileId, outputFileIds, evidenceIds, criterionEvidence }, read)
  const ids = metadata.trialMaterials?.evidenceIds
  if (ids) await researchReference(run, signal, validation, ids, undefined, records)
  if (raw.expected !== undefined && typeof raw.expected !== 'string') throw new SubmissionIssue('expected 应为文本。')
  return { expected: raw.expected, outputs: raw.outputs as FileTask['outputs'] | undefined, ...metadata }
}
