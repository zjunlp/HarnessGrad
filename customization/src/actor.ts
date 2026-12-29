import { ActorUnavailable, startupFailure } from './trial-failure.ts'
import { withThinking } from './thinking.ts'
import { actorWire } from './harness.ts'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { json } from 'node:stream/consumers'
import { requestProgress } from './actor-stream.ts'
import { fileURLToPath } from 'node:url'
import { temporaryDirectory } from './temporary.ts'
import type { Answer, Skill } from '../contract.ts'
import { commandEvidence, commandId, directReadPath } from './command-label.ts'
import { bubblewrap, installations } from './codex.ts'
import { executionRecorder, type ExecutionRecorder } from './execution-trace.ts'
import { codexMcpConfig, installedCodexMcp, mcpServerId } from './mcp.ts'
import type { Model } from './config.ts'
import { validateComponents, validateStoredComponents } from './components.ts'
import { stageComponents } from './stage-components.ts'
import { installedProject, type InstalledProject } from './deploy-files.ts'
import { stageTrialPython, systemPythonMasks } from './skill-package-mounts.ts'
import { answerCommandMounts } from './answer-commands.ts'
import {
  artifactReport,
  fileCommand,
  filePrompt,
  privateArtifacts,
  serveCollector,
  stageInputFiles,
  type ActorFiles,
} from './file-task.ts'
import { privateContent } from './planner-data.ts'
import { observedResource, projectInstructions } from './project-instructions.ts'
import { UnconfirmedArtifacts } from './unconfirmed-artifacts.ts'

export type ActorInput = {
  prompt: string
  files?: ActorFiles
  skill?: { name: string; markdown: string }
  skills?: Skill[]
  dependencySha256?: string
  [installedProject]?: InstalledProject
  harnessBin?: string
  harnessVersion?: string
  launcher?: string
  signal: AbortSignal
  model: Model
  postModel?: typeof postAnswer
  beforeSend?: () => void
  onActivity: import('./activity.ts').Progress
  onTrace?: (trace: import('./diagnosis-contract.ts').ExecutionTrace) => void
  // Only set true for authorized public development or installation trials.
  // Private validation executions must never persist raw stdout/stderr in ExecutionTrace.
  captureDiagnostics?: boolean
}

type ActorResult = Omit<Answer, 'durationMs'>
export { scriptExecution } from './command-label.ts'

export function responsesUrl(baseUrl: string) {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new Error('答题模型地址无效。')
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('答题模型需使用 HTTPS 或本地回环地址。')
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('答题模型地址无效。')
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|responses)$/, '')
  const glm = url.origin === 'https://open.bigmodel.cn' && path === '/api/paas/v4'
  url.pathname = (glm ? '/api/v1' : path) + '/responses'
  return url
}

type InputItem = {
  type: string
  output?: string
  content?: { text?: string }[]
  call_id?: string
  name?: string
  arguments?: string
}

// Ordinary Skills and tools use the installed SKILL.md. For a template
// or reference only the separately delivered resource counts as a read.
export function readTarget(skill: Skill) {
  return skill.kind === 'reference' || skill.kind === 'template' ? skill.entry : 'SKILL.md'
}

export function completeEntry(skill: Skill, text: string) {
  if (skill.kind === 'reference' || skill.kind === 'template') return observedResource(skill, text)
  const body = skill.markdown.replaceAll('\r\n', '\n').trim()
  return !!body && text.replaceAll('\r\n', '\n').trim() === body
}

// Preserve safe, declared deliverables on interrupted responses. A partial
// answer and the provider stream are never returned as task output.
export function incompleteResponse(message: string, report: ReturnType<typeof artifactReport>, key: string) {
  if (report && Object.keys(report.artifacts).length && !privateArtifacts(report, key))
    return new UnconfirmedArtifacts(message, report)
  return new Error(message)
}

export type ReadCheck = (text: string) => boolean

