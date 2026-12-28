import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import type { Answer, Skill } from '../contract.ts'
import { requestProgress } from './actor-stream.ts'
import { incompleteResponse, readTarget, responsesUrl, type ActorInput, type ReadCheck } from './actor.ts'
import { stageComponents } from './stage-components.ts'
import { chatEndpoint } from './chat-endpoint.ts'
import { validateComponents, validateStoredComponents } from './components.ts'
import { installedProject } from './deploy-files.ts'
import { readInstalledMcp } from './mcp.ts'
import { skillPackageMounts } from './dependency-runtime.ts'
import { answerCommandMounts } from './answer-commands.ts'
import { artifactReport, fileCommand, filePrompt, privateArtifacts, serveCollector, stageInputFiles } from './file-task.ts'
import { nativeProjectFiles } from './fixed-runtime.ts'
import { actorWire, harnessName } from './harness.ts'
import { executionRecorder, type ExecutionRecorder } from './execution-trace.ts'
import { privateContent } from './planner-data.ts'
import { projectInstructions } from './project-instructions.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'
import { rejectedWorkbenchRequest, WorkbenchLimitError, workbenchLimit } from './workbench-context.ts'
import {
  collectWorkbench, mountWorkbench, resumeWorkbench, SnapshotError, workbenchTurn, type WorkbenchTurn,
} from './workbench-turn.ts'
import { withThinking } from './thinking.ts'
import { ActorUnavailable, startupFailure } from './trial-failure.ts'

// Read helpers once, so a live process never mixes a sandbox layout and a script from different releases.
const shell = readFileSync(new URL('./native-shell.sh', import.meta.url))

export type ChatInput = ActorInput & { [workbenchTurn]?: WorkbenchTurn }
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
  recorder: ExecutionRecorder
  started: boolean
  unavailable?: boolean
  failure?: string | WorkbenchLimitError
  blockedError?: Error
}

type Launch = { settings: string[]; argv: string[] }

