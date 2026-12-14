import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { json } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import type { Answer, Skill } from '../contract.ts'
import { bubblewrap, installations } from './codex.ts'
import type { Model } from './config.ts'
import { validateBundle } from './bundle-files.ts'
import { artifactReport, fileCommand, filePrompt, stageInputFiles, type ActorFiles } from './file-task.ts'
import { privateContent } from './planner-data.ts'

export type ActorInput = {
  prompt: string
  files?: ActorFiles
  skill?: { name: string, markdown: string }
  skills?: Skill[]
  harnessBin?: string
  signal: AbortSignal
  model: Model
  onActivity: (text: string) => void
}

type ActorResult = Omit<Answer, 'durationMs'>
type InstalledSkill = Pick<Skill, 'name' | 'markdown' | 'files'>

function responsesUrl(baseUrl: string) {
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

type InputItem = { type: string, output?: string, content?: { text?: string }[] }

function observedSkill(items: InputItem[], skill: InstalledSkill) {
  // Discovery only lists metadata. Count a complete body in a tool result, or
  // Codex's native <skill> insertion when the user explicitly names a skill.
  const body = skill.markdown.trim()
  const path = '<path>/work/.agents/skills/' + skill.name + '/SKILL.md</path>'
  return items.some(item => {
    if (item.type === 'function_call_output') return typeof item.output === 'string' && item.output.includes(body)
    return item.type === 'message' && Array.isArray(item.content) && item.content.some(({ text }) =>
      text?.startsWith('<skill>') && text.includes(path) && text.includes(body))
  })
}

type RelayState = { started: boolean, skills: InstalledSkill[], reads: Set<string>, failure?: string }

// Only the host knows the provider URL and credentials. The nested
// command sandbox cannot open sockets. Never forward a guest header or redirect.
function modelRelay({ model, signal, onActivity }: ActorInput, state: RelayState) {
  const url = responsesUrl(model.baseUrl)
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end()
    try {
      const body = await json(req) as { model: string, stream: boolean, input: InputItem[] }
      if (body.model !== model.model || body.stream !== true || !Array.isArray(body.input)) {
        return res.writeHead(400).end()
      }
      if (!state.started) onActivity('正在处理试用任务。')
      state.started = true
      for (const skill of state.skills) {
        if (!state.reads.has(skill.name) && observedSkill(body.input, skill)) {
          state.reads.add(skill.name)
          onActivity('已读取 ' + skill.name + '/SKILL.md。')
        }
      }
      const response = await fetch(url, {
        method: 'POST', signal, redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + model.apiKey,
          'Content-Type': 'application/json', Accept: 'text/event-stream',
        },
        body: JSON.stringify(body),
      })
      if (!response.ok || !response.body) {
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
      await pipeline(response.body, res, { signal })
    } catch {
      if (signal.aborted) return
      // Codex closes a response stream as soon as it sees response.completed.
      // A transport close after this point must not invalidate a completed turn.
      if (!res.headersSent) state.failure ??= '答题模型连接中断，请检查模型地址和网络。'
      if (res.destroyed || res.writableEnded) return
      if (!res.headersSent) res.writeHead(502)
      res.end()
    }
  })
}

