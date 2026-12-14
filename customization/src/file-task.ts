import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import type { Answer, Check, FileTask, Verdict } from '../contract.ts'
import type { ActorInput } from './actor.ts'
import { compareFile, validateExpectedFile } from './file-content.ts'

const runnerSource = readFileSync(new URL('./file-runner.ts', import.meta.url))
export type ActorFiles = { inputs: Record<string, string>; outputs: string[] }

function record(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

// Block traversal and harness configuration. Byte limits are Linux NAME_MAX
// and PATH_MAX, including the /work/ prefix and terminating NUL.
function validatePaths(paths: string[]) {
  const seen = new Set<string>()
  for (const path of paths) {
    if (
      !text(path) ||
      Buffer.byteLength('/work/' + path) >= 4096 ||
      path
        .split('/')
        .some(
          (part) =>
            !part.trim() ||
            part.startsWith('.') ||
            Buffer.byteLength(part) > 255 ||
            /[\\:\p{Cc}\p{Cf}]/u.test(part) ||
            /^(?:agents(?:\.override)?\.md|__proto__|prototype|constructor)$/i.test(part),
        )
    ) {
      throw new Error('文件名必须是 /work 内的相对路径，不能使用隐藏目录、配置文件或上级目录。')
    }
    const key = path.normalize().toLowerCase()
    if (seen.has(key)) throw new Error('输入与交付文件路径不能重复或仅大小写不同。')
    seen.add(key)
  }
  for (const path of seen) {
    let slash = path.indexOf('/')
    while (slash >= 0) {
      if (seen.has(path.slice(0, slash))) throw new Error('文件与目录不能重名。')
      slash = path.indexOf('/', slash + 1)
    }
  }
}

function validatePublic(files: ActorFiles) {
  if (!record(files.inputs) || !Array.isArray(files.outputs) || !files.outputs.length)
    throw new Error('请提供输入文件清单和至少一个交付文件名。')
  validatePaths([...Object.keys(files.inputs), ...files.outputs])
  if (!Object.values(files.inputs).every(text)) throw new Error('输入文件必须是有效的 UTF-8 文本。')
}

export function validateFileTask(task: FileTask): void {
  if (!task || !record(task.outputs)) throw new Error('请提供交付文件名与期望内容。')
  validatePublic({ inputs: task.inputs, outputs: Object.keys(task.outputs) })
  for (const [path, expected] of Object.entries(task.outputs)) {
    if (!text(expected)) throw new Error('期望文件必须是有效的 UTF-8 文本。')
    validateExpectedFile(path, expected)
  }
}

export function publicFiles(check: Check): ActorInput['files'] {
  if (!check.fileTask) return undefined
  validateFileTask(check.fileTask)
  return { inputs: { ...check.fileTask.inputs }, outputs: Object.keys(check.fileTask.outputs) }
}

export function gradeFiles(check: Check, answer: Answer): Verdict {
  if (!check.fileTask) return { status: 'uncertain', reason: '缺少文件验收条件。' }
  try {
    validateFileTask(check.fileTask)
  } catch {
    return { status: 'uncertain', reason: '期望文件或交付路径无效，请修正文件验收条件。' }
  }
  const { outputs } = check.fileTask
  const actual = answer.artifacts
  if (!record(actual)) return { status: 'fail', reason: '未收到可核对的交付文件。' }
  const missing = Object.keys(outputs).filter((name) => !Object.hasOwn(actual, name))
  // Count legacy answers which included extra files as well as the current
  // sandbox report, which deliberately omits their names and contents.
  const extra = (answer.extraArtifactCount ?? 0) +
    Object.keys(actual).filter((name) => !Object.hasOwn(outputs, name)).length
  if (missing.length || extra) {
    const reasons = []
    if (missing.length) reasons.push('缺少 ' + missing.length + ' 个文件，首个为「' + missing[0] + '」。')
    if (extra) reasons.push('多交了 ' + extra + ' 个未要求的文件。')
    return { status: 'fail', reason: reasons.join('') }
  }
  for (const [name, expected] of Object.entries(outputs)) {
    if (!text(actual[name])) return { status: 'fail', reason: '「' + name + '」不是有效的 UTF-8 文本。' }
    const difference = compareFile(name, expected, actual[name])
    if (difference) return { status: 'fail', reason: '「' + name + '」' + difference }
  }
  return {
    status: 'pass',
    reason: '已核对全部 ' + Object.keys(outputs).length + ' 个文件，文件名和内容均符合要求。',
  }
}

export function filePrompt(prompt: string, files?: ActorFiles): string {
  if (!files) return prompt
  validatePublic(files)
  return [
    prompt,
    '',
    '请在 /work 中用实际文件交付，以下路径均相对 /work。',
    '只读输入文件 ' + JSON.stringify(Object.keys(files.inputs)),
    '请仅生成以下 UTF-8 文件 ' + JSON.stringify(files.outputs),
    '按需创建子目录。中间文件放到 /tmp。完成后简短说明交付情况。',
  ].join('\n')
}

// Only numbered, read-only files leave the private staging directory. The
// output directory is the sandbox's existing tmpfs, never a writable host bind.
export async function stageInputFiles(root: string, files?: ActorFiles, hasInstructions = false): Promise<string[]> {
  if (!files) return []
  validatePublic(files)
  const runner = join(root, 'file-runner.ts')
  await writeFile(runner, runnerSource, { flag: 'wx', mode: 0o400 })
  const manifest = join(root, 'input-manifest.json')
  const names = Object.keys(files.inputs)
  const options = [
    '--ro-bind',
    runner,
    '/run/file-runner.ts',
    '--ro-bind',
    manifest,
    '/run/input-manifest.json',
  ]
  const config = { flag: 'wx', mode: 0o400 }
  // Only the optional read-only mount is exempt from output grading.
  const inputs = hasInstructions ? [...names, 'AGENTS.md'] : names
  await writeFile(manifest, JSON.stringify({ inputs, outputs: files.outputs }), config)
  for (const [i, path] of names.entries()) {
    const local = join(root, 'input-' + i)
    await writeFile(local, files.inputs[path], config)
    options.push('--ro-bind', local, '/work/' + path)
  }
  return options
}

export function fileCommand(command: string[], files?: ActorFiles): string[] {
  return files ? ['/bin/node', '--experimental-strip-types', '/run/file-runner.ts', ...command] : command
}

// Validate the sandbox protocol before data is persisted or sent to another model.
export function artifactReport(files: ActorFiles, event: Record<string, unknown>) {
  const { artifacts, extraArtifactCount } = event
  const expected = new Set(files.outputs)
  if (!record(artifacts) || Object.entries(artifacts).some(([name, body]) => !expected.has(name) || !text(body)) ||
      typeof extraArtifactCount !== 'number' || !Number.isSafeInteger(extraArtifactCount) || extraArtifactCount < 0) {
    return undefined
  }
  return { artifacts, ...(extraArtifactCount && { extraArtifactCount }) }
}
