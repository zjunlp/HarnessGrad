import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Skill } from '../contract.ts'
import { completeEntry, readCommand, readTarget, type ActorInput, type ReadCheck } from './actor.ts'
import {
  messageText, observedRead, runChatActor, type Message, type ToolCall,
} from './chat-actor.ts'
import { localTool, type ExecutionRecorder } from './execution-trace.ts'
import { commandLabel } from './command-label.ts'
import { localMcpConfig } from './mcp.ts'
import { piMcpServers, piMcpTool, recordPiMcp, type PiToolResult } from './pi-mcp.ts'
import { piFlags, piInstallation, piSandbox } from './pi-runtime.ts'
import { piChatCompat, piThinking } from './thinking.ts'

export { piVersions } from './pi-runtime.ts'
export { verifyPiInstall } from './pi-verify.ts'

const bridge = readFileSync(new URL('./pi-bridge.ts', import.meta.url))
const tools = new Set(['read', 'bash', 'edit', 'write'])

function observedProject(messages: Message[], instructions?: string) {
  // Match Pi's own project-context block, including the complete installed file.
  // Neither the user prompt nor a read of the companion SKILL.md proves loading.
  if (!instructions) return false
  const block = '<project_instructions path="/work/AGENTS.md">\n' + instructions.replaceAll('\r\n', '\n')
  return messages.some((message) => message.role === 'system' && messageText(message).includes(block))
}

function readCheck(call: ToolCall, skill: Skill, target: string, installed: Skill[]): ReadCheck | undefined {
  try {
    const args = JSON.parse(call.function.arguments)
    if (
      call.function.name === 'read' &&
      typeof args.path === 'string' &&
      resolve('/work', args.path) === target
    )
      return (text) => completeEntry(skill, text)
    if (call.function.name === 'bash' && typeof args.command === 'string')
      return readCommand(args.command, skill, installed)
  } catch {
    /* Invalid calls cannot establish resource use. */
  }
}

function observedEntry(messages: Message[], skill: Skill, installed: Skill[]) {
  const entry = readTarget(skill)
  if (!entry) return false
  const target = join('/work/.agents/skills', skill.name, entry)
  return observedRead(messages, (call) => readCheck(call, skill, target, installed))
}

export function observedPiSkill(
  messages: Message[],
  skill: Skill,
  prompt: string,
  projectLoaded: boolean,
  installed = [skill],
) {
  if (skill.kind === 'instruction') return projectLoaded
  if (observedEntry(messages, skill, installed)) return true
  if (skill.kind === 'reference' || skill.kind === 'template') return false
  // Pi's read returns the complete file. Explicit /skill:name expands only
  // its body and a native header. Discovery metadata alone is insufficient.
  const full = skill.markdown.trim().replaceAll('\r\n', '\n')
  const body = full.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()
  const marker = `<skill name="${skill.name}" location="/work/.agents/skills/${skill.name}/SKILL.md">`
  return messages.some((message) => {
    const text = messageText(message)
    return (
      message.role === 'user' &&
      prompt.split(/\s+/, 1)[0] === '/skill:' + skill.name &&
      text.startsWith(marker) &&
      text.includes(body)
    )
  })
}

async function configure(root: string, input: ActorInput, instructions: string | undefined, skills: Skill[], mcp?: string) {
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
            compat: piChatCompat(model),
          },
        ],
      },
    },
  }
  const settings = {
    shellPath: '/run/terminal/bash',
    retry: { enabled: false, provider: { maxRetries: 0 } },
    cacheWarming: 'off',
    compaction: { enabled: false },
    enableAnalytics: false,
  }
  await writeFile(join(root, 'models.json'), JSON.stringify(models))
  await writeFile(join(root, 'settings.json'), JSON.stringify(settings))
  const config = !mcp && localMcpConfig(skills, 'pi')
  if (config) await writeFile(join(root, 'mcp.json'), config, { flag: 'wx', mode: 0o400 })
  const settingsMounts = ['settings.json', 'models.json'].flatMap((name) =>
    ['--ro-bind', join(root, name), '/home/actor/.pi/agent/' + name])
  if (mcp || config) settingsMounts.push('--ro-bind', mcp ?? join(root, 'mcp.json'), '/home/actor/.pi/agent/mcp.json')
  const services = piMcpServers(skills).map((server) => 'mcp__' + server + '__*')
  return {
    settings: settingsMounts,
    argv: [
      ...piFlags(instructions, !!(mcp || config)), '--mode', 'json', '--print',
      '--provider', 'customization', '--model', model, '--thinking', piThinking(input.model.thinkingLevel),
      '--tools', [...tools, ...services].join(','),
      '--append-system-prompt', input.files?.components
        ? 'Task materials are in the prompt, /work and the listed task environment tools and paths. Your working directory is /work.'
        : 'All task materials are in the prompt or /work. Look only there. Your working directory is /work.',
    ],
  }
}

type PiEvent = {
  type: string
  message: { role: string; stopReason: string; content: { type: string; text: string }[] }
  toolName: string
  toolCallId: string
  args: { command: string }
  result?: PiToolResult & { content?: { type: string; text?: string }[] }
  isError?: boolean
  aborted?: boolean
}

export function piDecoder(skills: Skill[], recorder: ExecutionRecorder) {
  const labels = new Map<string, string>()
  let output = ''
  let completed = false
  let settled = false
  return {
    accept(event: PiEvent) {
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        completed = event.message.stopReason === 'stop'
        output = event.message.content.filter((part) => part.type === 'text').map((part) => part.text).join('')
      } else if (event.type === 'tool_execution_start') {
        const { toolName, toolCallId } = event
        if (toolName === 'bash') {
          const label = typeof event.args?.command === 'string' ? commandLabel(event.args.command, skills) : undefined
          recorder.start(toolCallId, 'shell', label, event.args)
          if (label) labels.set(toolCallId, label)
          else recorder.gap()
        } else if (localTool(toolName)) recorder.start(toolCallId, toolName)
        else if (piMcpTool(toolName, skills)) recorder.start(toolCallId, 'mcp', undefined, event.args)
      } else if (event.type === 'tool_execution_end') {
        const { toolName, toolCallId, result, isError } = event
        const text = result?.content?.filter(part => part.type === 'text').map(part => part.text).join('\n')
        if (toolName === 'bash') {
          const command = labels.get(toolCallId)
          labels.delete(toolCallId)
          if (!command) recorder.gap()
          const code = result?.structuredContent?.exit_code
          recorder.shell(toolCallId, {
            command: command ?? 'shell', cwd: '/work', failed: isError,
            exitCode: typeof code === 'number' && Number.isSafeInteger(code) ? code : null,
          }, text)
        } else if (localTool(toolName)) {
          recorder.local(toolCallId, toolName, isError ? 'failed' : isError === false ? 'succeeded' : 'unknown', text)
        } else {
          recordPiMcp(toolName, result, isError, skills, (tool, status, entry) =>
            recorder.service(toolCallId, tool, status, entry, text))
        }
      } else if (event.type === 'agent_settled') settled = !event.aborted
    },
    result: () => settled && completed ? output : undefined,
  }
}

export function runPiActor(input: ActorInput) {
  return runChatActor(input, {
    id: 'pi', installation: piInstallation, sandbox: piSandbox, bridge, tools, mcpTool: piMcpTool, configure, decoder: piDecoder,
    observed: (messages, skill, state) => observedPiSkill(
      messages, skill, input.prompt, skill.kind === 'instruction' && observedProject(messages, state.instructions), state.skills,
    ),
  })
}
