import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Skill } from '../contract.ts'
import { completeEntry, readCommand, readTarget, type ActorInput, type ReadCheck } from './actor.ts'
import { skillBody } from './bundle-files.ts'
import {
  messageText, observedRead, runChatActor, type Message, type ToolCall,
} from './chat-actor.ts'
import { localTool, type ExecutionRecorder } from './execution-trace.ts'
import { commandEvidence } from './command-label.ts'
import { openCodeMcpServers, openCodeMcpSettings, openCodeMcpTool } from './opencode-mcp.ts'
import { opencodeInstallation, opencodeSandbox } from './opencode-runtime.ts'

const tools = new Set(['read', 'write', 'edit', 'shell', 'skill'])
const bridge = readFileSync(new URL('./opencode-bridge.ts', import.meta.url))

function configuration(skills: Skill[], instructions?: string) {
  const actions = [...tools, ...openCodeMcpServers(skills).map(({ prefix }) => prefix + '*')]
  return {
    model: 'harnessgrad/answer',
    providers: {
      harnessgrad: {
        name: 'HarnessGrad',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:7240/v1', apiKey: 'local-bridge' },
        models: {
          answer: {
            name: 'Answer', modelID: 'answer',
            capabilities: { tools: true, input: ['text'], output: ['text'] },
          },
        },
      },
    },
    snapshots: false,
    automations: false,
    lsp: false,
    // Keep project config disabled even when an input is named opencode.json.
    // Only the read-only project resources are eligible for native discovery.
    skills: ['/work/.agents/skills'],
    instructions: instructions ? ['/work/AGENTS.md'] : [],
    permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      ...actions.map((action) => ({ action, resource: '*', effect: 'allow' })),
    ],
  }
}

function checkFor(call: ToolCall, skill: Skill, installed: Skill[]): ReadCheck | undefined {
  const entry = readTarget(skill)
  if (!entry) return
  const directory = '/work/.agents/skills/' + skill.name
  const target = directory + '/' + entry
  try {
    const args = JSON.parse(call.function.arguments)
    if (call.function.name === 'skill' && args.id === skill.name && entry === 'SKILL.md') {
      const body = skillBody(skill.markdown)
      const prefix = '<skill_content name="' + skill.name + '">\n# Skill: ' + skill.name + '\n\n'
      return (text) => !!body && text.startsWith(prefix + body + '\n\nBase directory for this skill: ' + directory + '\n')
    }
    if (call.function.name === 'read' && typeof args.path === 'string' && resolve('/work', args.path) === target) {
      // OpenCode displays numbered lines. A directory listing or partial page
      // must not count, even when it contains an entry path or its description.
      return (text) => {
        const [header, ...lines] = text.split('\n')
        const displayed = header.match(/^Read file (.+), lines 1-(\d+)$/)
        if (!displayed || resolve('/work', displayed[1]) !== target || Number(displayed[2]) !== lines.length)
          return false
        if (!lines.every((line, index) => line.startsWith(index + 1 + ': '))) return false
        return completeEntry(skill, lines.map((line) => line.slice(line.indexOf(': ') + 2)).join('\n'))
      }
    }
    if (call.function.name === 'shell' && typeof args.command === 'string' &&
        (args.workdir === undefined || typeof args.workdir === 'string'))
      return readCommand(args.command, skill, installed, resolve('/work', args.workdir ?? '.'))
  } catch {
    // An invalid tool invocation is not usage evidence.
  }
}

// Observe what the CLI actually returned to the model, not its skill index,
// a model-authored claim, or a tool event without a corresponding result.
export function observedOpenCodeSkill(messages: Message[], skill: Skill, installed: Skill[], instructions?: string) {
  if (skill.kind === 'mcp') return false // Only the CLI's completed MCP invocation counts.
  if (skill.kind === 'instruction') {
    if (!instructions) return false
    const block = 'Instructions from: /work/AGENTS.md\n' + instructions.replaceAll('\r\n', '\n')
    return messages.some((m) => m.role === 'system' && messageText(m).includes(block))
  }
  return observedRead(messages, (call) => checkFor(call, skill, installed))
}