type ChatTarget<Event> = {
  id: 'opencode' | 'pi' | 'deepseek-harness'
  installation(bin?: string, version?: string, launcher?: string): { bin: string }
  localModel?: string
  tools: Set<string>
  bridge: Buffer
  sandbox(bin: string): string[]
  configure(root: string, input: ActorInput, instructions: string | undefined, skills: Skill[], mcp?: string): Promise<Launch> | Launch
  observed(messages: Message[], skill: Skill, state: State): boolean
  mcpTool(name: string, skills: Skill[]): { component: string; entry: string } | undefined
  decoder(skills: Skill[], recorder: ExecutionRecorder): {
    accept(event: Event): void
    result(): string | undefined
    failure?(): string | undefined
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

// Inspect a Responses request through the same evidence checks as Chat.
// The original input, including reasoning items and call IDs, goes upstream.
type ResponseItem = Partial<Message> & {
  type?: string; call_id?: string; name?: string; arguments?: string; output?: Message['content']
}

function responseMessages(items: ResponseItem[]) {
  const messages: Message[] = []
  for (const item of items) {
    if (item.type === 'function_call' && item.call_id && item.name && typeof item.arguments === 'string') {
      const call = { id: item.call_id, function: { name: item.name, arguments: item.arguments } }
      const last = messages.at(-1)
      if (last?.tool_calls) last.tool_calls.push(call)
      else messages.push({ role: 'assistant', content: null, tool_calls: [call] })
      continue
    }
    const result = item.type === 'function_call_output'
    if (!result && !item.role) continue
    const content = result ? item.output : item.content
    messages.push({
      role: result ? 'tool' : item.role!,
      tool_call_id: result ? item.call_id : undefined,
      content: Array.isArray(content)
        ? content.filter(p => p.type === 'input_text' || p.type === 'output_text')
          .map(({ text }) => ({ type: 'text', text }))
        : content ?? null,
    })
  }
  return messages
}

// The CLI receives a dummy credential. Requests can only reach the selected
// host endpoint, with the model, tools and credentials chosen by the host.
function modelRelay<E>(input: ChatInput, state: State, target: ChatTarget<E>, endpoint: URL) {
  const name = harnessName(target.id)
  const { signal, model, onActivity, beforeSend, [workbenchTurn]: workbench } = input
  const wire = actorWire(target.id, model.wireApi)
  const responses = wire === 'openai-responses'
  const path = responses ? '/v1/responses' : '/v1/chat/completions'
  const request = requestProgress(signal, onActivity, state.recorder.meter,
    workbench ? event => { state.failure ??= workbenchLimit(event) } : undefined)
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== path) return res.writeHead(404).end()
    let progress
    try {
      const body = (await json(req)) as {
        model: string; stream: boolean; messages?: Message[]; input?: ResponseItem[]; store?: boolean
        tools?: { type: string; name?: string; function?: { name: string } }[]
      }
      if (body.model !== (target.localModel ?? model.model) || body.stream !== true || state.failure ||
          'previous_response_id' in body || 'conversation' in body)
        return res.writeHead(400).end()
      const messages = responses ? Array.isArray(body.input) && responseMessages(body.input) : body.messages
      if (!Array.isArray(messages)) return res.writeHead(400).end()
      if (responses) body.store = false
      if (signal.aborted) return res.destroy()
      if (!state.started) onActivity(name + (workbench ? ' 正在作答。' : ' 正在处理试用任务。'))
      state.started = true
      for (const skill of state.skills) {
        if (state.recorder.reads.has(skill.name) || !target.observed(messages, skill, state)) continue
        state.recorder.reads.add(skill.name)
        onActivity(skill.kind === 'instruction'
          ? name + ' 已从 AGENTS.md 加载项目指令 ' + skill.name + '。'
          : '已读取 ' + skill.name + '/' + readTarget(skill) + '。')
      }
      if (workbench) resumeWorkbench(responses ? body.input! : body.messages!, workbench.history, model,
        target.id === 'pi' ? input.prompt : undefined)
      body.model = model.model
      // Some CLI builds also advertise worktree management even when denied.
      if (body.tools) body.tools = body.tools.filter((tool) => {
        const id = responses ? tool.name : tool.function?.name
        if (tool.type !== 'function' || typeof id !== 'string') return false
        return target.tools.has(id) || state.recorder.mcp.advertise(id, target.mcpTool(id, state.skills))
      })
      const missing = state.recorder.mcp.missing()
      if (missing) {
        state.failure = name + ' ' + missing
        return res.writeHead(400).end()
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
      const response = await fetch(endpoint, {
        method: 'POST',
        signal,
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + model.apiKey,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(withThinking(body, model, wire, target.id)),
      })
      if (!response.ok || !response.body) {
        state.unavailable = [401, 403, 404].includes(response.status)
        state.failure = '答题模型接口返回 HTTP ' + response.status + '，请检查模型配置。'
        if (workbench) state.failure = await rejectedWorkbenchRequest(response) ?? state.failure
        else await response.body?.cancel()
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
  root: string, input: ChatInput, state: State, bin: string, bwrap: string, target: ChatTarget<E>,
) {
  const { skills, instructions } = state
  const workbench = input[workbenchTurn]
  await mkdir(join(root, 'empty'))
  const installed = input[installedProject]
  if (!installed) await stageComponents(root, skills, instructions)
  const project = installed?.project ?? root
  const agents = installed ? join(project, '.agents') : join(root, 'agents')
  await writeFile(join(root, 'shell'), shell, { flag: 'wx', mode: 0o500 })
  await writeFile(join(root, 'bridge.ts'), target.bridge, { flag: 'wx', mode: 0o400 })
  const options = execFileSync(bwrap, ['--help'], { env: {}, encoding: 'utf8' })
  const size = options.includes('--size') ? ['--size', '67108864'] : []
  const mcp = skills.some(skill => skill.kind === 'mcp')
  if (mcp && !options.includes('--disable-userns'))
    throw new ActorUnavailable(new Error('本地 MCP 服务需要支持 --disable-userns 的 Bubblewrap，请检查 HG_BWRAP_BIN。'))
  const config = installed && mcp ? readInstalledMcp(project, skills, target.id).path : undefined
  const { argv, settings } = await target.configure(root, input, instructions, skills, config)
  const command = [
    '/bin/prlimit', '--nproc=2048', '/bin/node', '--experimental-strip-types',
    ...(workbench ? ['/run/workbench-runner.ts', '/bin/node', '--experimental-strip-types'] : []),
    '/run/bridge.ts', ...argv,
  ]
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
    ...(await (installed ? skillPackageMounts(root, []) : skillPackageMounts(root, skills, input.dependencySha256))),
    ...answerCommandMounts(process.execPath),
    '--ro-bind', bwrap, '/run/bwrap',
    ...(config ? ['--symlink', '/run/bwrap', '/bin/bwrap'] : []),
    '--ro-bind', join(root, 'shell'), '/run/terminal/bash',
    '--ro-bind', join(root, 'bridge.ts'), '/run/bridge.ts',
    '--ro-bind', join(root, 'model.sock'), '/run/model.sock',
    ...(workbench ? await mountWorkbench(root, workbench) : [...size, '--tmpfs', '/work']),
    '--ro-bind', agents, '/work/.agents',
    ...nativeProjectFiles(project, instructions),
    ...(workbench ? [] : await stageInputFiles(root, input.files)),
    '--remount-ro', '/', '--chdir', '/work', '--',
    ...(installed?.launcher ? [installed.launcher] : []),
    ...fileCommand(command, input.files),
  ]
}

async function invoke<E>(root: string, input: ChatInput, state: State, bin: string, bwrap: string, target: ChatTarget<E>) {
  const name = harnessName(target.id)
  const { signal, files, [workbenchTurn]: workbench } = input
  const prompt = filePrompt(input.prompt, files)
  const args = await stage(root, input, state, bin, bwrap, target)
  signal.throwIfAborted()
  const child = spawn(bwrap, args, {
    cwd: root, env: {}, signal, killSignal: 'SIGKILL',
    stdio: ['pipe', 'pipe', input.captureOutputExcerpt ? 'pipe' : 'ignore', files || workbench ? 'pipe' : 'ignore'],
  })
  child.stderr?.on('data', chunk => state.recorder.stderr(chunk))
  const snapshot = workbench && collectWorkbench(child, workbench.staging, input.model.apiKey, workbench.limits)
  serveCollector(child, files, !!state.instructions)
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  const stop = () => child.kill('SIGKILL')
  child.once('error', stop)
  child.stdin!.once('error', stop).end(prompt)

  const decoder = target.decoder(state.skills, state.recorder)
  let malformed = false
  let invalid = false
  let report: ReturnType<typeof artifactReport>
  // Split on LF only. Event strings can contain Unicode line separators.
  let pending = ''
  try {
    for await (const chunk of child.stdout!.setEncoding('utf8')) {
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
          report = artifactReport(files, event, input.model.apiKey)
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
  const [code, collected] = await Promise.all([closed, snapshot])
  if (malformed || pending) state.recorder.gap()
  signal.throwIfAborted()
  const incomplete = (message: string) =>
    incompleteResponse(message, invalid ? undefined : report, input.model.apiKey)
  if (state.failure) {
    if (state.failure instanceof WorkbenchLimitError) throw state.failure
    if (state.blockedError) throw state.blockedError
    const error = incomplete(state.failure)
    throw state.unavailable ? new ActorUnavailable(error) : error
  }
  if (!state.started) throw startupFailure(name, state.skills, child.pid !== undefined)
  if (collected instanceof Error) throw collected
  if (invalid) throw new Error('交付文件不安全或格式无效，请核对文件编码并仅提交普通文件。')
  // A normal stop may legitimately have no text, especially after a file write.
  const output = decoder.result()
  if (code !== 0 || pending || malformed || output === undefined)
    throw incomplete(decoder.failure?.() ?? name + ' 未返回完整答复，请检查答题模型的' +
      (input.model.wireApi === 'openai-responses' ? ' Responses' : ' Chat Completions') + ' 接口。')
  if (workbench && !collected) throw new SnapshotError()
  if (files && !report) throw new Error('未收到 ' + name + ' 的交付文件清单。')
  if (privateContent(output, input.model.apiKey) || privateArtifacts(report, input.model.apiKey))
    throw new Error('模型答复含敏感信息，未展示。')
  return { output, ...state.recorder.evidence(), ...report }
}

export async function runChatActor<E>(input: ChatInput, target: ChatTarget<E>): Promise<Omit<Answer, 'durationMs'>> {
  const name = harnessName(target.id)
  input.signal.throwIfAborted()
  if (input[workbenchTurn] && input.files) throw new Error('工作台不能挂载试答文件或任务环境。')
  if (input[workbenchTurn] && !input[installedProject]) throw new Error('工作台缺少已核实的安装项目。')
  if (input.skill && input.skills) throw new Error('请只提供一组技能。')
  const skills = input.skills ?? (input.skill ? [{ ...input.skill, summary: '' }] : [])
  if (skills.length) {
    if (input[installedProject]) validateStoredComponents(skills, target.id)
    else validateComponents(skills, target.id)
  }
  const endpoint = actorWire(target.id, input.model.wireApi) === 'openai-responses'
    ? responsesUrl(input.model.baseUrl) : chatEndpoint(input.model.baseUrl)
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
  const recorder = executionRecorder(target.id, input, skills)
  const state: State = { started: false, skills, instructions: projectInstructions(skills), recorder }
  let completed = false
  const server = modelRelay({ ...input, signal }, state, target, endpoint)
  const root = await mkdtemp('/tmp/hg-' + target.id + '-answer-')
  try {
    server.listen(join(root, 'model.sock'))
    await once(server, 'listening')
    input.onActivity('已创建 ' + name + ' 独立工作目录。')
    const result = await invoke(root, input, state, bin, bwrap, target)
    completed = true
    return { ...result, skillRead: skills.length ? state.recorder.reads.size > 0 : null, skillReads: [...state.recorder.reads] }
  } finally {
    done.abort()
    server.close()
    server.closeAllConnections()
    try {
      recorder.publish(state.started, completed)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
}
