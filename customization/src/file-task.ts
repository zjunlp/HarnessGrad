import { FileValidationError } from './file-validation.ts'
import { lstat, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { Socket } from 'node:net'
import type { ChildProcess } from 'node:child_process'
import type { Answer, Check, FileTask, TaskRoute, Verdict } from '../contract.ts'
import type { ActorInput } from './actor.ts'
import { validName } from './environments/catalog.ts'
import type { ComponentMount, TaskTools } from './environments/component.ts'
import { compareFile, validateExpectedFile } from './file-content.ts'
import { fileEvaluator, isBase64 } from './file-evaluator.ts'
import { deliveryPaths, replyMode, trialDirectories } from './file-contract.ts'
import { privateContent } from './planner-data.ts'
import { publicService, validateTaskService } from './service-contract.ts'

const runnerSource = readFileSync(new URL('./file-runner.ts', import.meta.url))
const clientSource = readFileSync(new URL('./task-client.mjs', import.meta.url))
// Host-side adapter input. Collection paths are private in a daily scenario.
export type ActorFiles = Pick<FileTask, 'inputs' | 'encodings' | 'reply' | 'actorView'> & {
  outputs: string[]
  service?: Pick<TaskRoute, 'method' | 'path'>[]
  browser?: { controls: number }
  // Supplied only by the live workspace. Never copy a socket from a case.
  serviceSocket?: string
  components?: { id: string; instructions?: string; tools?: TaskTools }[]
  mounts?: ComponentMount[]
  componentSocket?: string
}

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
      throw new FileValidationError('文件名必须是 /work 内的相对路径，不能使用隐藏目录、配置文件或上级目录。')
    }
    const key = path.normalize().toLowerCase()
    if (seen.has(key)) throw new FileValidationError('输入与交付文件路径不能重复或仅大小写不同。')
    seen.add(key)
  }
  for (const path of seen) {
    let slash = path.indexOf('/')
    while (slash >= 0) {
      if (seen.has(path.slice(0, slash))) throw new FileValidationError('文件与目录不能重名。')
      slash = path.indexOf('/', slash + 1)
    }
  }
}

function own<T>(map: Record<string, T> | undefined, path: string) {
  return map && Object.hasOwn(map, path) ? map[path] : undefined
}

function validateFiles(files: ActorFiles, hasEnvironment: boolean) {
  if (files.actorView !== undefined && files.actorView !== 'daily' && files.actorView !== 'instructed')
    throw new FileValidationError('答题环境只支持日常请求或显式交付说明。')
  if (!record(files.inputs) || !Array.isArray(files.outputs) ||
      (!hasEnvironment && !files.outputs.length && !Object.keys(files.inputs).length))
    throw new FileValidationError('请提供至少一个输入文件或交付路径。')
  if (files.reply !== undefined && !['optional', 'required', 'forbidden'].includes(files.reply))
    throw new FileValidationError('请指定有效的正文要求。')
  if (!files.outputs.length && replyMode(files) === 'forbidden')
    throw new FileValidationError('禁止提交正文时请指定交付文件。')
  const paths = [...Object.keys(files.inputs), ...files.outputs]
  validatePaths(paths)
  if (files.encodings !== undefined) {
    const known = new Set(paths)
    if (!record(files.encodings) || Object.entries(files.encodings).some(([name, encoding]) =>
      !known.has(name) || encoding !== 'base64')) throw new FileValidationError('仅可为已声明的二进制输入或输出文件指定 base64 编码。')
  }
  for (const [path, content] of Object.entries(files.inputs)) {
    if (own(files.encodings, path)) {
      if (!isBase64(content)) throw new FileValidationError('二进制输入文件必须使用规范的 Base64 编码。')
    } else if (!text(content)) throw new FileValidationError('输入文件必须是有效的 UTF-8 文本。')
  }
}

