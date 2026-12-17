// Runs entirely inside a fresh network namespace. No bridge to the host,
// credentials or project commands. Check native MCP discovery without
// invoking any advertised tools. Only request the native skill reader.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { json } from 'node:stream/consumers'

const { names, prefixes, installed, rules } = JSON.parse(process.argv[2]) as {
  names: string[]
  prefixes: string[]
  installed: boolean
  rules: boolean
}
const expected = new Set(installed ? names : [])
const source = 'Instructions from: /work/AGENTS.md'
const instructions = rules ? readFileSync('/work/AGENTS.md', 'utf8').trim() : ''
let observed = false
const server = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') process.exit(1)
  const { messages, tools = [] } = await json(request) as {
    messages: { role: string; content: string }[]
    tools?: { type: string; function: { name: string } }[]
  }
  // Each selected server must have exposed at least one native tool. Keep
  // permissions unchanged on removal, so a residual tool cannot be hidden.
  for (const prefix of prefixes) {
    const visible = tools.some(tool => tool.type === 'function' && tool.function.name.startsWith(prefix) &&
      /^[a-zA-Z0-9_-]+$/.test(tool.function.name.slice(prefix.length)))
    if (visible !== installed) process.exit(2)
  }
  const system = messages.filter((item) => item.role === 'system').map((item) => item.content).join('\n')
  // OpenCode also ships built-in skills. Require the requested project IDs
  // in the native list on install and their absence in a fresh removal check.
  const list = /<available_skills>([\s\S]*?)<\/available_skills>/.exec(system)?.[1]
  if (!list && !system.includes('No skills are currently available.')) process.exit(1)
  if (names.some((id) => !!list?.includes('<id>' + id + '</id>') !== installed)) process.exit(1)
  if (rules ? !system.includes(source + '\n' + instructions) : system.includes(source)) process.exit(1)

  const calls = !observed && installed ? names.map((id, index) => ({
    index, id: 'check-' + index, type: 'function',
    function: { name: 'skill', arguments: JSON.stringify({ id }) },
  })) : []
  observed = true
  const delta = calls.length ? { role: 'assistant', tool_calls: calls } : { role: 'assistant', content: 'checked' }
  const chunk = {
    id: 'offline', object: 'chat.completion.chunk', created: 1, model: 'probe',
    choices: [{ index: 0, delta, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
  }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
})
await new Promise<void>((ready) => server.listen(7240, '127.0.0.1', ready))
const config = {
  model: 'offline/probe',
  snapshots: false,
  automations: false,
  lsp: false,
  permissions: [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'skill', resource: '*', effect: 'allow' },
    ...prefixes.map(prefix => ({ action: prefix + '*', resource: '*', effect: 'allow' })),
  ],
  providers: {
    offline: {
      name: 'Offline check', package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:7240/v1', apiKey: 'offline' },
      models: {
        probe: { name: 'probe', modelID: 'probe', capabilities: { tools: true, input: ['text'], output: ['text'] } },
      },
    },
  },
}
const child = spawn('/opt/opencode', [
  '--standalone', 'run', '--format', 'json', '--title', 'Installation check', '--model', config.model, '--agent', 'build',
], { env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }, stdio: ['pipe', 'pipe', 'ignore'] })
const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
child.stdin.end('Check the installed project skills.')
let finished = false
for await (const line of createInterface({ input: child.stdout })) {
  const { type, part } = JSON.parse(line)
  if (type === 'error') process.exit(1)
  if (type === 'step_finish') finished = part.reason === 'stop'
  if (type !== 'tool_use') continue
  const { input, metadata, status } = part.state
  const descriptor = metadata?.metadata ?? metadata
  if (part.tool !== 'skill' || status !== 'completed' || !expected.delete(input.id) ||
      descriptor?.name !== input.id || descriptor.directory !== '/work/.agents/skills/' + input.id)
    process.exit(1)
}
const status = await closed
server.close()
if (status !== 0 || !finished || !observed || expected.size) process.exitCode = 1
