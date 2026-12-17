// The entire CLI, synthetic provider and disposable home live in the same
// empty network namespace. No route to a real model or to the host.
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { json } from 'node:stream/consumers'

const { command, provider, names, prefixes, installed, rules } = JSON.parse(process.argv[2]) as {
  command: string[]
  provider: string
  names: string[]
  prefixes: string[]
  installed: boolean
  rules: boolean
}
writeFileSync('/tmp/provider.yml', provider, { flag: 'wx', mode: 0o400 })
const source = 'Instructions from: AGENTS.md'
const instructions = rules ? readFileSync('/work/AGENTS.md', 'utf8').trim() : ''
const remaining = new Set(installed ? names : [])
const pending = new Map<string, string>()
let observed = false
const server = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') process.exit(1)
  const { messages, tools } = await json(request) as {
    messages: { role: string; content: string | { text: string }[] }[]
    tools?: { type: string; function: { name: string } }[]
  }
  // Headless may make a separate, tool-free request to name the session.
  const first = !observed && !!tools?.length
  if (first) {
    observed = true
    const catalog = tools.filter(tool => tool.type === 'function').map(tool => tool.function.name)
    for (const prefix of prefixes) {
      const visible = catalog.some(name => name.length <= 64 && name.startsWith(prefix) &&
        /^[a-zA-Z0-9_-]+$/.test(name.slice(prefix.length)))
      if (visible !== installed) process.exit(2)
    }
    const context = messages.filter(item => item.role === 'user').flatMap(({ content }) =>
      typeof content === 'string' ? [content] : content.map(block => block.text))
    const marker = '\n' + source + '\n\n'
    if (rules ? !context.some(text => text.endsWith(marker + instructions + '\n\n</system-reminder>'))
              : context.some(text => text.includes(marker))) process.exit(1)
    const list = context.find(text => !text.includes(marker) && text.includes('\n<available_skills>\n') &&
      text.includes('\n</available_skills>\n'))
    if (names.some(name => !!list?.includes('\n- `' + name + '`: ') !== installed)) process.exit(1)
  }
  // Only invoke the built-in reader. A server's tools/list establishes
  // registration, never a successful invocation or business behavior.
  const calls = first && installed ? names.map((name, index) => ({
    index, id: 'check-' + index, type: 'function',
    function: { name: 'skill', arguments: JSON.stringify({ name }) },
  })) : []
  const delta = calls.length ? { role: 'assistant', tool_calls: calls } : { role: 'assistant', content: 'checked' }
  const chunk = {
    id: 'offline', object: 'chat.completion.chunk', created: 1, model: 'probe',
    choices: [{ index: 0, delta, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
  }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
})
await new Promise<void>((ready) => server.listen(7240, '127.0.0.1', ready))
const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'ignore'] })
const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
child.stdin.end('Check the installed project skills.')
let finished = false
for await (const line of createInterface({ input: child.stdout })) {
  const event = JSON.parse(line)
  if (event.type === 'tool_call') {
    if (event.tool !== 'skill' || pending.has(event.callId) || !remaining.delete(event.input.name)) process.exit(1)
    pending.set(event.callId, event.input.name)
  } else if (event.type === 'tool_result') {
    const name = pending.get(event.callId)
    const source = '<skill_content name="' + name + '">\n<skill_resources>\nBase directory for this skill: /work/.agents/skills/' + name + '\n'
    if (!name || event.status !== 'completed' || event.error || !event.result.startsWith(source)) process.exit(1)
    pending.delete(event.callId)
  } else if (event.type === 'final') {
    finished = event.reason?.kind === 'completed' && event.text === 'checked'
  }
}
const status = await closed
server.close()
if (status !== 0 || !finished || !observed || pending.size || remaining.size) process.exitCode = 1
