import type { Answer, Comparison, FileTask } from '../../contract.ts'
import { binaryDescription } from '../binary-evidence.ts'
import { digest } from '../execution.ts'
import { deliveryInventory, deliveryPaths, replyMode } from '../file-contract.ts'
import { submittedFileIssue } from '../file-task.ts'
import type { Finding } from './types.ts'

// Bump only the file judge and its draft reviews when the projection changes.
export const fileJudgeVersion = 2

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
    replyMode: replyMode({ outputs: paths, reply: files.reply }),
    actorView: files.actorView ?? 'instructed',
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

// Project exactly the same view for a control, an actor and the evidence
// digest. Do not dispatch a partial joint check or expose malformed bytes.
export function judgeSubmission(
  files: FileTask | undefined, answer: Answer, reads: string[], target?: string,
): { text: string; view?: FileView } | { issue: Pick<Finding, 'status' | 'reason' | 'observation'> } {
  if (target && !Object.hasOwn(answer.artifacts ?? {}, target))
    return { issue: { status: 'fail', reason: '未交付要求的文件。', observation: target } }
  const issue = target && submittedFileIssue(answer, target)
  if (issue) return { issue: { status: 'fail', reason: issue } }
  const text = target ? answer.artifacts![target] : answer.output
  if (!text.trim()) return { issue: { status: 'fail', reason: '已结束，未提交要求的内容。' } }
  if (!files) return { text }
  const inventory = deliveryInventory(files, answer)
  const context = reads.filter(key => key.startsWith('artifact:'))
    .map(key => key.slice('artifact:'.length)).filter(path => path !== target)
  if (context.some(path => !inventory.present.includes(path) || files.encodings?.[path] === 'base64' ||
      submittedFileIssue(answer, path)))
    return { issue: { status: 'uncertain', reason: '缺少联合核对所需的可读文件，无法核实本项内容。' } }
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
  const observations = recorded?.side === side && verdict?.version === row.grading?.version &&
    recorded.answerSha256 === digest(answer) ? recorded.observations : undefined
  const methods = row.grading?.status === 'validated' ? row.grading.methods.map(({ id, reads }) => {
    const modelReads = verdict?.findings?.some(f => f.id === id)
      ? observations?.find(o => o.id === id)?.modelReads : undefined
    return { id, reads, ...(modelReads && { modelReads }) }
  }) : []
  return { deliveryPaths: deliveryPaths(files), methods }
}
