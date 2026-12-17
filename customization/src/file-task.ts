import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import type { Answer, Check, FileTask, Verdict } from '../contract.ts'
import type { ActorInput } from './actor.ts'
import { compareFile, validateExpectedFile } from './file-content.ts'
import { fileEvaluator, isBase64 } from './file-evaluator.ts'
import { deliveryPaths, replyMode } from './file-contract.ts'
import { privateContent } from './planner-data.ts'

const runnerSource = readFileSync(new URL('./file-runner.ts', import.meta.url))
export type ActorFiles = Pick<FileTask, 'inputs' | 'encodings' | 'reply'> & { outputs: string[] }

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

function own<T>(map: Record<string, T> | undefined, path: string) {
  return map && Object.hasOwn(map, path) ? map[path] : undefined
}

function validatePublic(files: ActorFiles) {
  if (!record(files.inputs) || !Array.isArray(files.outputs) ||
      (!files.outputs.length && !Object.keys(files.inputs).length))
    throw new Error('请提供至少一个输入文件或交付路径。')
  if (files.reply !== undefined && !['optional', 'required', 'forbidden'].includes(files.reply))
    throw new Error('请指定有效的正文要求。')
  if (!files.outputs.length && replyMode(files) === 'forbidden')
    throw new Error('禁止提交正文时请指定交付文件。')
  const paths = [...Object.keys(files.inputs), ...files.outputs]
  validatePaths(paths)
  if (files.encodings !== undefined) {
    const known = new Set(paths)
    if (!record(files.encodings) || Object.entries(files.encodings).some(([name, encoding]) =>
      !known.has(name) || encoding !== 'base64')) throw new Error('仅可为已声明的二进制输入或输出文件指定 base64 编码。')
  }
  for (const [path, content] of Object.entries(files.inputs)) {
    if (own(files.encodings, path)) {
      if (!isBase64(content)) throw new Error('二进制输入文件必须使用规范的 Base64 编码。')
    } else if (!text(content)) throw new Error('输入文件必须是有效的 UTF-8 文本。')
  }
}

export function validateFileTask(task: FileTask): void {
  if (!task || !record(task.outputs) ||
      (task.deliverables !== undefined && !Array.isArray(task.deliverables)))
    throw new Error('请提供文件清单，没有参考文件时 outputs 填空对象。')
  const paths = deliveryPaths(task)
  validatePublic({ inputs: task.inputs, outputs: paths, encodings: task.encodings, reply: task.reply })
  if (Object.keys(task.outputs).some(path => !paths.includes(path)))
    throw new Error('参考文件必须对应已声明的交付路径。')
  if (task.evaluators !== undefined && (!record(task.evaluators) ||
      Object.keys(task.evaluators).some(name => !Object.hasOwn(task.outputs, name)))) {
    throw new Error('只能为有参考内容的交付文件指定比对方式。')
  }
  for (const [path, expected] of Object.entries(task.outputs)) {
    if (!text(expected)) throw new Error('期望文件必须是有效的 UTF-8 文本。')
    validateExpectedFile(path, expected, fileEvaluator(path, own(task.evaluators, path), own(task.encodings, path)))
  }
}

export function publicFiles(check: Check): ActorInput['files'] {
  if (!check.fileTask) return undefined
  validateFileTask(check.fileTask)
  const { inputs, encodings, reply } = check.fileTask
  return {
    inputs: { ...inputs },
    outputs: [...deliveryPaths(check.fileTask)],
    ...(reply && { reply }),
    ...(encodings && { encodings: { ...encodings } }),
  }
}

// A host-side entry probe has the same artifacts but no recorded trial duration.
type FileSubmission = Omit<Answer, 'durationMs'> & { durationMs?: number }

export function replyIssue(task: FileTask, answer: FileSubmission) {
  const mode = replyMode({ outputs: deliveryPaths(task), reply: task.reply })
  if (mode === 'required' && !answer.output.trim()) return '未提交要求的回答正文。'
  if (mode === 'forbidden' && answer.output.trim()) return '要求仅交付文件，但提交了回答正文。'
}