// A single cat may name several Skills. Validate every operand and compare
// the whole concatenation, so a copied body in an unrelated file is useless.
export function readCommand(
  cmd: string,
  skill: Skill,
  installed: Skill[],
  workdir = '/work',
): ReadCheck | undefined {
  const target = readTarget(skill)
  if (!target) return
  const expected = '/work/.agents/skills/' + skill.name + '/' + target
  if (directReadPath(cmd, workdir) === expected) return (text) => completeEntry(skill, text)
  if (target !== 'SKILL.md' || /[\r\n]/.test(cmd)) return
  const [reader, ...files] = cmd.trim().split(/[ \t]+/)
  if (!/^(?:\/(?:usr\/)?bin\/)?cat$/.test(reader) || files.length < 2 || files.length > installed.length)
    return
  const paths = files.map((file) => directReadPath('cat ' + file, workdir))
  if (!paths.includes(expected) || new Set(paths).size !== paths.length) return
  const bodies: string[] = []
  for (const path of paths) {
    const component = installed.find((s) => path === '/work/.agents/skills/' + s.name + '/SKILL.md')
    if (!component) return
    bodies.push(component.markdown)
  }
  return (text) => text.replaceAll('\r\n', '\n').trim() === bodies.join('').replaceAll('\r\n', '\n').trim()
}

function entryRead(items: InputItem[], skill: Skill, installed: Skill[]) {
  const calls = new Map<string, ReadCheck>()
  for (const item of items) {
    if (!item.call_id) continue
    if (item.type === 'function_call') {
      calls.delete(item.call_id)
      if (item.name !== 'exec_command' || !item.arguments) continue
      try {
        const { cmd, workdir = '/work' } = JSON.parse(item.arguments)
        if (typeof cmd !== 'string' || typeof workdir !== 'string') continue
        const check = readCommand(cmd, skill, installed, workdir)
        if (check) calls.set(item.call_id, check)
      } catch {
        /* Incomplete tool arguments are not evidence. */
      }
    }
    if (item.type !== 'function_call_output') continue
    const check = calls.get(item.call_id)
    calls.delete(item.call_id)
    if (!check || typeof item.output !== 'string') continue
    const separator = '\nOutput:\n'
    const start = item.output.indexOf(separator)
    if (
      start >= 0 &&
      /^Process exited with code 0$/m.test(item.output.slice(0, start)) &&
      check(item.output.slice(start + separator.length))
    )
      return true
  }
  return false
}

export function observedSkill(items: InputItem[], skill: Skill, prompt: string, installed = [skill]) {
  if (skill.kind === 'instruction') {
    const marker = projectInstructions([skill])!.trim()
    return items.some(
      (item) =>
        item.type === 'message' &&
        Array.isArray(item.content) &&
        item.content.some(
          ({ text }) => text?.startsWith('# AGENTS.md instructions for /work\n') && text.includes(marker),
        ) &&
        item.content.some(({ text }) => text?.startsWith('<environment_context>')),
    )
  }
  if (entryRead(items, skill, installed)) return true
  if (skill.kind === 'reference' || skill.kind === 'template') return false
  // A native expansion must come from a request explicitly invoking this Skill.
  if (!prompt.includes('$' + skill.name)) return false
  const body = skill.markdown.trim()
  const path = '<path>/work/.agents/skills/' + skill.name + '/SKILL.md</path>'
  return items.some((item) => {
    return (
      item.type === 'message' &&
      Array.isArray(item.content) &&
      item.content.some(
        ({ text }) =>
          text?.startsWith('<skill>') && text.includes(path) && text.includes(body) && !prompt.includes(text),
      )
    )
  })
}

type AdvertisedTool = { type: string; name: string; tools?: AdvertisedTool[] }
type RelayState = {
  started: boolean
  skills: Skill[]
  recorder: ExecutionRecorder
  unavailable?: boolean
  failure?: string
  blockedError?: Error
}

