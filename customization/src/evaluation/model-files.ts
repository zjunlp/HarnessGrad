import type { Answer, Comparison, FileTask } from '../../contract.ts'
import { binaryDescription } from '../binary-evidence.ts'
import { digest } from '../execution.ts'
import { deliveryInventory, deliveryPaths, openCollection, fileCoverage, fileInstructions, replyMode } from '../file-contract.ts'
import { submittedFileIssue } from '../file-task.ts'
import type { Finding } from './types.ts'

// Bump only the file judge and its draft reviews when the projection changes.
export const fileJudgeVersion = 5

export function reviewFiles(content: Record<string, string>, encodings?: FileTask['encodings']) {
  return Object.fromEntries(Object.entries(content).map(([path, value]) =>
    [path, encodings?.[path] === 'base64' ? binaryDescription(value) : value]))
}

// The marker distinguishes collection instructions kept from a daily actor.
// Service fixtures can include unobserved states. The host separately grades
// operations and neither the fixtures nor the execution history go here.
export function fileJudgeTask(files: FileTask, reads: string[]) {
  const paths = deliveryPaths(files)
  return {
    inputs: reviewFiles(files.inputs, files.encodings),
    deliveryPaths: paths,
    outputMode: openCollection(files) ? 'open' : 'fixed',
    replyMode: replyMode(files),
    actorView: files.actorView ?? 'instructed',
    ...fileInstructions(files),
    reads,
  }
}

type FileView = {
  inventory: ReturnType<typeof deliveryInventory>
  contextFiles?: Record<string, string>
}

export type FileJudgeView = {
  task: ReturnType<typeof fileJudgeTask>
  answers: FileView[]
}

// An empty target file is a delivery. Only the reply obligation tests for
// non-whitespace, identically for deterministic and model comparisons.
export function omittedReply(files: FileTask | undefined, answer: Answer): Pick<Finding, 'status' | 'outcome' | 'reason'> | undefined {
  if (answer.output.trim()) return
  return files && replyMode(files) === 'optional'
    ? { status: 'uncertain', outcome: 'not_applicable', reason: '本题允许省略正文。' }
    : { status: 'fail', reason: '未提交要求的回答正文。' }
}

// A name hidden from a daily actor can be a lookup hint. Mismatched
// names alone cannot establish that an open-ended deliverable was absent.
export function missingTarget(files: FileTask | undefined, answer: Answer, target: string) {
  if (files && openCollection(files)) {
    if (!answer.artifacts || Object.keys(answer.artifacts).length > 0 || !!answer.extraArtifactCount)
      return { status: 'uncertain' as const, reason: '无法按此路径定位实际文件，尚未核实。', observation: target }
    return { status: 'fail' as const, reason: '未提交任何文件。', observation: target }
  }
  return { status: 'fail' as const, reason: '未交付要求的文件。', observation: target }
}

// Project exactly the same view for a control, an actor and the evidence
// digest. Do not dispatch a partial joint check or expose malformed bytes.
export function judgeSubmission(
  files: FileTask | undefined, answer: Answer, reads: string[], target?: string,
): { text: string; view?: FileView } | { issue: Pick<Finding, 'status' | 'reason' | 'observation' | 'outcome'> } {
  const omitted = !target && omittedReply(files, answer)
  if (omitted) return { issue: omitted }
  const inventory = files && deliveryInventory(files, answer)
  if (inventory?.extra === null)
    return { issue: { status: 'uncertain', outcome: 'error', reason: '缺少有效的文件采集记录，无法提供完整的核对材料。' } }
  const context = reads.filter(key => key.startsWith('artifact:'))
    .map(key => key.slice('artifact:'.length)).filter(path => path !== target)
  if (context.length && files && inventory &&
      ((target && !inventory.present.includes(target)) ||
      context.some(path => !inventory.present.includes(path) || files.encodings?.[path] === 'base64' ||
        submittedFileIssue(answer, path))))
    return { issue: { status: 'uncertain', reason: '缺少联合核对所需的可读文件，无法核实本项内容。' } }
  if (target && !Object.hasOwn(answer.artifacts ?? {}, target))
    return { issue: missingTarget(files, answer, target) }
  const issue = target && submittedFileIssue(answer, target)
  if (issue) return { issue: { status: 'fail', reason: issue } }
  const text = target ? answer.artifacts![target] : answer.output
  if (!files || !inventory) return { text }
  const view: FileView = { inventory }
  if (context.length) view.contextFiles = Object.fromEntries(context.map(path => [path, answer.artifacts![path]]))
  return { text, view }
}

// Only attribute a model read to the exact submitted answer and grading version.
export function scoringInputs(row: Comparison, side: 'original' | 'candidate') {
  const files = row.check.fileTask
  const answer = row[side]
  if (!files || !answer) return
  const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
  const recorded = verdict?.binding
  const observations = recorded?.side === side && recorded.executionId === row.executionIds?.[side] &&
    verdict?.version === row.grading?.version &&
    recorded.answerSha256 === digest(answer) ? recorded.observations : undefined
  const active = row.grading?.status === 'validated' ? row.grading.methods : []
  const methods = active.map(({ id, reads }) => {
    const input = verdict?.findings?.find(f => f.id === id)?.modelInput
    const modelReads = input && observations?.find(o => o.id === id)?.modelReads
    const modelInput = verdict?.reusedFrom ? 'reused' : input
    return { id, reads, ...(modelReads && { modelReads, modelInput }) }
  })
  const { paths, presenceOnly, unchecked } = fileCoverage(files, active)
  return {
    deliveryPaths: paths,
    outputMode: openCollection(files) ? 'open' : 'fixed',
    methods,
    ...(presenceOnly.length && { presenceOnly }),
    ...(unchecked.length && { uncheckedFiles: unchecked }),
  }
}
