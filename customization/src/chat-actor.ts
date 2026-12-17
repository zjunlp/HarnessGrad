import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { json } from 'node:stream/consumers'
import type { Answer, Skill } from '../contract.ts'
import { requestProgress } from './actor-stream.ts'
import { incompleteResponse, readTarget, scriptExecution, type ActorInput, type ReadCheck } from './actor.ts'
import { chatEndpoint } from './chat-endpoint.ts'
import { validateComponents } from './components.ts'
import { skillPackageMounts } from './dependency-runtime.ts'
import { artifactReport, fileCommand, filePrompt, privateArtifacts, stageInputFiles } from './file-task.ts'
import { nativeProjectFiles } from './fixed-runtime.ts'
import { harnessName } from './harness.ts'
import { mcpUsage, type RecordMcp } from './mcp-usage.ts'
import { privateContent } from './planner-data.ts'
import { projectInstructions } from './project-instructions.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'
import { withThinking } from './thinking.ts'
import { ActorUnavailable } from './trial-failure.ts'

export type { RecordMcp } from './mcp-usage.ts'

// Read helpers once, so a live process never mixes a sandbox layout and a script from different releases.
const shell = readFileSync(new URL('./native-shell.sh', import.meta.url))

export type ToolCall = { id: string; function: { name: string; arguments: string } }
export type Message = {
  role: string
  content: string | { type: string; text?: string }[] | null
  tool_calls?: ToolCall[]
  tool_call_id?: string
}
type State = {
  skills: Skill[]
  instructions?: string
  reads: Set<string>
  mcp: ReturnType<typeof mcpUsage>
  started: boolean
  unavailable?: boolean
  failure?: string
}

export type RecordCommand = (command: string, exitCode: number | null, failed?: boolean) => void

type Launch = { settings: string[]; argv: string[] }

type ChatTarget<Event> = {
  id: 'opencode' | 'pi'
  installation(bin?: string, version?: string, launcher?: string): { bin: string }
  localModel?: string
  tools: Set<string>
  bridge: Buffer
  sandbox(bin: string): string[]
  configure(root: string, input: ActorInput, instructions: string | undefined, skills: Skill[]): Promise<Launch> | Launch
  observed(messages: Message[], skill: Skill, state: State): boolean
  mcpTool(name: string, skills: Skill[]): { component: string; entry: string } | undefined
  decoder(skills: Skill[], record: RecordCommand, mcp: RecordMcp): {
    accept(event: Event): void
    result(): string | undefined
  }
}

export function messageText(message: Message) {
  const text = typeof message.content === 'string'
    ? message.content
    : message.content?.filter((part) => part.type === 'text').map((part) => part.text).join('')
  return (text ?? '').replaceAll('\r\n', '\n')
}

// A CLI tool's result, matched to its call, is the evidence. Seeing an entry
// in the skills index or repeating its text in a user message doesn't count.
export function observedRead(messages: Message[], checkCall: (call: ToolCall) => ReadCheck | undefined) {
  const pending = new Map<string, ReadCheck>()
  for (const message of messages) {
    if (message.role !== 'tool') pending.clear()
    if (message.role === 'assistant') {
      for (const call of message.tool_calls ?? []) {
        const check = checkCall(call)
        if (call.id && check) pending.set(call.id, check)
      }
    }
    if (message.role !== 'tool' || !message.tool_call_id) continue
    const check = pending.get(message.tool_call_id)
    pending.delete(message.tool_call_id)
    if (check?.(messageText(message))) return true
  }
  return false
}