function validateComponents({ components, mounts, componentSocket }: ActorFiles) {
  if (!components) {
    if (components !== undefined || mounts !== undefined || componentSocket !== undefined)
      throw new Error('未声明任务环境组件。')
    return
  }
  if (!Array.isArray(components) || !components.length) throw new Error('任务环境组件清单无效。')
  const ids = new Set<string>()
  for (const component of components) {
    if (!validName(component?.id) || ids.has(component.id)) throw new Error('任务环境组件名无效或重复。')
    ids.add(component.id)
    const { instructions, tools } = component
    if ((instructions !== undefined && !text(instructions)) ||
        (tools !== undefined && (!record(tools) || Object.entries(tools).some(([name, hint]) =>
          !validName(name) || !text(hint))))) throw new Error('任务环境的说明或工具清单无效。')
  }
  if (mounts === undefined) return
  if (!Array.isArray(mounts)) throw new Error('任务环境的挂载清单无效。')
  validatePaths(mounts.map(mount => {
    const target = mount?.target
    if (!text(target) || (target !== '/repo' && !target.startsWith('/tools/')) ||
        (mount.writable !== undefined && typeof mount.writable !== 'boolean') ||
        (mount.writable && target !== '/repo')) throw new Error('任务环境只可挂载 /repo 和只读的 /tools 下的路径。')
    return target.slice(1)
  }))
}

function validatePublic(files: ActorFiles, projection = false) {
  validateComponents(files)
  // Execution identity is computed before the live environment is attached.
  validateFiles(files, projection || !!files.components || files.service !== undefined || files.browser !== undefined)
  if (files.browser !== undefined) {
    const controls = files.browser?.controls
    if (files.service !== undefined || !Number.isSafeInteger(controls) || controls < 1)
      throw new Error('浏览器任务只允许指定有效的按钮数量。')
    return { controls }
  }
  if (files.service === undefined) return
  if (!Array.isArray(files.service)) throw new Error('任务服务的操作清单无效。')
  // Re-project even when an adapter passes a larger object.
  return publicService({
    routes: files.service.map(op => ({ method: op?.method, path: op?.path, response: '' })),
  })
}

export function validateFileTask(task: FileTask): void {
  if (!task || !record(task.outputs) ||
      (task.deliverables !== undefined && !Array.isArray(task.deliverables)))
    throw new FileValidationError('请提供文件清单，没有参考文件时 outputs 填空对象。')
  const paths = deliveryPaths(task)
  if (task.environment !== undefined && !validName(task.environment)) throw new FileValidationError('任务环境名称无效。')
  if (task.environmentRequirement !== undefined && (!task.environment || task.environmentRequirement !== 'integrity'))
    throw new FileValidationError('只有指定任务环境时可以明确要求验收环境完整性。')
  if (task.service !== undefined) validateTaskService(task.service)
  validateFiles({ inputs: task.inputs, outputs: paths, encodings: task.encodings, reply: task.reply, actorView: task.actorView },
    task.service !== undefined || task.environment !== undefined)
  if (Object.keys(task.outputs).some(path => !paths.includes(path)))
    throw new FileValidationError('参考文件必须对应已声明的交付路径。')
  if (task.evaluators !== undefined && (!record(task.evaluators) ||
      Object.keys(task.evaluators).some(name => !Object.hasOwn(task.outputs, name)))) {
    throw new FileValidationError('只能为有参考内容的交付文件指定比对方式。')
  }
  for (const [path, expected] of Object.entries(task.outputs)) {
    if (!text(expected)) throw new FileValidationError('期望文件必须是有效的 UTF-8 文本。')
    validateExpectedFile(path, expected, fileEvaluator(path, own(task.evaluators, path), own(task.encodings, path)))
  }
}

export function publicFiles(check: Check): ActorInput['files'] {
  if (!check.fileTask) return undefined
  validateFileTask(check.fileTask)
  const { inputs, encodings, reply, service, actorView } = check.fileTask
  return {
    inputs: { ...inputs },
    outputs: [...deliveryPaths(check.fileTask)],
    ...(actorView && { actorView }),
    ...(reply && { reply }),
    ...(encodings && { encodings: { ...encodings } }),
    ...(service && (service.browser
      ? { browser: { controls: publicService(service).length } }
      : { service: publicService(service) })),
  }
}

