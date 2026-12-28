import { FileValidationError } from './file-validation.ts'
import { lstat, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { Socket } from 'node:net'
import type { ChildProcess } from 'node:child_process'
import type { Answer, Check, FileTask, TaskRoute, Verdict } from '../contract.ts'
import type { ActorInput } from './actor.ts'
import type { Finding } from './evaluation/types.ts'
import { validName } from './environments/catalog.ts'
import type { ComponentMount, TaskTools } from './environments/component.ts'
import { compareFile, validateExpectedFile } from './file-content.ts'
import { fileEvaluator, isBase64 } from './file-evaluator.ts'
import { collectablePath } from './project-file-path.ts'
import { deliveryInventory, deliveryPaths, openCollection, fileCoverage, fileEntry as own, fileInstructions, presenceOnlyIssue, replyMode, trialDirectories } from './file-contract.ts'
import { privateContent } from './planner-data.ts'
import { publicService, validateTaskService } from './service-contract.ts'

const pathSource = readFileSync(new URL('./project-file-path.ts', import.meta.url))
const runnerSource = readFileSync(new URL('./file-runner.ts', import.meta.url))
const clientSource = readFileSync(new URL('./task-client.mjs', import.meta.url))
// Host-side adapter input. Collection paths are private in a daily scenario.
export type ActorFiles = Pick<FileTask, 'inputs' | 'encodings' | 'reply' | 'actorView' | 'outputMode'> & {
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

function validateFiles(files: ActorFiles, hasEnvironment: boolean) {
  if (files.actorView !== undefined && files.actorView !== 'daily' && files.actorView !== 'instructed')
    throw new FileValidationError('答题环境只支持日常请求或显式交付说明。')
  if (files.outputMode !== undefined && files.outputMode !== 'open' && files.outputMode !== 'fixed')
    throw new FileValidationError('请指定开放收件或固定交付路径。')
  if (!record(files.inputs) || !Array.isArray(files.outputs) ||
      (!hasEnvironment && !openCollection(files) && !files.outputs.length && !Object.keys(files.inputs).length))
    throw new FileValidationError('请提供至少一个输入文件或交付路径。')
  if (files.reply !== undefined && !['optional', 'required', 'forbidden'].includes(files.reply))
    throw new FileValidationError('请指定有效的正文要求。')
  if (!openCollection(files) && !files.outputs.length && replyMode(files) === 'forbidden')
    throw new FileValidationError('禁止提交正文时请指定交付文件。')
  const paths = [...Object.keys(files.inputs), ...files.outputs]
  validatePaths(paths)
  if (openCollection(files) && files.outputs.some(path => !collectablePath(path)))
    throw new FileValidationError('目标路径不在开放收件范围内。确有此命名要求时请用 outputMode=fixed。')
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
  validateFiles({ inputs: task.inputs, outputs: paths, encodings: task.encodings, reply: task.reply, actorView: task.actorView, outputMode: task.outputMode },
    task.service !== undefined || task.environment !== undefined)
  if (Object.keys(task.outputs).some(path => !paths.includes(path)))
    throw new FileValidationError('参考文件必须对应已声明的交付路径。')
  const conflict = presenceOnlyIssue(task)
  if (conflict) throw new FileValidationError(conflict)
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
    ...(check.fileTask.outputMode && { outputMode: check.fileTask.outputMode }),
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
  const { inputs, actorView, encodings, service, browser } = files
  const daily = actorView === 'daily'
  const hidePaths = daily || openCollection(files)
  const visible = encodings && Object.fromEntries(Object.entries(encodings)
    .filter(([path]) => !hidePaths || Object.hasOwn(inputs, path)))
  return {
    inputs,
    outputs: fileInstructions(files).promptedPaths,
    ...(daily && { actorView }),
    ...(!daily && { reply: replyMode(files) }),
    ...(visible && (!hidePaths || Object.keys(visible).length) && { encodings: visible }),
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

export function comparedArtifact(
  files: FileTask, answer: FileSubmission, path: string, expectedEncoding?: 'base64',
) {
  const value = answer.artifacts![path]
  const encodeText = expectedEncoding && openCollection(files) && !own(answer.artifactEncodings, path)
  const issue = submittedFileIssue(answer, path, encodeText ? undefined : expectedEncoding)
  return { issue, value: encodeText && !issue ? Buffer.from(value).toString('base64') : value }
}

export function replyIssue(task: FileTask, answer: FileSubmission) {
  const mode = replyMode(task)
  if (mode === 'required' && !answer.output.trim()) return '未提交要求的回答正文。'
  if (mode === 'forbidden' && answer.output.trim()) return '要求仅交付文件，但提交了回答正文。'
}

export function gradeDelivery(
  task: FileTask, answer: FileSubmission, coverage: ReturnType<typeof fileCoverage>,
): Pick<Finding, 'status' | 'reason' | 'outcome' | 'presenceOnly'> {
  const { present, missing, extra } = deliveryInventory(task, answer)
  const { unchecked, onlyPresence } = coverage
  const open = openCollection(task)
  const violations = [
    replyIssue(task, answer),
    open && (task.reply === 'forbidden' || missing.length) && !present.length && extra === 0 && '未提交任何文件。',
    !open && missing.length && '缺少 ' + missing.length + ' 个文件「' + missing.join('」、「') + '」。',
    !open && extra && '多交了 ' + extra + ' 个未要求的文件。',
  ].filter(Boolean)
  // A text answer can be checked without proving anything about an optional workspace.
  const needsInventory = !open || coverage.paths.length || task.reply === 'forbidden'
  const unavailable = needsInventory && extra === null ? '未取得有效的交付文件清单。' : ''
  if (violations.length) return { status: 'fail', reason: violations.join('') + unavailable }
  if (unavailable) return { status: 'uncertain', outcome: 'error', reason: unavailable }
  if (open && (missing.length || (extra && needsInventory && !present.length)))
    return { status: 'uncertain', reason: [
      extra && '有 ' + extra + ' 项无法安全或完整收取。',
      missing.length && '实际文件与核对路径「' + missing.join('」、「') + '」无法对应，尚未核实。',
    ].filter(Boolean).join('') }
  if (unchecked.length)
    return { status: 'uncertain', reason: '已交付「' + present.join('」、「') +
      '」。缺少内容判据，尚未核对「' + unchecked.join('」、「') + '」。' }
  if (onlyPresence)
    return { status: 'pass', presenceOnly: true, reason: '交付清单符合要求，按约定不单独核对文件内容。' }
  return { status: 'pass', reason: '交付形式符合要求。' }
}

export function gradeFiles(check: Pick<Check, 'fileTask'>, answer: FileSubmission): Verdict {
  if (!check.fileTask) return { status: 'uncertain', reason: '缺少文件验收条件。' }
  try {
    validateFileTask(check.fileTask)
  } catch {
    return { status: 'uncertain', reason: '期望文件或交付路径无效，请修正文件验收条件。' }
  }
  const { outputs, encodings, evaluators } = check.fileTask
  const scope = fileCoverage(check.fileTask, Object.keys(outputs).map(path => ({ path })))
  const delivery = gradeDelivery(check.fileTask, answer, scope)
  const actual = answer.artifacts ?? {}
  if (!record(actual)) return delivery
  const differences: string[] = []
  // Finish checking every declared output even if the file set is wrong.
  // Only requested paths may be named. Never read an unrequested artifact.
  for (const name of scope.checked) {
    if (!Object.hasOwn(actual, name)) continue
    const expected = outputs[name]
    const encoding = own(encodings, name)
    const { issue, value } = comparedArtifact(check.fileTask, answer, name, encoding)
    const difference = issue ?? compareFile(name, expected, value, fileEvaluator(name, own(evaluators, name), encoding))
    if (difference) differences.push('「' + name + '」' + difference)
  }
  const total = scope.paths.length
  if (delivery.status === 'fail' || differences.length) {
    const passed = scope.paths.filter(name => Object.hasOwn(actual, name) && !scope.unchecked.includes(name)).length - differences.length
    const reasons = total ? [openCollection(check.fileTask)
      ? `按 ${total} 个路径核对，${passed} 个符合要求。`
      : `要求交付 ${total} 个文件，${passed} 个符合要求。`] : []
    if (delivery.status !== 'pass') reasons.push(delivery.reason)
    return { status: 'fail', reason: reasons.concat(differences).join('') }
  }
  if (delivery.status === 'uncertain' || delivery.presenceOnly) return delivery
  if (!total) return { status: 'uncertain', reason: '已核对交付形式，仍缺少内容判据。' }
  return {
    status: 'pass',
    reason: '已核对全部 ' + total + ' 个文件的交付情况，' + scope.checked.length + ' 个文件内容符合要求。',
  }
}

export function filePrompt(prompt: string, files?: ActorFiles): string {
  if (!files) return prompt
  const service = validatePublic(files, true)
  const daily = files.actorView === 'daily'
  const open = openCollection(files)
  const { promptedPaths, promptedReply } = fileInstructions(files)
  const binary = Object.keys(visibleFiles(files)?.encodings ?? {}).filter(path => !open || Object.hasOwn(files.inputs, path))
  const inputs = Object.keys(files.inputs)
  const hasFiles = daily || open || files.outputs.length > 0 || inputs.length > 0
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
    ...(!daily && !open ? [promptedPaths.length
      ? '请仅生成以下' + (binary.length ? '' : ' UTF-8 ') + '文件 ' + JSON.stringify(promptedPaths)
      : '无需生成交付文件。'] : []),
    ...(binary.length ? [
      '这些路径使用原始二进制字节，请用脚本读写，不要向模型打印或回传文件内容 ' + JSON.stringify(binary),
      daily || open ? '其他输入文件均为 UTF-8 文本。' : '其他文件均为 UTF-8 文本。',
    ] : []),
    (hasFiles ? '按需创建子目录。' : '') + `中间文件放到 ${trialDirectories.temporary}。`,
    ...(promptedReply === 'required' ? ['请按题面要求提交回答正文。'] : []),
    ...(promptedReply === 'forbidden' ? ['只交付文件，不提交回答正文。'] : []),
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
  const paths = join(root, 'project-file-path.ts')
  const names = Object.keys(files.inputs)
  const options = [
    '--ro-bind',
    runner,
    '/run/file-runner.ts',
    '--ro-bind', paths, '/run/project-file-path.ts',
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
  await writeFile(paths, pathSource, config)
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
  const binary = openCollection(files) ? [] : outputs.filter(path => own(files.encodings, path) === 'base64')
  channel.once('error', () => channel.destroy())
  channel.once('data', (ready: Buffer) => {
    if (ready.length !== 1 || ready[0] !== 1) return channel.destroy()
    channel.end(JSON.stringify({ inputs, outputs, binary, open: openCollection(files) }))
  })
}

export function fileCommand(command: string[], files?: ActorFiles): string[] {
  return files ? ['/bin/node', '--experimental-strip-types', '/run/file-runner.ts', ...command] : command
}

// Validate the sandbox protocol before data is persisted or sent to another model.
export function artifactReport(files: ActorFiles, event: Record<string, unknown>, key?: string) {
  const { artifacts, extraArtifactCount, encoded = [] } = event
  const open = openCollection(files)
  if (!record(artifacts) || !Number.isSafeInteger(extraArtifactCount) ||
      typeof extraArtifactCount !== 'number' || extraArtifactCount < 0 ||
      !Array.isArray(encoded) || encoded.some(key => !open || typeof key !== 'string' || !Object.hasOwn(artifacts, key)))
    return
  const expected = new Set(files.outputs)
  const detected = new Set(encoded)
  const binary: string[] = []
  const artifactOmissions: NonNullable<Answer['artifactOmissions']> = {}
  let omitted = extraArtifactCount
  if (open && (event.omissions !== undefined || omitted)) {
    if (!record(event.omissions)) return
    for (const [reason, count] of Object.entries(event.omissions)) {
      if (!['path', 'type', 'read', 'size'].includes(reason) ||
          typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return
      artifactOmissions[reason as keyof typeof artifactOmissions] = count
    }
    if (Object.values(artifactOmissions).reduce((sum, count) => sum + count, 0) !== omitted) return
  }
  const kept: [string, string][] = []
  for (const [name, body] of Object.entries(artifacts)) {
    if (open ? !collectablePath(name) || Object.hasOwn(files.inputs, name) : !expected.has(name)) return
    const bytes = open ? detected.has(name) : !!own(files.encodings, name)
    if (bytes ? !isBase64(body) : !text(body)) return
    if (open && (privateContent([name, body], key) || (bytes && privateBytes(body, key)))) {
      artifactOmissions.private = (artifactOmissions.private ?? 0) + 1
      omitted++
      continue
    }
    if (bytes) binary.push(name)
    kept.push([name, body])
  }
  const artifactEncodings: Record<string, 'base64'> = Object.fromEntries(binary.map(path => [path, 'base64']))
  return {
    artifacts: Object.fromEntries(kept), ...(binary.length && { artifactEncodings }),
    ...(omitted && { extraArtifactCount: omitted }), ...(open && omitted && { artifactOmissions }),
  }
}

export function privateBytes(body: string, key?: string) {
  return privateContent(Buffer.from(body, 'base64').toString('utf8').replaceAll('\0', ''), key)
}

// Encoded artifacts must pass the same credential/reasoning check as text.
// Binary data can legitimately contain zero bytes, including UTF-16 padding.
export function privateArtifacts(report: ReturnType<typeof artifactReport>, key: string) {
  if (!report) return false
  if (privateContent(report.artifacts, key)) return true
  return Object.keys(report.artifactEncodings ?? {}).some(name =>
    privateBytes(report.artifacts[name], key))
}