async function sandbox(root: string, codex: string, bwrap: string, files?: ActorFiles) {
  const vendor = dirname(dirname(codex))
  const bridge = fileURLToPath(new URL('./actor-bridge.ts', import.meta.url))
  // Bind only the runtime and the disposable inputs. The empty skills mount
  // suppresses Codex's bundled skills on both sides of the comparison.
  return [
    '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--cap-drop', 'ALL', '--new-session', '--die-with-parent', '--clearenv',
    '--proc', '/proc', '--dev', '/dev',
    '--size', '67108864', '--tmpfs', '/tmp', '--size', '67108864', '--tmpfs', '/home',
    '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind', '/usr/lib64', '/usr/lib64',
    ...(existsSync('/usr/lib/python3/dist-packages')
      ? ['--ro-bind', join(root, 'empty'), '/usr/lib/python3/dist-packages'] : []),
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    ...['prlimit', 'bash', 'sh', 'ls', 'cat', 'sed', 'grep', 'wc', 'head', 'tail', 'env', 'python3'].flatMap(
      name => ['--ro-bind', '/usr/bin/' + name, '/bin/' + name],
    ),
    '--ro-bind', process.execPath, '/bin/node',
    '--ro-bind', codex, '/bin/codex',
    '--ro-bind', join(vendor, 'bin/codex-code-mode-host'), '/bin/codex-code-mode-host',
    '--ro-bind', join(vendor, 'codex-path/rg'), '/bin/rg',
    '--ro-bind', bwrap, '/codex-resources/bwrap',
    '--ro-bind', bridge, '/run/actor-bridge.ts',
    '--ro-bind', join(root, 'model.sock'), '/run/model.sock',
    '--ro-bind', join(root, 'config.toml'), '/home/actor/.codex/config.toml',
    '--ro-bind', join(root, 'empty'), '/home/actor/.codex/skills',
    // Python helpers can process task data in scratch space. No writable
    // workspace mount points at the host, and the Skill bundle stays immutable.
    '--size', '67108864', '--tmpfs', '/work',
    '--ro-bind', join(root, 'agents'), '/work/.agents',
    ...await stageInputFiles(root, files),
    '--remount-ro', '/', '--chdir', '/work',
    '--setenv', 'PATH', '/bin', '--setenv', 'SHELL', '/bin/bash',
    '--setenv', 'HOME', '/home/actor', '--setenv', 'CODEX_HOME', '/home/actor/.codex',
    '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'TOKIO_WORKER_THREADS', '2',
    '--setenv', 'PYTHONDONTWRITEBYTECODE', '1', '--setenv', 'PYTHONNOUSERSITE', '1',
    '--', '/bin/prlimit', '--nproc=2048',
    ...fileCommand(['/bin/node', '--experimental-strip-types', '/run/actor-bridge.ts', '--scratch'], files),
  ]
}

