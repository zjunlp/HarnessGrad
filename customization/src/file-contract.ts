import { collectablePath } from './project-file-path.ts'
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
    collection: openCollection(task)
      ? '保留工作目录中新生成的普通文件。collect 是按路径核对的目标，不限制其他文件名。无法对应的目标标为未核实。'
      : '按完整相对路径核对交付清单。其他文件只计数，不保留内容。',
    terminal: `每次终端调用默认从 ${trialDirectories.work} 开始。commands 列出各底座都提供的外部命令。` +
      `同一次作答的多次终端调用可共享 ${trialDirectories.temporary} 下的中间文件，下次作答会清空。` +
      '原生文件工具可能无法访问临时目录。建议在终端用 python3 和临时文件的绝对路径读写。',
    ...(prepared && { instructions: task.actorView === 'daily'
      ? '底座收到日常请求和可用输入。运行器不会告知目标路径、回复要求或参考内容。'
      : openCollection(task)
        ? '运行器不会指定输出文件名。可按实际路径检查提交。'
        : '运行器会告知目标路径和明确的回复要求，不会提供参考内容。' }),
  } }
}

// Keep this projection usable in both the service and the Console.
export function deliveryPaths(task: Collection): string[] {
  return Array.isArray(task.outputs) ? task.outputs : task.deliverables ?? Object.keys(task.outputs)
}

export const outputModeSchema = {
  type: 'string', enum: ['open', 'fixed'],
  description: 'open 按真实文件名收件，适合自由命名的产物。fixed 严格按清单核对，仅用于明确的路径要求。日常任务默认 open。',
}

type Collection = Pick<FileTask, 'actorView' | 'outputMode' | 'deliverables'> & {
  inputs?: FileTask['inputs']
  outputs: string[] | FileTask['outputs']
}

// A private lookup path must not become a naming requirement by accident.
// Service-only probes have no file output unless explicitly requested.
export function openCollection(task: Collection): boolean {
  if (task.outputMode) return task.outputMode === 'open'
  if (task.actorView === 'daily') return true
  const paths = deliveryPaths(task)
  return !paths.length && !!Object.keys(task.inputs ?? {}).length && task.actorView !== 'instructed'
}

export function submittedPaths(task: FileTask, answer: Pick<Answer, 'artifacts'>) {
  const files = answer.artifacts ?? {}
  return openCollection(task)
    ? Object.keys(files).filter(path => collectablePath(path) && !Object.hasOwn(task.inputs, path)).sort()
    : deliveryPaths(task).filter(path => Object.hasOwn(files, path))
}

// Open collection detects binary data from the bytes, independently of
// filenames or references supplied later by an evaluator.
export function artifactEncoding(task: FileTask | undefined, answer: Pick<Answer, 'artifactEncodings'>, path: string) {
  return answer.artifactEncodings?.[path] ?? (task && !openCollection(task) ? task.encodings?.[path] : undefined)
}

export function fileEntry<T>(map: Record<string, T> | undefined, path: string) {
  return map && Object.hasOwn(map, path) ? map[path] : undefined
}

export function isReplyCriterion(method: { path?: string; kind: string }) {
  return !method.path && ['text', 'bytes', 'csv', 'json', 'model'].includes(method.kind)
}

export function presenceOnlyIssue(task: FileTask, criteria: readonly { path?: string; id: string }[] = []) {
  const paths = task.presenceOnly
  if (paths === undefined) return
  if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string') || new Set(paths).size !== paths.length)
    return 'presenceOnly 应为不重复的交付文件路径数组。'
  const declared = new Set(deliveryPaths(task))
  for (const path of paths) {
    if (!declared.has(path)) return 'presenceOnly 只能列出交付清单内的路径，未声明「' + path + '」。'
    if (Object.hasOwn(task.outputs, path) || Object.hasOwn(task.evaluators ?? {}, path))
      return 'presenceOnly 中的「' + path + '」已有 outputs 参考或 evaluators 比较规则，请从 presenceOnly 移除。'
    const criterion = criteria.find(item => item.path === path)
    if (criterion) return 'presenceOnly 中的「' + path + '」与判项 ' + criterion.id + ' 的 path 冲突，请从 presenceOnly 移除。'
  }
}

