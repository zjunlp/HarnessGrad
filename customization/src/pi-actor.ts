import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { json } from 'node:stream/consumers'
import { requestProgress } from './actor-stream.ts'
import type { Answer, Skill } from '../contract.ts'
import { scriptExecution, type ActorInput } from './actor.ts'
import { commandLabel, directReadPath } from './command-label.ts'
import { validateComponents } from './components.ts'
import { skillPackageMounts } from './dependency-runtime.ts'
import { observedResource, projectInstructions } from './project-instructions.ts'
import { artifactReport, fileCommand, filePrompt, privateArtifacts, stageInputFiles } from './file-task.ts'
import { piBubblewrap, piFlags, piInstallation, piProjectFiles, piSandbox } from './pi-runtime.ts'
import { privateContent } from './planner-data.ts'

export { piVersions } from './pi-runtime.ts'
export { verifyPiInstall } from './pi-verify.ts'

// Read helpers with the module. A running service must never pair its sandbox
// layout with scripts from an upgrade that has not been restarted yet.
const shell = readFileSync(new URL('./pi-shell.sh', import.meta.url))
const bridge = readFileSync(new URL('./pi-bridge.ts', import.meta.url))

type ToolCall = { id: string; function: { name: string; arguments: string } }
type Message = {
  role: string
  content: string | { type: string; text?: string }[] | null
  tool_calls?: ToolCall[]
  tool_call_id?: string
}
type State = {
  skills: Skill[]
  instructions?: string
  reads: Set<string>
  started: boolean
  failure?: string
}

export function chatEndpoint(base: string) {
  const url = URL.parse(base)
  if (
    !url ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  ) {
    throw new Error('答题模型地址需使用 HTTPS 或本地回环地址，不能包含凭证或查询参数。')
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:responses|chat\/completions)$/, '')
  const glm = url.origin === 'https://open.bigmodel.cn' && path === '/api/v1'
  url.pathname = (glm ? '/api/paas/v4' : path) + '/chat/completions'
  return url
}

function messageText(message: Message) {
  const content =
    typeof message.content === 'string'
      ? message.content
      : (message.content?.map((part) => part.text).join('') ?? '')
  return content.replaceAll('\r\n', '\n')
}

function observedProject(messages: Message[], instructions?: string) {
  // Match Pi's own project-context block, including the complete installed file.
  // Neither the user prompt nor a read of the companion SKILL.md proves loading.
  if (!instructions) return false
  const block = '<project_instructions path="/work/AGENTS.md">\n' + instructions.replaceAll('\r\n', '\n')
  return messages.some((message) => message.role === 'system' && messageText(message).includes(block))
}

// Match only direct reads and unambiguous single-file commands. Guessing
// paths in arbitrary shell expressions would misattribute identical resources.
function resourcePath(call: ToolCall) {
  try {
    const args = JSON.parse(call.function.arguments)
    if (call.function.name === 'read' && typeof args.path === 'string') return resolve('/work', args.path)
    if (call.function.name === 'bash' && typeof args.command === 'string') return directReadPath(args.command)
  } catch {
    /* Invalid calls cannot establish resource use. */
  }
}

function observedEntry(messages: Message[], skill: Skill) {
  if (!skill.entry) return false
  const target = join('/work/.agents/skills', skill.name, skill.entry)
  const pending = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      pending.clear()
      for (const call of message.tool_calls ?? []) {
        if (call.id && resourcePath(call) === target) pending.add(call.id)
      }
    }
    if (
      message.role === 'tool' &&
      message.tool_call_id &&
      pending.delete(message.tool_call_id) &&
      observedResource(skill, messageText(message))
    )
      return true
  }
  return false
}

