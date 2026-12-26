import { hasServiceChecks } from './service-contract.ts'
import type { Answer, FileTask } from '../contract.ts'
import { answerCommands } from './answer-commands.ts'

export const trialDirectories = { work: '/work', temporary: '/tmp' } as const

// This is author guidance for the active public case, never part of the task
// sent to the harness. Visibility is known only after trial preparation.
export function submissionWorkspace(task?: FileTask, prepared = false) {
  if (!task) return {}
  return { submissionWorkspace: {
    ...trialDirectories,
    commands: answerCommands,
    collect: deliveryPaths(task),
    collection: '以 work 为根目录逐个匹配完整相对路径。除只读输入和平台挂载外，工作目录中留下的其他文件都计作额外交付。',
    terminal: `每次终端调用默认从 ${trialDirectories.work} 开始。commands 列出各底座都提供的外部命令。` +
      `同一次作答的多次终端调用可共享 ${trialDirectories.temporary} 下的中间文件，下次作答会清空。` +
      '原生文件工具可能无法访问临时目录。建议在终端用 python3 和临时文件的绝对路径读写。',
    ...(prepared && { instructions: task.actorView === 'daily'
      ? '底座收到日常请求和可用输入。运行器不会告知目标路径、回复要求或参考内容。'
      : '运行器会告知目标路径和明确的回复要求，不会提供参考内容。' }),
  } }
}

// Keep this projection usable in both the service and the Console.
export function deliveryPaths(task: FileTask): string[] {
  return task.deliverables ?? Object.keys(task.outputs)
}

// Include all declared paths, even empty files or paths without a reference.
// Legacy answers may contain unexpected files, newer ones retain only a count.
// Count those keys without reading their values or exposing their names.
export function deliveryInventory(files: FileTask, answer: Pick<Answer, 'output' | 'artifacts' | 'extraArtifactCount'>) {
  const paths = deliveryPaths(files)
  const artifacts = answer.artifacts ?? {}
  const present = paths.filter(path => Object.hasOwn(artifacts, path))
  const missing = paths.filter(path => !Object.hasOwn(artifacts, path))
  const omitted = answer.extraArtifactCount ?? 0
  const declared = new Set(paths)
  const count = omitted + Object.keys(artifacts).filter(path => !declared.has(path)).length
  const extra = Number.isSafeInteger(omitted) && omitted >= 0 && Number.isSafeInteger(count) ? count : null
  return { present, missing, extra, replyPresent: !!answer.output.trim() }
}

export function replyMode(files: { outputs: string[]; reply?: FileTask['reply'] }) {
  return files.reply ?? (files.outputs.length ? 'optional' : 'required')
}

// An environment schedules host checks even when it supplies only context.
// Their sealed targets determine which results can support a positive grade.
export function hasFileReference(task?: FileTask) {
  return !!task && (!!task.environment || Object.keys(task.outputs).length > 0 || hasServiceChecks(task.service))
}