// Use effective targets, including implicit file comparators. Access to a
// path through a dependency, script or model context is not a content check.
export function fileCoverage(task: FileTask, methods: readonly { id?: string; path?: string }[]) {
  const paths = deliveryPaths(task)
  const targets = new Set(methods.map(m => m.path))
  const presence = new Set(task.presenceOnly)
  const checked = paths.filter(path => targets.has(path))
  const presenceOnly = paths.filter(path => !targets.has(path) && presence.has(path))
  const unchecked = paths.filter(path => !targets.has(path) && !presence.has(path))
  const onlyPresence = paths.length > 0 && presenceOnly.length === paths.length
  return { paths, checked, presenceOnly, unchecked, onlyPresence }
}

// A fixed manifest exposes only named files. In an open workspace, present
// lists the actual submissions and missing identifies unmatched references.
export function deliveryInventory(files: FileTask, answer: Pick<Answer, 'output' | 'artifacts' | 'extraArtifactCount'>) {
  const paths = deliveryPaths(files)
  const replyPresent = !!answer.output.trim()
  // The collector returns {} for a successful collection with no files.
  // A missing report cannot establish that a particular path was absent.
  if ((paths.length || openCollection(files) || answer.artifacts !== undefined) &&
      (!answer.artifacts || typeof answer.artifacts !== 'object' || Array.isArray(answer.artifacts) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(answer.artifacts))))
    return { present: Array<string>(), missing: Array<string>(), extra: null, replyPresent, unavailable: true as const }
  const artifacts = answer.artifacts ?? {}
  const present = submittedPaths(files, answer)
  const collected = new Set(present)
  const missing = paths.filter(path => !collected.has(path))
  const omitted = answer.extraArtifactCount === undefined ? 0 : answer.extraArtifactCount
  const count = omitted + Object.keys(artifacts).length - present.length
  const extra = Number.isSafeInteger(omitted) && omitted >= 0 && Number.isSafeInteger(count) ? count : null
  return { present, missing, extra, replyPresent }
}

export function replyMode(files: Collection & Pick<FileTask, 'reply'>) {
  const paths = deliveryPaths(files)
  return files.reply ?? (paths.length || files.outputMode === 'open' ? 'optional' : 'required')
}

// Resolve after scenarioCheck. In particular, an input-only task may collect
// openly by default but still require a reply. Resolve both from the original
// declaration, without changing it or turning a default into an instruction.
export function effectiveFileTask(task?: FileTask): FileTask | undefined {
  return task && {
    ...task,
    deliverables: deliveryPaths(task),
    actorView: task.actorView ?? 'instructed',
    outputMode: openCollection(task) ? 'open' : 'fixed',
    reply: replyMode(task),
  }
}

// Keep the runner's actual hints separate from private lookup targets,
// including instructed tasks that collect arbitrary names.
export function fileInstructions(files: Collection & Pick<FileTask, 'reply'>) {
  const paths = deliveryPaths(files)
  const daily = files.actorView === 'daily'
  const reply = replyMode(files)
  return {
    promptedPaths: daily || openCollection(files) ? [] : paths,
    promptedReply: daily || reply === 'optional' ? null : reply,
  }
}

// An environment schedules host checks even when it supplies only context.
// Their sealed targets determine which results can support a positive grade.
export function hasFileReference(task?: FileTask) {
  return !!task && (!!task.environment || Object.keys(task.outputs).length > 0 || hasServiceChecks(task.service) ||
    (!!task.presenceOnly?.length && !presenceOnlyIssue(task) && fileCoverage(task, []).onlyPresence))
}