function observed(messages: Message[], skill: Skill, prompt: string, projectLoaded: boolean) {
  if (skill.kind === 'instruction') return projectLoaded
  if (skill.kind === 'reference' || skill.kind === 'template') return observedEntry(messages, skill)
  // Pi's read returns the complete file. Explicit /skill:name expands only
  // its body and a native header. Discovery metadata alone is insufficient.
  const full = skill.markdown.trim().replaceAll('\r\n', '\n')
  const body = full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()
  const marker = `<skill name="${skill.name}" location="/work/.agents/skills/${skill.name}/SKILL.md">`
  return messages.some((message) => {
    const text = messageText(message)
    if (message.role === 'tool') return text.includes(full)
    return (
      message.role === 'user' &&
      prompt.startsWith('/skill:' + skill.name) &&
      text.startsWith(marker) &&
      text.includes(body)
    )
  })
}

// The answering CLI has a disposable provider configuration. Never forward
// credentials, HTTP headers or a destination chosen inside the sandbox.
function relay(input: ActorInput, state: State, endpoint: URL) {
  const { signal, model, onActivity } = input
  const request = requestProgress(signal, onActivity)
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    let progress
    try {
      const body = (await json(req)) as { model: string; stream: boolean; messages: Message[] }
      if (body.model !== model.model || body.stream !== true || !Array.isArray(body.messages))
        return res.writeHead(400).end()
      if (signal.aborted) return res.destroy()
      if (!state.started) onActivity('Pi 正在处理试用任务。')
      state.started = true
      const projectLoaded = observedProject(body.messages, state.instructions)
      for (const skill of state.skills) {
        if (!state.reads.has(skill.name) && observed(body.messages, skill, input.prompt, projectLoaded)) {
          state.reads.add(skill.name)
          if (skill.kind === 'instruction') onActivity('Pi 已从 AGENTS.md 加载项目指令 ' + skill.name + '。')
          else {
            const file = skill.kind === 'reference' || skill.kind === 'template' ? skill.entry : 'SKILL.md'
            onActivity('已读取 ' + skill.name + '/' + file + '。')
          }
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
        body: JSON.stringify(body),
      })
      if (!response.ok || !response.body) {
        state.failure = '答题模型接口返回 HTTP ' + response.status + '，请检查模型配置。'
        await response.body?.cancel()
        return res.writeHead(502).end()
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await progress.stream(response.body, res)
    } catch {
      if (signal.aborted || res.destroyed) return
      if (!res.headersSent) {
        state.failure ??= '答题模型连接中断，请检查模型地址和网络。'
        res.writeHead(502)
      }
      res.end()
    } finally {
      progress?.end(!!state.failure)
    }
  })
}