export function gradeFiles(check: Pick<Check, 'fileTask'>, answer: FileSubmission): Verdict {
  if (!check.fileTask) return { status: 'uncertain', reason: '缺少文件验收条件。' }
  try {
    validateFileTask(check.fileTask)
  } catch {
    return { status: 'uncertain', reason: '期望文件或交付路径无效，请修正文件验收条件。' }
  }
  const { outputs, encodings, evaluators } = check.fileTask
  const paths = deliveryPaths(check.fileTask)
  const issue = replyIssue(check.fileTask, answer)
  const actual = answer.artifacts ?? (paths.length ? undefined : {})
  if (!record(actual)) return { status: 'fail', reason: '未收到可核对的交付文件。' }
  const missing: string[] = []
  const differences: string[] = []
  // Count legacy answers which included extra files as well as the current
  // sandbox report, which deliberately omits their names and contents.
  const omitted = answer.extraArtifactCount === undefined ? 0 : answer.extraArtifactCount
  if (!Number.isSafeInteger(omitted) || omitted < 0)
    return { status: 'uncertain', reason: '交付记录中的额外文件计数无效，无法核对文件清单。' }
  const extra = omitted + Object.keys(actual).filter((name) => !paths.includes(name)).length
  // Finish checking every declared output even if the file set is wrong.
  // Only requested paths may be named. Never read an unrequested artifact.
  for (const name of paths) {
    if (!Object.hasOwn(actual, name)) {
      missing.push('「' + name + '」')
      continue
    }
    if (!Object.hasOwn(outputs, name)) continue
    const expected = outputs[name]
    const encoding = own(encodings, name)
    let difference: string | undefined
    if (!text(actual[name])) difference = encoding ? '二进制文件编码无效。' : '不是有效的 UTF-8 文本。'
    else if (answer.artifactEncodings && own(answer.artifactEncodings, name) !== encoding)
      difference = '文件编码不符。'
    else {
      const rule = fileEvaluator(name, own(evaluators, name), encoding)
      difference = compareFile(name, expected, actual[name], rule)
    }
    if (difference) differences.push('「' + name + '」' + difference)
  }
  const total = paths.length
  if (missing.length || extra || differences.length || issue) {
    const passed = Object.keys(outputs).filter(name => Object.hasOwn(actual, name)).length - differences.length
    const reasons = total ? [`要求交付 ${total} 个文件，${passed} 个符合要求。`] : []
    if (issue) reasons.push(issue)
    if (missing.length) reasons.push(`缺少 ${missing.length} 个文件${missing.join('、')}。`)
    if (extra) reasons.push(`多交了 ${extra} 个未要求的文件。`)
    return { status: 'fail', reason: reasons.concat(differences).join('') }
  }
  if (!total || paths.some(path => !Object.hasOwn(outputs, path)))
    return { status: 'uncertain', reason: '已核对交付形式，仍有内容缺少判据。' }
  return {
    status: 'pass',
    reason: '已核对全部 ' + total + ' 个文件，文件名和内容均符合要求。',
  }
}

export function filePrompt(prompt: string, files?: ActorFiles): string {
  if (!files) return prompt
  validatePublic(files)
  const binary = Object.keys(files.encodings ?? {})
  return [
    prompt,
    '',
    '工作目录为 /work，以下路径均相对 /work。',
    '只读输入文件 ' + JSON.stringify(Object.keys(files.inputs)),
    files.outputs.length
      ? '请仅生成以下' + (binary.length ? '' : ' UTF-8 ') + '文件 ' + JSON.stringify(files.outputs)
      : '无需生成交付文件。',
    ...(binary.length ? [
      '这些路径使用原始二进制字节，请用脚本读写，不要向模型打印或回传文件内容 ' + JSON.stringify(binary),
      '其他文件均为 UTF-8 文本。',
    ] : []),
    '按需创建子目录。中间文件放到 /tmp。',
    ...(replyMode(files) === 'required' ? ['请按题面要求提交回答正文。'] : []),
    ...(replyMode(files) === 'forbidden' ? ['只交付文件，不提交回答正文。'] : []),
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
  const binary = files.outputs.filter(path => own(files.encodings, path) === 'base64')
  await writeFile(manifest, JSON.stringify({ inputs, outputs: files.outputs, binary }), config)
  for (const [i, path] of names.entries()) {
    const local = join(root, 'input-' + i)
    const value = files.inputs[path]
    await writeFile(local, own(files.encodings, path) ? Buffer.from(value, 'base64') : value, config)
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
  if (!record(artifacts) || Object.entries(artifacts).some(([name, body]) =>
      !expected.has(name) || !(own(files.encodings, name) ? isBase64(body) : text(body))) ||
      typeof extraArtifactCount !== 'number' || !Number.isSafeInteger(extraArtifactCount) || extraArtifactCount < 0) {
    return undefined
  }
  const binary = Object.keys(artifacts).filter(path => own(files.encodings, path))
  const artifactEncodings: Record<string, 'base64'> = Object.fromEntries(binary.map(path => [path, 'base64']))
  return { artifacts, ...(binary.length && { artifactEncodings }), ...(extraArtifactCount && { extraArtifactCount }) }
}

// Encoded artifacts must pass the same credential/reasoning check as text.
// Binary data can legitimately contain zero bytes, including UTF-16 padding.
export function privateArtifacts(report: ReturnType<typeof artifactReport>, key: string) {
  if (!report) return false
  if (privateContent(report.artifacts, key)) return true
  return Object.keys(report.artifactEncodings ?? {}).some(name =>
    privateContent(Buffer.from(report.artifacts[name], 'base64').toString('utf8').replaceAll('\0', ''), key))
}