// Codex's completed command event omits workdir. Match relative operands to
// the tool arguments seen in the relay without retaining private command text.
function observeWorkdirs(items: InputItem[], projectCommands: Map<string, boolean>) {
  for (const item of items) {
    if (item.type !== 'function_call' || item.name !== 'exec_command' || !item.arguments) continue
    try {
      const { cmd, workdir = '/work' } = JSON.parse(item.arguments)
      if (typeof cmd !== 'string' || !cmd.includes('.agents/skills/')) continue
      const id = commandId(cmd)
      // Identical invocations from different directories are ambiguous.
      const project = ['/work', '/work/', '.', './'].includes(workdir)
      projectCommands.set(id, project && projectCommands.get(id) !== false)
    } catch {
      /* Incomplete tool arguments cannot establish a working directory. */
    }
  }
}

// Only the host knows the provider URL and credentials. The nested
// command sandbox cannot open sockets. Never forward a guest header or redirect.
export function postAnswer(url: URL, body: string, model: Model, signal: AbortSignal) {
  return fetch(url, {
    method: 'POST',
    signal,
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + model.apiKey,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body,
  })
}

function modelRelay({ model, signal, onActivity, prompt, beforeSend, postModel = postAnswer }: ActorInput, state: RelayState) {
  const url = responsesUrl(model.baseUrl)
  const request = requestProgress(signal, onActivity, state.recorder.meter)
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end()
    if (state.failure) return res.writeHead(state.blockedError ? 403 : 400).end()
    let progress
    try {
      const body = (await json(req)) as {
        model: string
        stream: boolean
        input: InputItem[]
        tools?: AdvertisedTool[]
      }
      if (body.model !== model.model || body.stream !== true || !Array.isArray(body.input)) {
        return res.writeHead(400).end()
      }
      if (!state.started) onActivity('正在处理试用任务。')
      state.started = true
      observeWorkdirs(body.input, state.recorder.projectCommands)
      for (const tool of body.tools ?? []) {
        if (tool.type !== 'namespace') continue
        const service = state.skills.find((s) => s.kind === 'mcp' && tool.name === 'mcp__' + mcpServerId(s.name))
        if (!service) continue
        for (const fn of tool.tools ?? []) {
          if (fn.type === 'function')
            state.recorder.mcp.advertise(tool.name + '/' + fn.name, { component: service.name, entry: fn.name })
        }
      }
      const missing = state.recorder.mcp.missing()
      if (missing) {
        state.failure = 'Codex ' + missing
        return res.writeHead(400).end()
      }
      for (const skill of state.skills) {
        if (!state.recorder.reads.has(skill.name) && observedSkill(body.input, skill, prompt, state.skills)) {
          state.recorder.reads.add(skill.name)
          if (skill.kind === 'instruction') onActivity('已载入项目指令 ' + skill.name + '。')
          else {
            const entry = readTarget(skill)
            onActivity('已读取 ' + skill.name + '/' + entry + '。')
          }
        }
      }
      if (beforeSend) {
        try {
          beforeSend()
        } catch (error) {
          const err = error instanceof Error ? error : new Error('当前外发策略已阻止答题模型请求。')
          state.blockedError = err
          state.failure = err.message
          if (!res.destroyed && !res.writableEnded) res.writeHead(403).end()
          return
        }
      }
      progress = request()
      const response = await postModel(url, JSON.stringify(withThinking(body, model, 'openai-responses', 'codex')), model, signal)
      if (!response.ok || !response.body) {
        state.unavailable = [401, 403, 404].includes(response.status)
        state.failure = '答题模型接口返回 HTTP ' + response.status + '，请检查模型配置。'
        await response.body?.cancel()
        if (!res.destroyed && !res.writableEnded) res.writeHead(502).end()
        return
      }
      if (res.destroyed || res.writableEnded) {
        await response.body.cancel()
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await progress.stream(response.body, res)
    } catch {
      if (signal.aborted) return
      // Codex closes a response stream as soon as it sees response.completed.
      // A transport close after this point must not invalidate a completed turn.
      if (!res.headersSent) state.failure ??= '答题模型连接中断，请检查模型地址和网络。'
      if (res.destroyed || res.writableEnded) return
      if (!res.headersSent) res.writeHead(502)
      res.end()
    } finally {
      progress?.end(!!state.failure)
    }
  })
}