async function stage(root: string, input: ActorInput, state: State, bin: string, bwrap: string) {
  const { skills, instructions } = state
  if (instructions) await writeFile(join(root, 'AGENTS.md'), instructions, { flag: 'wx', mode: 0o400 })
  await mkdir(join(root, 'empty'))
  await mkdir(join(root, 'agents'))
  for (const skill of skills) {
    const dir = join(root, 'agents/skills', skill.name)
    for (const [name, content] of Object.entries({ 'SKILL.md': skill.markdown, ...skill.files })) {
      const path = join(dir, name)
      await mkdir(dirname(path), { recursive: true })
      const executable = name.startsWith('scripts/') && name.endsWith('.py')
      await writeFile(path, content, { flag: 'wx', mode: executable ? 0o500 : 0o400 })
    }
  }
  const model = input.model.model
  const models = {
    providers: {
      customization: {
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:7240/v1',
        apiKey: 'local-bridge',
        models: [
          {
            id: model,
            name: model,
            reasoning: true,
            compat: {
              supportsStore: false,
              supportsDeveloperRole: false,
              thinkingFormat: 'zai',
              supportsReasoningEffort: false,
              maxTokensField: 'max_tokens',
            },
          },
        ],
      },
    },
  }
  const settings = {
    shellPath: '/run/pi-shell',
    retry: { enabled: false, provider: { maxRetries: 0 } },
    cacheWarming: 'off',
    compaction: { enabled: false },
    enableAnalytics: false,
  }
  await writeFile(join(root, 'models.json'), JSON.stringify(models))
  await writeFile(join(root, 'settings.json'), JSON.stringify(settings))
  await writeFile(join(root, 'pi-shell'), shell, { flag: 'wx', mode: 0o500 })
  await writeFile(join(root, 'pi-bridge.ts'), bridge, { flag: 'wx', mode: 0o400 })
  const command = [
    '/bin/prlimit',
    '--nproc=2048',
    '/bin/node',
    '--experimental-strip-types',
    '/run/pi-bridge.ts',
    ...piFlags(instructions),
    '--mode',
    'json',
    '--print',
    '--provider',
    'customization',
    '--model',
    model,
    '--thinking',
    'high',
    '--tools',
    'read,bash,edit,write',
    '--append-system-prompt',
    'All task materials are in the prompt or /work. Look only there. Use /work for deliverables.',
  ]
  const options = execFileSync(bwrap, ['--help'], { env: {}, encoding: 'utf8' })
  const size = options.includes('--size') ? ['--size', '67108864'] : []
  return [
    ...piSandbox(bin),
    ...size,
    '--tmpfs',
    '/home',
    ...size,
    '--tmpfs',
    '/tmp',
    // Pi's file tools and bash share the task's /tmp. Keep runtime scratch
    // and the terminal's home on a separate mount outside the task's /tmp.
    ...size,
    '--tmpfs',
    '/scratch',
    '--dir',
    '/scratch/home',
    '--dir',
    '/scratch/runtime',
    '--setenv',
    'TMPDIR',
    '/scratch/runtime',
    ...(options.includes('--disable-userns') ? ['--setenv', 'PI_DISABLE_USERNS', '1'] : []),
    ...(await skillPackageMounts(root, skills)),
    ...[
      'prlimit',
      'bash',
      'sh',
      'ls',
      'cat',
      'sed',
      'grep',
      'wc',
      'head',
      'tail',
      'env',
      'mkdir',
      'python3',
    ].flatMap((name) => ['--ro-bind', '/usr/bin/' + name, '/bin/' + name]),
    '--ro-bind',
    process.execPath,
    '/bin/node',
    '--ro-bind',
    bwrap,
    '/run/bwrap',
    '--ro-bind',
    join(root, 'pi-shell'),
    '/run/pi-shell',
    '--ro-bind',
    join(root, 'pi-bridge.ts'),
    '/run/pi-bridge.ts',
    '--ro-bind',
    join(root, 'model.sock'),
    '/run/model.sock',
    '--ro-bind',
    join(root, 'settings.json'),
    '/home/actor/.pi/agent/settings.json',
    '--ro-bind',
    join(root, 'models.json'),
    '/home/actor/.pi/agent/models.json',
    ...size,
    '--tmpfs',
    '/work',
    '--ro-bind',
    join(root, 'agents'),
    '/work/.agents',
    ...piProjectFiles(root, instructions),
    ...(await stageInputFiles(root, input.files, !!instructions)),
    '--remount-ro',
    '/',
    '--chdir',
    '/work',
    '--',
    ...fileCommand(command, input.files),
  ]
}