// The CLI receives a dummy credential. Requests can only reach the selected
// host endpoint, with the model, tools and credentials chosen by the host.
function modelRelay<E>(input: ActorInput, state: State, target: ChatTarget<E>, endpoint: URL) {
  const name = harnessName(target.id)
  const { signal, model, onActivity } = input
  const request = requestProgress(signal, onActivity)
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    let progress
    try {
      const body = (await json(req)) as {
        model: string; stream: boolean; messages: Message[]; tools?: { type: string; function: { name: string } }[]
      }
      if (body.model !== (target.localModel ?? model.model) || body.stream !== true || !Array.isArray(body.messages) || state.failure)
        return res.writeHead(400).end()
      if (signal.aborted) return res.destroy()
      if (!state.started) onActivity(name + ' 正在处理试用任务。')
      state.started = true
      for (const skill of state.skills) {
        if (skill.kind === 'mcp' || state.reads.has(skill.name) ||
            !target.observed(body.messages, skill, state)) continue
        state.reads.add(skill.name)
        onActivity(skill.kind === 'instruction'
          ? name + ' 已从 AGENTS.md 加载项目指令 ' + skill.name + '。'
          : '已读取 ' + skill.name + '/' + readTarget(skill) + '。')
      }
      body.model = model.model
      // Some CLI builds also advertise worktree management even when denied.
      if (body.tools) body.tools = body.tools.filter((tool) => {
        if (tool.type !== 'function' || typeof tool.function?.name !== 'string') return false
        const id = tool.function.name
        return target.tools.has(id) || state.mcp.advertise(id, target.mcpTool(id, state.skills))
      })
      const missing = state.mcp.missing()
      if (missing) {
        state.failure = name + ' ' + missing
        return res.writeHead(400).end()
      }
      progress = request()
      const response = await fetch(endpoint, {
        method: 'POST',
        signal,
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + model.apiKey,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(withThinking(body, model, 'openai-completions', target.id)),
      })
      if (!response.ok || !response.body) {
        state.unavailable = [401, 403, 404].includes(response.status)
        state.failure = '答题模型接口返回 HTTP ' + response.status + '，请检查模型配置。'
        await response.body?.cancel()
        return res.writeHead(400).end()
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await progress.stream(response.body, res)
    } catch {
      if (signal.aborted || res.destroyed) return
      state.failure ??= '答题模型连接中断，请检查模型地址和网络。'
      if (!res.headersSent) res.writeHead(400)
      res.end()
    } finally {
      progress?.end(!!state.failure)
    }
  })
}

async function stage<E>(
  root: string, input: ActorInput, state: State, bin: string, bwrap: string, target: ChatTarget<E>,
) {
  const { skills, instructions } = state
  if (instructions) await writeFile(join(root, 'AGENTS.md'), instructions, { flag: 'wx', mode: 0o400 })
  await mkdir(join(root, 'empty'))
  await mkdir(join(root, 'agents/skills'), { recursive: true })
  for (const skill of skills) {
    const dir = join(root, 'agents/skills', skill.name)
    for (const [name, content] of Object.entries({ 'SKILL.md': skill.markdown, ...skill.files })) {
      const path = join(dir, name)
      await mkdir(dirname(path), { recursive: true })
      const executable = name.startsWith('scripts/') && name.endsWith('.py')
      await writeFile(path, content, { flag: 'wx', mode: executable ? 0o500 : 0o400 })
    }
  }
  await writeFile(join(root, 'shell'), shell, { flag: 'wx', mode: 0o500 })
  await writeFile(join(root, 'bridge.ts'), target.bridge, { flag: 'wx', mode: 0o400 })
  const options = execFileSync(bwrap, ['--help'], { env: {}, encoding: 'utf8' })
  const size = options.includes('--size') ? ['--size', '67108864'] : []
  if (skills.some((skill) => skill.kind === 'mcp') && !options.includes('--disable-userns'))
    throw new ActorUnavailable(new Error('本地 MCP 服务需要支持 --disable-userns 的 Bubblewrap，请检查 HG_BWRAP_BIN。'))
  const { argv, settings } = await target.configure(root, input, instructions, skills)
  const command = ['/bin/prlimit', '--nproc=2048', '/bin/node', '--experimental-strip-types', '/run/bridge.ts', ...argv]
  return [
    ...target.sandbox(bin),
    // Keep runtime scratch and the terminal's home separate from the task's /tmp.
    ...size, '--tmpfs', '/home', '--dir', '/home/actor',
    ...size, '--tmpfs', '/tmp',
    ...size, '--tmpfs', '/scratch', '--dir', '/scratch/home', '--dir', '/scratch/runtime',
    '--setenv', 'TMPDIR', '/scratch/runtime',
    '--setenv', 'SHELL', '/run/terminal/bash',
    ...settings,
    ...(options.includes('--disable-userns') ? ['--setenv', 'HG_DISABLE_USERNS', '1'] : []),
    ...(await skillPackageMounts(root, skills)),
    ...['prlimit', 'bash', 'sh', 'ls', 'cat', 'sed', 'grep', 'wc', 'head', 'tail', 'env', 'mkdir', 'python3']
      .flatMap((name) => ['--ro-bind', '/usr/bin/' + name, '/bin/' + name]),
    '--ro-bind', process.execPath, '/bin/node',
    '--ro-bind', bwrap, '/run/bwrap',
    '--ro-bind', join(root, 'shell'), '/run/terminal/bash',
    '--ro-bind', join(root, 'bridge.ts'), '/run/bridge.ts',
    '--ro-bind', join(root, 'model.sock'), '/run/model.sock',
    ...size, '--tmpfs', '/work',
    '--ro-bind', join(root, 'agents'), '/work/.agents',
    ...nativeProjectFiles(root, instructions),
    ...(await stageInputFiles(root, input.files, !!instructions)),
    '--remount-ro', '/', '--chdir', '/work', '--',
    ...fileCommand(command, input.files),
  ]
}