// Do not include socket names, host mounts, reference data or private
// collection metadata in a description of what the harness could see.
export function visibleFiles(files?: ActorFiles) {
  if (!files) return
  const { inputs, outputs, actorView, reply, encodings, service, browser } = files
  const daily = actorView === 'daily'
  const visible = encodings && Object.fromEntries(Object.entries(encodings)
    .filter(([path]) => !daily || Object.hasOwn(inputs, path)))
  return {
    inputs,
    outputs: daily ? [] : outputs,
    ...(actorView && { actorView }),
    ...(!daily && reply && { reply }),
    ...(visible && (!daily || Object.keys(visible).length) && { encodings: visible }),
    ...(service && { service: service.map(({ method, path }) => ({ method, path })) }),
    ...(browser && { browser: { controls: browser.controls } }),
  }
}

// A host-side entry probe has the same artifacts but no recorded trial duration.
type FileSubmission = Omit<Answer, 'durationMs'> & { durationMs?: number }

export function submittedFileIssue(answer: FileSubmission, path: string, encoding?: 'base64') {
  if (!text(answer.artifacts?.[path])) return encoding ? '二进制文件编码无效。' : '不是有效的 UTF-8 文本。'
  if (answer.artifactEncodings && own(answer.artifactEncodings, path) !== encoding) return '文件编码不符。'
}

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
    let difference = submittedFileIssue(answer, name, encoding)
    if (!difference) {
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
  const service = validatePublic(files, true)
  const daily = files.actorView === 'daily'
  const binary = Object.keys(visibleFiles(files)?.encodings ?? {})
  const inputs = Object.keys(files.inputs)
  const hasFiles = daily || files.outputs.length > 0 || inputs.length > 0
  return [
    prompt,
    '',
    ...(files.mounts ?? []).map(({ target, writable }) => '终端环境路径 ' + target + (writable ? '（可读写）' : '（只读）')),
    ...(files.components?.some(c => Object.keys(c.tools ?? {}).length) ? [
      '终端中可用的环境工具如下。可在命令末尾加一个用单引号包住的 JSON 参数，省略时传入 {}。结果为 JSON。',
    ] : []),
    ...(files.components ?? []).flatMap(({ id, instructions, tools }) => [
      ...(instructions ? [instructions] : []),
      ...Object.entries(tools ?? {}).flatMap(([name, hint]) => [hint, `/bin/node /run/task-client.mjs env ${id} ${name}`]),
    ]),
    ...(Array.isArray(service) ? [
      '用 /bin/node /run/task-client.mjs service status 只读查询当前可用操作和本次调用记录。可用不代表符合用户要求，结果存疑时先核对。',
      '离线任务服务操作（按题意选择，无请求体，成功时输出响应正文）',
      ...service.map(({ method, path }) => `/bin/node /run/task-client.mjs ${method} ${path}`),
    ] : service ? [
      '离线浏览器可查看页面或点击按钮。两种操作都返回 JSON，含标题 title、正文 text 和当前可见按钮 buttons。',
      '/bin/node /run/task-client.mjs browser observe',
      '点击命令中的 ID 对应当前可见按钮的 id。',
      '/bin/node /run/task-client.mjs browser click ID',
    ] : []),
    ...(hasFiles ? [
      `工作目录为 ${trialDirectories.work}，以下路径均相对 ${trialDirectories.work}。`,
      '只读输入文件 ' + JSON.stringify(inputs),
    ] : []),
    ...(!daily ? [files.outputs.length
      ? '请仅生成以下' + (binary.length ? '' : ' UTF-8 ') + '文件 ' + JSON.stringify(files.outputs)
      : '无需生成交付文件。'] : []),
    ...(binary.length ? [
      '这些路径使用原始二进制字节，请用脚本读写，不要向模型打印或回传文件内容 ' + JSON.stringify(binary),
      daily ? '其他输入文件均为 UTF-8 文本。' : '其他文件均为 UTF-8 文本。',
    ] : []),
    (hasFiles ? '按需创建子目录。' : '') + `中间文件放到 ${trialDirectories.temporary}。`,
    ...(!daily && replyMode(files) === 'required' ? ['请按题面要求提交回答正文。'] : []),
    ...(!daily && replyMode(files) === 'forbidden' ? ['只交付文件，不提交回答正文。'] : []),
  ].join('\n')
}