async function invoke(root: string, input: ActorInput, state: State, bin: string) {
  const { signal, files, onActivity } = input
  const bwrap = piBubblewrap()
  const prompt = filePrompt(input.prompt, files)
  const args = await stage(root, input, state, bin, bwrap)
  signal.throwIfAborted()
  const child = spawn(bwrap, args, {
    env: {},
    cwd: root,
    signal,
    killSignal: 'SIGKILL',
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  const stop = () => child.kill('SIGKILL')
  child.once('error', stop)
  child.stdin.once('error', stop).end(prompt)
  const labels = new Map<string, string>()
  const commands: NonNullable<Answer['commands']> = []
  const executions: NonNullable<Answer['executions']> = []
  let output = ''
  let completed = false
  let settled = false
  let report: ReturnType<typeof artifactReport>
  let invalid = false
  // Split on LF only. Pi JSONL may contain Unicode line separators in strings.
  let pending = ''
  try {
    for await (const part of child.stdout.setEncoding('utf8')) {
      const lines = (pending + part).split('\n')
      pending = lines.pop()!
      for (const line of lines) {
        if (!line) continue
        const event = JSON.parse(line)
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          completed = event.message.stopReason === 'stop'
          output = completed
            ? event.message.content
                .filter((block: { type: string }) => block.type === 'text')
                .map((block: { text: string }) => block.text)
                .join('')
            : ''
        } else if (event.type === 'tool_execution_start' && event.toolName === 'bash') {
          labels.set(event.toolCallId, commandLabel(event.args.command ?? '', state.skills))
        } else if (event.type === 'tool_execution_end' && labels.has(event.toolCallId)) {
          const command = labels.get(event.toolCallId)!
          labels.delete(event.toolCallId)
          const code = event.result?.structuredContent?.exit_code
          const exitCode = Number.isInteger(code) ? code : null
          commands.push({ command, exitCode })
          const script = scriptExecution(command, exitCode, event.isError === true)
          if (script) executions.push(script)
          if (!signal.aborted)
            onActivity('已执行 ' + command + (exitCode === null ? '' : '，退出码 ' + exitCode))
        } else if (event.type === 'agent_settled') settled = !event.aborted
        else if (files && event.type === 'file.artifacts') report = artifactReport(files, event)
        else if (files && event.type === 'file.invalid') invalid = true
      }
    }
  } catch {
    stop()
    settled = false
  }
  const code = await closed
  signal.throwIfAborted()
  if (state.failure) throw new Error(state.failure)
  if (!state.started) throw new Error('Pi 隔离环境或终端启动检查失败，请检查 Pi、Bubblewrap 和系统权限。')
  if (invalid) throw new Error('交付文件不安全或格式无效，请核对文件编码并仅提交普通文件。')
  if (!settled || !completed || code !== 0 || pending || (!files && !output.trim()))
    throw new Error('Pi 未返回完整答复，请检查答题模型的 Chat Completions 接口。')
  if (files && !report) throw new Error('未收到 Pi 的交付文件清单。')
  if (privateContent(output, input.model.apiKey) || privateArtifacts(report, input.model.apiKey))
    throw new Error('模型答复含敏感信息，未展示。')
  return { output, commands, ...(executions.length && { executions }), ...report }
}

export async function runPiActor(input: ActorInput): Promise<Omit<Answer, 'durationMs'>> {
  input.signal.throwIfAborted()
  if (input.skill && input.skills) throw new Error('请只提供一组技能。')
  const skills = input.skills ?? (input.skill ? [{ ...input.skill, summary: '' }] : [])
  if (skills.length) validateComponents(skills, 'pi')
  const endpoint = chatEndpoint(input.model.baseUrl)
  const { bin } = piInstallation(input.harnessBin)
  const done = new AbortController()
  const signal = AbortSignal.any([input.signal, done.signal])
  const state: State = { started: false, skills, instructions: projectInstructions(skills), reads: new Set() }
  const server = relay({ ...input, signal }, state, endpoint)
  const root = await mkdtemp('/tmp/hg-pi-answer-')
  try {
    server.listen(join(root, 'model.sock'))
    await once(server, 'listening')
    input.onActivity('已创建 Pi 独立工作目录。')
    const result = await invoke(root, input, state, bin)
    return { ...result, skillRead: skills.length ? state.reads.size > 0 : null, skillReads: [...state.reads] }
  } finally {
    done.abort()
    server.close()
    server.closeAllConnections()
    await rm(root, { recursive: true, force: true })
  }
}