async function invoke<E>(root: string, input: ActorInput, state: State, bin: string, bwrap: string, target: ChatTarget<E>) {
  const name = harnessName(target.id)
  const { signal, files, onActivity } = input
  const prompt = filePrompt(input.prompt, files)
  const args = await stage(root, input, state, bin, bwrap, target)
  signal.throwIfAborted()
  const child = spawn(bwrap, args, {
    cwd: root, env: {}, signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  const stop = () => child.kill('SIGKILL')
  child.once('error', stop)
  child.stdin.once('error', stop).end(prompt)

  const commands: NonNullable<Answer['commands']> = []
  const executions: NonNullable<Answer['executions']> = []
  const record: RecordCommand = (command, exitCode, failed = false) => {
    commands.push({ command, exitCode })
    const script = scriptExecution(command, exitCode, failed)
    if (script) executions.push(script)
    if (!signal.aborted) onActivity('已执行 ' + command + (exitCode === null ? '' : '，退出码 ' + exitCode))
  }
  const decoder = target.decoder(state.skills, record, (tool, status, entry) => {
    const event = state.mcp.complete(tool, status, entry)
    if (event) executions.push(event)
  })
  let malformed = false
  let invalid = false
  let report: ReturnType<typeof artifactReport>
  // Split on LF only. Event strings can contain Unicode line separators.
  let pending = ''
  try {
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()!
      for (const line of lines) {
        if (!line) continue
        let event
        try {
          event = JSON.parse(line)
        } catch {
          malformed = true
          continue // Still collect the separate file runner receipt.
        }
        if (files && event.type === 'file.artifacts') {
          if (report) invalid = true
          report = artifactReport(files, event)
          if (!report) invalid = true
          continue
        }
        if (files && event.type === 'file.invalid') {
          invalid = true
          continue
        }
        decoder.accept(event)
      }
    }
  } catch {
    malformed = true
    stop()
  }
  const code = await closed
  signal.throwIfAborted()
  const incomplete = (message: string) =>
    incompleteResponse(message, invalid ? undefined : report, input.model.apiKey)
  if (state.failure) {
    const error = incomplete(state.failure)
    throw state.unavailable ? new ActorUnavailable(error) : error
  }
  if (!state.started)
    throw new ActorUnavailable(new Error(name + ' 隔离环境或终端启动检查失败，请检查底座、Bubblewrap 和系统权限。'))
  if (invalid) throw new Error('交付文件不安全或格式无效，请核对文件编码并仅提交普通文件。')
  // A normal stop may legitimately have no text, especially after a file write.
  const output = decoder.result()
  if (code !== 0 || pending || malformed || output === undefined)
    throw incomplete(name + ' 未返回完整答复，请检查答题模型的 Chat Completions 接口。')
  if (files && !report) throw new Error('未收到 ' + name + ' 的交付文件清单。')
  if (privateContent(output, input.model.apiKey) || privateArtifacts(report, input.model.apiKey))
    throw new Error('模型答复含敏感信息，未展示。')
  return { output, commands, ...(executions.length && { executions }), ...report }
}

export async function runChatActor<E>(input: ActorInput, target: ChatTarget<E>): Promise<Omit<Answer, 'durationMs'>> {
  const name = harnessName(target.id)
  input.signal.throwIfAborted()
  if (input.skill && input.skills) throw new Error('请只提供一组技能。')
  const skills = input.skills ?? (input.skill ? [{ ...input.skill, summary: '' }] : [])
  if (skills.length) validateComponents(skills, target.id)
  const endpoint = chatEndpoint(input.model.baseUrl)
  let bin: string
  let bwrap: string
  try {
    bwrap = input.launcher ?? nativeBubblewrap()
    bin = target.installation(input.harnessBin, input.harnessVersion, bwrap).bin
  } catch (cause) {
    throw new ActorUnavailable(cause instanceof Error ? cause : new Error('所选 ' + name + ' 版本不可用。'))
  }
  const done = new AbortController()
  const signal = AbortSignal.any([input.signal, done.signal])
  const reads = new Set<string>()
  const state: State = {
    started: false, skills, instructions: projectInstructions(skills), reads, mcp: mcpUsage(skills, reads, input),
  }
  const server = modelRelay({ ...input, signal }, state, target, endpoint)
  const root = await mkdtemp('/tmp/hg-' + target.id + '-answer-')
  try {
    server.listen(join(root, 'model.sock'))
    await once(server, 'listening')
    input.onActivity('已创建 ' + name + ' 独立工作目录。')
    const result = await invoke(root, input, state, bin, bwrap, target)
    return { ...result, skillRead: skills.length ? state.reads.size > 0 : null, skillReads: [...state.reads] }
  } finally {
    done.abort()
    server.close()
    server.closeAllConnections()
    await rm(root, { recursive: true, force: true })
  }
}