async function checkedSocket(path?: string) {
  try {
    if (!path || !isAbsolute(path) || await realpath(path) !== path) throw new Error()
    const dir = await lstat(dirname(path))
    const target = await lstat(path)
    if (!dir.isDirectory() || dir.mode & 0o077 || dir.uid !== process.getuid?.() ||
        !target.isSocket() || target.uid !== dir.uid) throw new Error()
    return path
  } catch {
    throw new Error('无法确认本轮任务服务的专用套接字。')
  }
}

// The only writable bind is a provider's disposable repository. All other
// mounts are immutable. Deliverables still come exclusively from /work.
export async function stageInputFiles(root: string, files?: ActorFiles): Promise<string[]> {
  if (!files) return []
  const service = validatePublic(files)
  if (!service && files.serviceSocket !== undefined) throw new Error('未声明任务服务。')
  const socket = service && await checkedSocket(files.serviceSocket)
  const componentSocket = files.components && await checkedSocket(files.componentSocket)
  const runner = join(root, 'file-runner.ts')
  const names = Object.keys(files.inputs)
  const options = [
    '--ro-bind',
    runner,
    '/run/file-runner.ts',
  ]
  const config = { flag: 'wx', mode: 0o400 }
  for (const { source, target, writable } of files.mounts ?? []) {
    try {
      if (!isAbsolute(source) || source === '/' || await realpath(source) !== source) throw new Error()
      const info = await lstat(source)
      if (!info.isDirectory() && (target === '/repo' || !info.isFile())) throw new Error()
    } catch {
      throw new Error('任务环境挂载来源无效或不可用。')
    }
    options.push(writable ? '--bind' : '--ro-bind', source, target)
  }
  await writeFile(runner, runnerSource, config)
  if (socket || componentSocket) {
    const client = join(root, 'task-client.mjs')
    await writeFile(client, clientSource, config)
    options.push('--ro-bind', client, '/run/task-client.mjs')
  }
  if (socket) {
    const operations = join(root, 'task-operations.json')
    await writeFile(operations, JSON.stringify(service), config)
    options.push('--ro-bind', operations, '/run/task-operations.json', '--ro-bind', socket, '/run/task.sock')
  }
  if (componentSocket) {
    const tools = join(root, 'task-tools.json')
    const paths = files.components!.flatMap(({ id, tools }) => Object.keys(tools ?? {}).map(name => '/' + id + '/' + name))
    await writeFile(tools, JSON.stringify(paths), config)
    options.push('--ro-bind', tools, '/run/task-tools.json', '--ro-bind', componentSocket, '/run/component.sock')
  }
  for (const [i, path] of names.entries()) {
    const local = join(root, 'input-' + i)
    const value = files.inputs[path]
    await writeFile(local, own(files.encodings, path) ? Buffer.from(value, 'base64') : value, config)
    options.push('--ro-bind', local, '/work/' + path)
  }
  return options
}

// The trusted wrapper alone inherits fd 3. It requests collection after
// its child exits, so even a CLI with access to /run cannot consult a
// manifest to learn what to submit. No reference contents cross this link.
export function serveCollector(child: ChildProcess, files?: ActorFiles, hasInstructions = false) {
  if (!files) return
  const channel = child.stdio[3]
  if (!(channel instanceof Socket)) {
    child.kill('SIGKILL')
    return
  }
  const inputs = Object.keys(files.inputs)
  if (hasInstructions) inputs.push('AGENTS.md')
  const outputs = [...files.outputs]
  const binary = outputs.filter(path => own(files.encodings, path) === 'base64')
  channel.once('error', () => channel.destroy())
  channel.once('data', (ready: Buffer) => {
    if (ready.length !== 1 || ready[0] !== 1) return channel.destroy()
    channel.end(JSON.stringify({ inputs, outputs, binary }))
  })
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
