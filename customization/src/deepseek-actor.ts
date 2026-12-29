import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Skill } from '../contract.ts'
import { completeEntry, readCommand, readTarget, type ActorInput, type ReadCheck } from './actor.ts'
import { skillBody } from './bundle-files.ts'
import { messageText, observedRead, runChatActor, type Message, type ToolCall } from './chat-actor.ts'
import { commandEvidence } from './command-label.ts'
import { deepseekArgs, deepseekEnv, deepseekPatch } from './deepseek-config.ts'
import { deepseekMcpServers, deepseekMcpTool, recordDeepseekMcp } from './deepseek-mcp.ts'
import { deepseekCommand, deepseekInstallation, deepseekSandbox } from './deepseek-runtime.ts'
import { localTool, type ExecutionRecorder } from './execution-trace.ts'

const bridge = readFileSync(new URL('./deepseek-bridge.ts', import.meta.url))
const policy = readFileSync(new URL('./deepseek-policy.mjs', import.meta.url))
const tools = new Set(['read', 'edit', 'write', 'skill', 'bash'])

// DSH passes its Bubblewrap profile followed by "-- bash -c command". Admit
// only the workspace-write shape and run it in our narrower namespace, which
// also hides the CLI, session, outer home, relay and model socket.
const runner = [
  '[[ $# == 18 && "${*:1:17}" == "--ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent --tmpfs /tmp --bind /work /work -- bash -c" ]] ||',
  '{ echo "Unexpected DSH sandbox profile" >&2; exit 1; }',
  'exec /run/terminal/bash -c "${18}"',
].join('\n')

async function configure(root: string, input: ActorInput, _instructions: string | undefined, skills: Skill[], mcp?: string) {
  const config = { tools: [...tools], servers: deepseekMcpServers(skills).map(server => server.prefix) }
  const overlay = [
    { id: 'sandbox', config: {
      runnerCommand: ['/bin/bash', '-c', runner, 'runner'],
      runnerFailureSignatures: ['Unexpected DSH sandbox profile', 'bwrap: '],
    } },
    { insert: [{ id: 'task-policy', name: '/run/deepseek-policy.mjs', config }] },
  ]
  const settings = Object.entries(deepseekEnv).flatMap(([key, value]) => ['--setenv', key, value])
  for (const [file, content] of [
    ['model.yml', deepseekPatch(input.model, mcp ? [] : skills)],
    ['policy.yml', JSON.stringify(overlay)],
    ['deepseek-policy.mjs', policy],
  ] as const) {
    const path = join(root, file)
    await writeFile(path, content, { flag: 'wx', mode: 0o400 })
    settings.push('--ro-bind', path, '/run/' + file)
  }
  const registry = mcp ? '/run/harnessgrad-mcp.yml' : undefined
  if (mcp && registry) settings.push('--ro-bind', mcp, registry)
  return { settings, argv: [...deepseekCommand, ...deepseekArgs('/run/model.yml', '/run/policy.yml', registry)] }
}

function expanded(skill: Skill, text: string) {
  if (skill.kind === 'reference' || skill.kind === 'template') return false
  const body = skillBody(skill.markdown)
  return !!body && text.startsWith('<skill_content name="' + skill.name + '">\n<skill_resources>\n' +
    'Base directory for this skill: /work/.agents/skills/' + skill.name + '\n') &&
    text.endsWith('<skill_instructions>\n' + body + '\n</skill_instructions>\n</skill_content>')
}

function checkRead(call: ToolCall, skill: Skill, installed: Skill[]): ReadCheck | undefined {
  try {
    const args = JSON.parse(call.function.arguments)
    const name = call.function.name
    if (name === 'skill' && args.name === skill.name) return text => expanded(skill, text)
    if (name === 'bash' && typeof args.command === 'string' &&
        (args.workdir === undefined || typeof args.workdir === 'string'))
      return readCommand(args.command, skill, installed, args.workdir)
    const entry = readTarget(skill)
    if (name !== 'read' || !entry || typeof args.file_path !== 'string') return
    const path = join('/work/.agents/skills', skill.name, entry)
    if (resolve('/work', args.file_path) !== path) return
    return text => {
      const start = '<path>' + path + '</path>\n<type>file</type>\n<content>\n'
      if (!text.startsWith(start)) return false
      const lines = text.slice(start.length).split('\n')
      const size = lines.length - 3
      if (size < 1 || lines[size] !== '' || lines[size + 1] !== '(End of file - total ' + size + ' lines)' ||
          lines[size + 2] !== '</content>') return false
      const body = lines.slice(0, size)
      return body.every((line, i) => line.startsWith((i + 1) + ': ')) &&
        completeEntry(skill, body.map(line => line.slice(line.indexOf(': ') + 2)).join('\n'))
    }
  } catch { /* A malformed call cannot establish a read. */ }
}