async function sandbox(root: string, codex: string, skills: Skill[], files?: ActorFiles, dependencySha256?: string, installed?: InstalledProject) {
  const vendor = dirname(dirname(codex))
  const bridge = fileURLToPath(new URL('./actor-bridge.ts', import.meta.url))
  const instructions = projectInstructions(skills)
  const launcher = installed ? installed.launcher : await stageTrialPython(root, skills, dependencySha256)
  // Bind only the runtime and the disposable inputs. The empty skills mount
  // suppresses Codex's bundled skills on both sides of the comparison.
  return [
    '--unshare-user',
    '--unshare-net',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--cap-drop',
    'ALL',
    '--new-session',
    '--die-with-parent',
    '--clearenv',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--size',
    '67108864',
    '--tmpfs',
    '/tmp',
    '--size',
    '67108864',
    '--tmpfs',
    '/home',
    '--ro-bind',
    '/usr/lib',
    '/usr/lib',
    '--ro-bind',
    '/usr/lib64',
    '/usr/lib64',
    ...systemPythonMasks(root),
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--symlink',
    '../bin',
    '/usr/bin',
    ...answerCommandMounts(process.execPath),
    '--ro-bind',
    codex,
    '/bin/codex',
    '--ro-bind',
    join(vendor, 'bin/codex-code-mode-host'),
    '/bin/codex-code-mode-host',
    '--ro-bind',
    join(vendor, 'codex-path/rg'),
    '/bin/rg',
    // Codex verifies its nested sandbox helper against this release's digest.
    // HG_BWRAP_BIN selects the outer launcher, which may be a different build.
    '--ro-bind',
    join(vendor, 'codex-resources/bwrap'),
    '/codex-resources/bwrap',
    ...(installed && skills.some(skill => skill.kind === 'mcp') ? ['--symlink', '/codex-resources/bwrap', '/bin/bwrap'] : []),
    '--ro-bind',
    bridge,
    '/run/actor-bridge.ts',
    '--ro-bind',
    join(root, 'model.sock'),
    '/run/model.sock',
    '--ro-bind',
    join(root, 'config.toml'),
    '/home/actor/.codex/config.toml',
    '--ro-bind',
    join(root, 'empty'),
    '/home/actor/.codex/skills',
    // Python helpers can process task data in scratch space. No writable
    // workspace mount points at the host, and the Skill bundle stays immutable.
    '--size',
    '67108864',
    '--tmpfs',
    '/work',
    '--ro-bind',
    join(installed?.project ?? root, '.agents'),
    '/work/.agents',
    ...(instructions ? ['--ro-bind', join(installed?.project ?? root, 'AGENTS.md'), '/work/AGENTS.md'] : []),
    ...(await stageInputFiles(root, files)),
    '--remount-ro',
    '/',
    '--chdir',
    '/work',
    '--setenv',
    'PATH',
    '/bin',
    '--setenv',
    'SHELL',
    '/bin/bash',
    '--setenv',
    'HOME',
    '/home/actor',
    '--setenv',
    'CODEX_HOME',
    '/home/actor/.codex',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--setenv',
    'TOKIO_WORKER_THREADS',
    '2',
    '--setenv',
    'PYTHONDONTWRITEBYTECODE',
    '1',
    '--setenv',
    'PYTHONNOUSERSITE',
    '1',
    '--',
    '/bin/prlimit',
    '--nproc=2048',
    ...(launcher ? [launcher] : []),
    ...fileCommand(['/bin/node', '--experimental-strip-types', '/run/actor-bridge.ts', '--scratch',
      ...(files?.mounts?.some(m => m.target === '/repo' && m.writable) ? ['--repo'] : [])], files),
  ]
}