// Codex renders a shell invocation as e.g. /bin/bash -lc 'python3 …'.
// Only attribute a script to Python when it is the literal first operand.
// Never copy arguments, inline code or output into the public activity log.
export function commandLabel(raw: string, skills: InstalledSkill[]) {
  const wrapper = raw.match(/^\/(?:usr\/)?bin\/(?:bash|sh) -l?c (['"])([\s\S]*)\1$/)
  const inner = (wrapper?.[2] ?? raw).replace(/^[ \t]+/, '')
  const tool = inner.match(/^(?:\/bin\/)?(python3|cat|sed|grep|rg|ls|head|tail|wc|pwd|node)(?=[ \t]|$)/)?.[1]
  if (!tool) return 'shell'
  if (tool !== 'python3' && tool !== 'cat') return tool
  // Shell operators, expansions and ambiguous quoting only get the tool name.
  if ((wrapper && inner.includes(wrapper[1])) || /[^\p{L}\p{M}\p{N}._/+=:@%,'"\t -]/u.test(inner)) return tool
  const operand = inner.split(/[ \t]+/, 2)[1]?.replace(/^(['"])(.+)\1$/, '$2')
  const match = operand?.match(/^(?:\/work\/|\.\/)?\.agents\/skills\/([a-z0-9-]+)\/(.+)$/)
  if (!match) return tool
  const [, name, file] = match
  const skill = skills.find(item => item.name === name)
  if (!skill) return tool
  if (tool === 'cat') return file === 'SKILL.md' ? 'cat ' + skill.name + '/SKILL.md' : tool
  if (!/^scripts\/.+\.py$/.test(file) || !Object.hasOwn(skill.files ?? {}, file)) return tool
  return 'python3 ' + skill.name + '/' + file
}

async function invoke(root: string, codex: string, bwrap: string, { prompt, signal, onActivity, files }: ActorInput, state: RelayState) {
  signal.throwIfAborted()
  const task = filePrompt(prompt, files)
  const args = await sandbox(root, codex, bwrap, files)
  signal.throwIfAborted()
  const child = spawn(bwrap, args, {
    env: {}, cwd: root, signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = new Promise<number | null>(resolve => {
    child.once('error', () => child.kill('SIGKILL'))
    child.once('close', resolve)
  })
  child.stdin.on('error', () => child.kill('SIGKILL')).end(task)
  let output = ''
  let completed = false
  let report: ReturnType<typeof artifactReport>
  let invalid = false
  const commands: NonNullable<Answer['commands']> = []
  for await (const line of createInterface({ input: child.stdout })) {
    // Consume only completed answer events. Never return stderr, raw command
    // output, intermediate messages, or provider reasoning to the preview.
    try {
      const event = JSON.parse(line)
      const { type, item } = event
      if (files && type === 'file.artifacts') report = artifactReport(files, event)
      if (files && type === 'file.invalid') invalid = true
      if (type === 'turn.completed') completed = true
      if (type === 'item.completed' && item.type === 'command_execution') {
        const command = commandLabel(item.command, state.skills)
        const exitCode = Number.isInteger(item.exit_code) ? item.exit_code : null
        commands.push({ command, exitCode })
        if (!signal.aborted) onActivity('已执行 ' + command + (exitCode === null ? '' : '，退出码 ' + exitCode))
      }
      if (type === 'item.completed' && item.type === 'agent_message' && item.phase !== 'commentary') {
        output = item.text
      }
    } catch {
      // Keep potentially sensitive malformed lines out of parser errors.
    }
  }
  const code = await closed
  signal.throwIfAborted()
  if (state.failure) throw new Error(state.failure)
  if (!state.started) throw new Error('Codex 隔离环境启动失败，请检查 Codex、Bubblewrap 和系统权限。')
  if (!completed) throw new Error('答题模型未返回完整答复，Responses 连接在确认完成前结束。请重新试用。')
  if (files && (invalid || !report)) throw new Error('无法回收交付文件，请仅提交普通 UTF-8 文件，不要使用链接。')
  if (code !== 0 || (!files && !output?.trim())) throw new Error('Codex 未返回完整答复，请检查答题模型的 Responses 接口。')
  return { output, commands, ...report }
}

export async function runActor(input: ActorInput): Promise<ActorResult> {
  input.signal.throwIfAborted()
  const codex = input.harnessBin ?? process.env.HG_CODEX_BIN
  if (process.platform !== 'linux' || !codex || !isAbsolute(codex)) throw new Error('需要 Linux 和 HG_CODEX_BIN 绝对路径。')
  if (codex !== process.env.HG_CODEX_BIN && !installations().some(item => item.bin === codex)) {
    throw new Error('所选 Codex 版本未安装。')
  }
  const bwrap = bubblewrap(codex)
  const { skill, model, onActivity } = input
  if (skill && input.skills) throw new Error('请只提供一组技能。')
  if (input.skills?.length) validateBundle(input.skills)
  if (skill && (skill.name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || !skill.markdown.trim())) {
    throw new Error('技能名称或内容无效。')
  }
  const done = new AbortController()
  const signal = AbortSignal.any([input.signal, done.signal])
  const skills = input.skills ?? (skill ? [{ name: skill.name, markdown: skill.markdown }] : [])
  const state: RelayState = { started: false, skills, reads: new Set() }
  const relay = modelRelay({ ...input, signal }, state)
  const root = await mkdtemp('/tmp/hg-actor-')
  try {
    await mkdir(join(root, 'empty'))
    await mkdir(join(root, 'agents'))
    for (const installed of state.skills) {
      const dir = join(root, 'agents/skills', installed.name)
      for (const [name, content] of Object.entries({ 'SKILL.md': installed.markdown, ...installed.files })) {
        const path = join(dir, name)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, content, { mode: 0o400, flag: 'wx' })
      }
    }
    await writeFile(join(root, 'config.toml'), `model = ${JSON.stringify(model.model)}
model_provider = "preview"
developer_instructions = "All task-specific inputs and any installed project Skills are in the prompt or under /work. Search only there for task materials. Other directories contain no additional business data."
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
[model_providers.preview]
name = "preview"
base_url = "http://127.0.0.1:7240/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`)
    relay.listen(join(root, 'model.sock'))
    await once(relay, 'listening')
    onActivity('已创建独立工作目录。')
    const { output, commands, ...report } = await invoke(root, codex, bwrap, input, state)
    if (privateContent(report.artifacts, model.apiKey)) throw new Error('交付文件含敏感信息，未展示。')
    if (output.includes(model.apiKey) || /<\/?(?:think|thinking|reasoning)\b|["']reasoning_content["']\s*:/i.test(output)) {
      throw new Error('模型答复含敏感信息，未展示。')
    }
    const skillRead = skills.length ? state.reads.size > 0 : null
    if (input.skills || input.harnessBin || input.files) {
      return { output, skillRead, skillReads: [...state.reads], commands, ...report }
    }
    return { output, skillRead }
  } finally {
    done.abort()
    relay.close()
    relay.closeAllConnections()
    await rm(root, { recursive: true, force: true })
  }
}