function observed(messages: Message[], skill: Skill, installed: Skill[], prompt: string, instructions?: string) {
  // A source prompt can imitate an instruction or an expanded skill. DSH
  // emits both as separate user messages after the actual task.
  const first = messages.findIndex(m => m.role === 'user')
  if (first < 0) return false
  if (skill.kind === 'instruction') {
    const marker = '\nInstructions from: AGENTS.md\n\n' + instructions?.trim() + '\n\n</system-reminder>'
    return !!instructions && messages.slice(first + 1).some(m => m.role === 'user' &&
      messageText(m).startsWith('<system-reminder>\n') && messageText(m).endsWith(marker))
  }
  if (observedRead(messages, call => checkRead(call, skill, installed))) return true
  return prompt.split(/\s+/).includes('/' + skill.name) &&
    messages.slice(first + 1).some(m => m.role === 'user' && expanded(skill, messageText(m)))
}

type Event = {
  type: string; sessionId?: string; phase?: string; reason?: { kind: string }; text?: string
  callId: string; tool: string; input?: { command?: string; workdir?: string }
  status?: 'completed' | 'error'; result?: string; truncated?: boolean; exitCode?: number | null; interrupted?: boolean
}

export function deepseekDecoder(skills: Skill[], recorder: ExecutionRecorder) {
  const open = new Map<string, {
    tool: string; command?: string; root?: boolean; exitCode?: number | null; interrupted?: boolean; ambiguous?: boolean
  }>()
  let session: string | undefined
  let completed = false
  let output: string | undefined
  let invalid = false
  return {
    accept(event: Event) {
      const { callId, type } = event
      if (output !== undefined || type === 'error') invalid = true
      if (type === 'session') {
        if (session || !event.sessionId) invalid = true
        session = event.sessionId
      } else if (type === 'status' && event.phase === 'turn_end') {
        completed = event.reason?.kind === 'completed'
      } else if (type === 'final') {
        if (!session || event.sessionId !== session || !completed || event.reason?.kind !== 'completed' ||
            typeof event.text !== 'string') invalid = true
        output = event.text
      } else if (type === 'tool_call') {
        const { tool, input } = event
        // Never attach the next result to the first of two outstanding
        // requests with the same ID. Keep its start as an unresolved event.
        const prior = open.get(callId)
        if (prior) {
          prior.ambiguous = true
          return recorder.gap('ambiguous_call', callId)
        }
        if (event.truncated) return recorder.gap('truncated_input')
        if (!callId) return recorder.gap()
        if (tool === 'bash') {
          if (typeof input?.command !== 'string' ||
              (input.workdir !== undefined && typeof input.workdir !== 'string')) return recorder.gap()
          const root = !input.workdir || ['.', '/work', '/work/'].includes(input.workdir)
          const label = commandEvidence(input.command, skills)
          const command = !root && label.relative ? label.command.split(' ')[0] : label.command
          recorder.start(callId, 'shell', command, input)
          open.set(callId, { tool, command, root })
        } else if (localTool(tool) || deepseekMcpTool(tool, skills)) {
          recorder.start(callId, localTool(tool) ? tool : 'mcp', undefined, input)
          open.set(callId, { tool })
        }
      } else if (type === 'shell_exit') {
        const call = open.get(callId)
        if (!call || call.tool !== 'bash') return recorder.gap('unmatched_exit')
        if (call.ambiguous) return
        if (call.exitCode !== undefined) {
          call.exitCode = null
          return recorder.gap('unmatched_exit', callId)
        }
        call.exitCode = Number.isSafeInteger(event.exitCode) ? event.exitCode : null
        call.interrupted = event.interrupted
      } else if (type === 'tool_result') {
        const call = open.get(callId)
        if (call?.ambiguous) return
        open.delete(callId)
        if (event.truncated) recorder.gap('truncated_result', callId)
        if (!call) return recorder.gap('unmatched_result')
        const { status, result } = event
        if (call.tool === 'bash') {
          if (status === 'completed' && call.exitCode === undefined) recorder.gap('missing_exit', callId)
          recorder.shell(callId, {
            command: call.command!, cwd: call.root ? '/work' : 'other', exitCode: call.exitCode ?? null,
            failed: status === 'error' || call.interrupted,
          }, result)
        } else if (localTool(call.tool)) {
          recorder.local(callId, call.tool,
            status === 'completed' ? 'succeeded' : status === 'error' ? 'failed' : 'unknown', result)
        } else {
          recordDeepseekMcp(call.tool, status, skills, (name, status, entry) =>
            recorder.service(callId, name, status, entry, result))
        }
      }
    },
    result: () => invalid ? undefined : output,
  }
}

export function runDeepSeekActor(input: ActorInput) {
  return runChatActor(input, {
    id: 'deepseek-harness', installation: deepseekInstallation, sandbox: deepseekSandbox, bridge, tools,
    configure, decoder: deepseekDecoder, mcpTool: deepseekMcpTool,
    observed: (messages, skill, state) => observed(messages, skill, state.skills, input.prompt, state.instructions),
  })
}