async function invoke(
  root: string,
  codex: string,
  bwrap: string,
  { prompt, signal, onActivity, files, model, dependencySha256, [installedProject]: installed }: ActorInput,
  state: RelayState,
) {
  signal.throwIfAborted()
  const task = filePrompt(prompt, files)
  const args = await sandbox(root, codex, state.skills, files, dependencySha256, installed)
  signal.throwIfAborted()
  const child = spawn(bwrap, args, {
    env: {},
    cwd: root,
    signal,
    killSignal: 'SIGKILL',
    stdio: ['pipe', 'pipe', 'pipe', files ? 'pipe' : 'ignore'],
  })
  child.stderr?.on('data', (chunk) => state.recorder.stderr(chunk, root))
  serveCollector(child, files, state.skills.some(skill => skill.kind === 'instruction'))
  const closed = new Promise<number | null>((resolve) => {
    child.once('error', () => child.kill('SIGKILL'))
    child.once('close', resolve)
  })
  child.stdin!.on('error', () => child.kill('SIGKILL')).end(task)
  let output = ''
  let completed = false
  let report: ReturnType<typeof artifactReport>
  let invalid = false
  const { recorder } = state
  for await (const line of createInterface({ input: child.stdout! })) {
    if (!line) continue
    // Start events establish timing only. Only completed items can count
    // towards the submitted answer or successful tool evidence.
    try {
      const event = JSON.parse(line)
      const { type, item } = event
      if (files && type === 'file.artifacts') report = artifactReport(files, event, model.apiKey)
      if (files && type === 'file.invalid') invalid = true
      if (type === 'turn.completed') completed = true
      if (type === 'item.started') {
        if (item.type === 'command_execution') {
          const label = commandEvidence(item.command ?? '', state.skills)
          recorder.start(item.id, 'shell', label.relative ? label.command.split(' ')[0] : label.command, item.command)
        }
        if (item.type === 'mcp_tool_call') recorder.start(item.id, 'mcp', undefined, item.arguments)
        if (item.type === 'file_change') recorder.start(item.id, 'patch')
      }
      if (type === 'item.completed' && item.type === 'file_change')
        recorder.local(item.id, 'patch', item.status === 'completed' ? 'succeeded'
          : item.status === 'failed' ? 'failed' : 'unknown')
      if (type === 'item.completed' && item.type === 'mcp_tool_call') {
        const failed = item.status === 'failed' || item.error || item.result?.isError || item.result?.is_error
        const status = failed
          ? 'failed'
          : item.status === 'completed' && item.result
            ? 'succeeded'
            : 'unknown'
        recorder.service(item.id, 'mcp__' + item.server + '/' + item.tool, status, undefined, item.error?.message ?? item.result, item.arguments)
      }
      if (type === 'item.completed' && item.type === 'command_execution') {
        const { command, relative } = commandEvidence(item.command, state.skills)
        const exitCode = Number.isSafeInteger(item.exit_code) ? item.exit_code : null
        recorder.shell(item.id, {
          command, relative, request: item.command, exitCode, failed: item.status === 'failed', cwd: 'unknown',
        }, item.aggregated_output)
      }
      if (type === 'item.completed' && item.type === 'agent_message' && item.phase !== 'commentary') {
        output = item.text
      }
    } catch {
      recorder.gap()
    }
  }
  const code = await closed
  signal.throwIfAborted()
  const incomplete = (message: string) =>
    incompleteResponse(message, invalid ? undefined : report, model.apiKey)
  if (state.failure) {
    if (state.blockedError) throw state.blockedError
    const error = incomplete(state.failure)
    throw state.unavailable ? new ActorUnavailable(error) : error
  }
  if (!state.started) throw startupFailure('Codex', state.skills, child.pid !== undefined)
  if (!completed) throw incomplete('答题模型未返回完整答复，Responses 连接在确认完成前结束。请重新试用。')
  if (files && (invalid || !report))
    throw new Error('无法回收交付文件，请核对文件编码并仅提交普通文件，不要使用链接。')
  // A completed turn can legitimately contain no final text. Let the
  // evaluator judge the submission and retain any execution evidence.
  if (code !== 0 || typeof output !== 'string')
    throw incomplete('Codex 未返回完整答复，请检查答题模型的 Responses 接口。')
  return { output, ...recorder.evidence(), report }
}