type Metadata = { exit?: number }
type OpenCodeEvent = {
  error?: { type?: string }
  type: string
  sessionID?: string
  part?: {
    id: string
    messageID: string
    tool: string
    reason?: string
    text: string
    state?: {
      status: string
      output?: unknown
      error?: unknown
      input: { command?: string; workdir?: string }
      metadata?: Metadata & {
        metadata?: Metadata
        providerCall?: { executed?: boolean }
        providerResult?: { executed?: boolean }
      }
    }
  }
}

export function openCodeDecoder(skills: Skill[], recorder: ExecutionRecorder) {
  const seen = new Set<string>()
  let session: string | undefined
  let message: string | undefined
  let output = ''
  let complete = false
  let malformed = false
  let emptyResponse = false
  return {
    failure: () => emptyResponse ? 'OpenCode 自动续答后仍收到空回复，未确认本次提交。' : undefined,
    accept(event: OpenCodeEvent) {
      if (event.type === 'error' && event.error?.type === 'empty-response') emptyResponse = true
      if (event.type === 'error' || event.type === 'retry') malformed = true
      const part = event.part
      if (!part || !event.sessionID || !part.messageID) return
      session ??= event.sessionID
      if (session !== event.sessionID) return
      if (event.type === 'step_start') {
        message = part.messageID
        complete = false
        output = ''
      }
      if (message !== part.messageID) return
      if (event.type === 'text') output += part.text
      if (event.type === 'step_finish') complete = part.reason === 'stop'
      if (event.type !== 'tool_use' || !part.id) return
      // part.id is supplied by the model and can recur on a later step.
      const id = part.messageID + '/' + part.id
      if (seen.has(id)) return
      const tool = part.state
      const kind = part.tool === 'shell' || localTool(part.tool) ? part.tool
        : openCodeMcpTool(part.tool, skills) ? 'mcp' : undefined
      if (!kind) return
      if (!tool) return recorder.gap()
      if (tool.metadata?.providerCall?.executed || tool.metadata?.providerResult?.executed) return
      if (tool.status === 'running') return recorder.start(id, kind)
      if (tool.status === 'pending') return
      if (tool.status !== 'completed' && tool.status !== 'error') return recorder.gap()
      seen.add(id)
      const failed = tool.status === 'error' || !!tool.error
      const details = tool.error ?? tool.output
      if (kind === 'mcp') {
        // OpenCode maps a native isError result to the error state.
        recorder.service(id, part.tool, failed ? 'failed'
          : typeof tool.output === 'string' ? 'succeeded' : 'unknown', undefined, details)
        return
      }
      if (kind !== 'shell') return recorder.local(id, kind, failed ? 'failed' : 'succeeded', details)
      const metadata = tool.metadata?.metadata ?? tool.metadata
      const exitCode = typeof metadata?.exit === 'number' && Number.isSafeInteger(metadata.exit) ? metadata.exit : null
      const raw = tool.input?.command
      const dir = tool.input?.workdir
      if (typeof raw !== 'string' && !failed) recorder.gap()
      const label = commandEvidence(typeof raw === 'string' ? raw : '', skills)
      const cwd = !tool.input || (dir !== undefined && typeof dir !== 'string') ? 'unknown'
        : resolve('/work', dir ?? '.') === '/work' ? '/work' : 'other'
      // Relative operands can name a different script after a chdir.
      const command = label.relative && cwd !== '/work' ? label.command.split(' ')[0] : label.command
      recorder.shell(id, { command, exitCode, failed, cwd }, details)
    },
    result: () => !malformed && complete ? output : undefined,
  }
}

export function runOpenCodeActor(input: ActorInput) {
  return runChatActor(input, {
    id: 'opencode', installation: opencodeInstallation, sandbox: opencodeSandbox,
    localModel: 'answer', bridge, tools, decoder: openCodeDecoder, mcpTool: openCodeMcpTool,
    observed: (messages, skill, state) => observedOpenCodeSkill(messages, skill, state.skills, state.instructions),
    async configure(root, _input, instructions, skills) {
      const config = configuration(skills, instructions)
      return {
        settings: [
          '--setenv', 'OPENCODE_DISABLE_PROJECT_CONFIG', '1',
          ...await openCodeMcpSettings(root, skills),
          '--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify(config),
        ],
        argv: [
          '--standalone', 'run', '--format', 'json', '--auto',
          // An explicit title suppresses the separate automatic title model call.
          '--title', 'Trial', '--model', config.model, '--agent', 'build',
        ],
      }
    },
  })
}