export async function runActor(input: ActorInput): Promise<ActorResult> {
  input.signal.throwIfAborted()
  actorWire('codex', input.model.wireApi)
  const codex = input.harnessBin ?? process.env.HG_CODEX_BIN
  if (process.platform !== 'linux' || !codex || !isAbsolute(codex))
    throw new ActorUnavailable(new Error('需要 Linux 和 HG_CODEX_BIN 绝对路径。'))
  const bwrap = input.launcher ?? bubblewrap(codex)
  if ((input.harnessVersion !== undefined || codex !== process.env.HG_CODEX_BIN) &&
      !installations(() => bwrap, codex).some(({ bin, version }) =>
        bin === codex && (input.harnessVersion === undefined || input.harnessVersion === version))) {
    throw new ActorUnavailable(new Error('所选 Codex 版本未安装。'))
  }
  const { skill, model, onActivity } = input
  if (skill && input.skills) throw new Error('请只提供一组技能。')
  if (input.skills?.length) {
    if (input[installedProject]) validateStoredComponents(input.skills, 'codex')
    else validateComponents(input.skills, 'codex')
  }
  if (
    skill &&
    (skill.name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || !skill.markdown.trim())
  ) {
    throw new Error('技能名称或内容无效。')
  }
  const done = new AbortController()
  const signal = AbortSignal.any([input.signal, done.signal])
  const skills = input.skills ?? (skill ? [{ name: skill.name, markdown: skill.markdown, summary: '' }] : [])
  const recorder = executionRecorder('codex', input, skills)
  const state: RelayState = { started: false, skills, recorder }
  let completed = false
  const relay = modelRelay({ ...input, signal }, state)
  const root = await temporaryDirectory('hg-actor-', 'model.sock')
  try {
    await mkdir(join(root, 'empty'))
    if (!input[installedProject]) {
      // Preserve the bare Codex baseline without creating a skills directory.
      if (state.skills.length) await stageComponents(root, state.skills, projectInstructions(state.skills))
      else await mkdir(join(root, '.agents'))
    }
    await writeFile(
      join(root, 'config.toml'),
      `model = ${JSON.stringify(model.model)}
model_provider = "customization"
developer_instructions = "${input.files?.components
  ? 'Task materials are in the prompt, /work and the listed task environment tools and paths. Your working directory is /work.'
  : 'All task-specific inputs and any installed project Skills are in the prompt or under /work. Search only there for task materials. Other directories contain no additional business data.'}"
approval_policy = "never"
web_search = "disabled"
check_for_update_on_startup = false
analytics.enabled = false
feedback.enabled = false
[features]
omit_skill_descriptions = false
apps = false
plugins = false
goals = false
multi_agent = false
[model_providers.customization]
name = "customization"
base_url = "http://127.0.0.1:7240/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
${input[installedProject] ? installedCodexMcp(input[installedProject].project, skills) : codexMcpConfig(skills, '/work')}
`,
    )
    relay.listen(join(root, 'model.sock'))
    await once(relay, 'listening')
    onActivity('已创建独立工作目录。')
    const { output, report, ...evidence } = await invoke(root, codex, bwrap, input, state)
    if (privateArtifacts(report, model.apiKey)) throw new Error('交付文件含敏感信息，未展示。')
    if (privateContent(output, model.apiKey)) {
      throw new Error('模型答复含敏感信息，未展示。')
    }
    completed = true
    const skillRead = skills.length ? state.recorder.reads.size > 0 : null
    if (input.skills || input.harnessBin || input.files) {
      return { output, skillRead, skillReads: [...state.recorder.reads], ...evidence, ...report }
    }
    return { output, skillRead, ...(evidence.usage && { usage: evidence.usage }) }
  } finally {
    done.abort()
    relay.close()
    relay.closeAllConnections()
    try {
      recorder.publish(state.started, completed)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
}
