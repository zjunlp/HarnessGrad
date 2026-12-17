import assert from 'node:assert/strict'
import { nativeFixture } from './native-fixture.ts'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import type { Check, Skill } from '../contract.ts'
import { runActor } from '../src/actor.ts'
import { runOpenCodeActor } from '../src/opencode-actor.ts'
import { runPiActor } from '../src/pi-actor.ts'
import { gradeFiles, publicFiles } from '../src/file-task.ts'

// The local model only chooses the installed script. It neither receives
// these bytes nor invents an answer file in a mocked tool result.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const data = Buffer.concat([Buffer.from([255, 0, 3, 4]), Buffer.from(png, 'base64')]).toString('base64')
const check: Check = {
  label: '解包',
  prompt: '去掉输入文件开头的四个字节并输出 PNG 和统计。',
  match: 'exact',
  purpose: 'private-purpose',
  expected: 'private-expectation',
  fileTask: {
    inputs: { 'raw.dat': data },
    outputs: { 'output.png': png, 'count.json': '{"n":68.001}' },
    encodings: { 'raw.dat': 'base64', 'output.png': 'base64' },
    evaluators: { 'output.png': { kind: 'bytes' }, 'count.json': { kind: 'json', absoluteTolerance: 0.01 } },
  },
}
const skill: Skill = {
  name: 'extract-item',
  summary: '解包',
  markdown: '---\nname: extract-item\ndescription: Extract a packed file.\n---\nUse scripts/extract.py.\n',
  files: {
    'scripts/failed.py': 'raise SystemExit(9)\n',
    'scripts/extract.py': [
      'import json, os',
      'from pathlib import Path',
      'path = Path("raw.dat")',
      'assert os.statvfs(path).f_flag & os.ST_RDONLY',
      'assert not Path("output.png").exists()',
      'payload = path.read_bytes()[4:]',
      'assert payload.startswith(bytes([137, 80, 78, 71]))',
      'Path("output.png").write_bytes(payload)',
      'Path("count.json").write_text(json.dumps({"n":len(payload)}))',
    ].join('\n'),
  },
}

function codex(res: ServerResponse, n: number, cmd?: string) {
  const id = 'resp_' + n
  const item = cmd
    ? {
        type: 'function_call',
        name: 'exec_command',
        status: 'completed',
        id: 'fc_' + n,
        call_id: 'call_' + n,
        arguments: JSON.stringify({ cmd }),
      }
    : {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        id: 'msg_' + n,
        content: [{ type: 'output_text', text: 'done', annotations: [] }],
      }
  const event = (type: string, fields: object) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  event('response.created', { response: { id } })
  event('response.output_item.added', { output_index: 0, item })
  if (!cmd) event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'done' })
  event('response.output_item.done', { output_index: 0, item })
  event('response.completed', {
    response: {
      id,
      model: 'glm-5.3-flash',
      status: 'completed',
      object: 'response',
      output: [item],
      usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 },
    },
  })
  res.end()
}

function chat(name: string) {
  return (res: ServerResponse, n: number, command?: string) => {
    const delta = command
      ? {
          tool_calls: [
            {
              index: 0,
              id: 'tc' + n,
              type: 'function',
              function: { name, arguments: JSON.stringify({ command }) },
            },
          ],
        }
      : { content: 'done' }
    const chunk = { id: 'req' + n, object: 'chat.completion.chunk', model: 'glm-5.3-flash', created: 123 }
    for (const choice of [
      { delta: { role: 'assistant' } },
      { delta },
      { delta: {}, finish_reason: command ? 'tool_calls' : 'stop' },
    ])
      res.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, ...choice }] }) + '\n\n')
    res.end('data: [DONE]\n\n')
  }
}

for (const [harness, invoke, respond] of [
  ['codex', runActor, codex],
  ['pi', runPiActor, chat('bash')],
  ['opencode', runOpenCodeActor, chat('shell')],
] as const) {
  test(harness + ' reads a binary attachment for a written reply with no requested output files',
    nativeFixture(harness),
    async (t) => {
      const requests: string[] = []
      const server = createServer(async (req, res) => {
        requests.push(await text(req))
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        respond(res, requests.length, requests.length === 1 ? 'echo bytes=$(wc -c < raw.dat)' : undefined)
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      t.after(() => { server.close(); server.closeAllConnections() })
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const task: Check = {
        ...check, prompt: 'Check the length and acknowledge.',
        fileTask: { inputs: { 'raw.dat': data }, outputs: {}, encodings: { 'raw.dat': 'base64' } },
      }
      const answer = await invoke({
        files: publicFiles(task), prompt: task.prompt, signal: t.signal,
        onActivity: () => {},
        model: { baseUrl: 'http://127.0.0.1:' + address.port, apiKey: 'fixture-key', model: 'glm-5.3-flash' },
      })
      assert.equal(requests.length, 2)
      assert.match(requests[0], /raw\.dat/)
      assert.match(requests[1], /bytes=72/)
      assert.ok(!requests.join('').includes(data))
      assert.doesNotMatch(requests.join(''), /private-expectation|private-purpose|完成后简短说明/)
      assert.deepEqual(answer.artifacts, {})
      assert.ok(answer.output.trim())
    })
  test(
    harness + ' handles immutable raw bytes and returns a binary+text mixed delivery',
    nativeFixture(harness),
    async (t) => {
      const requests: string[] = []
      const activities: string[] = []
      const scripts = ['failed.py', 'extract.py']
      const server = createServer(async (req, res) => {
        const script = scripts[requests.length]
        requests.push(await text(req))
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        respond(
          res,
          requests.length,
          script && 'python3 .agents/skills/extract-item/scripts/' + script + ' private-argv',
        )
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      t.after(() => {
        server.close()
        server.closeAllConnections()
      })
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const answer = await invoke({
        files: publicFiles(check),
        prompt: check.prompt,
        signal: t.signal,
        skills: [skill],
        model: { baseUrl: 'http://127.0.0.1:' + address.port, apiKey: 'fixture-key', model: 'glm-5.3-flash' },
        onActivity: (event) => activities.push(event),
      })
      assert.equal(requests.length, 3)
      assert.deepEqual(answer.executions, [
        { kind: 'python', component: skill.name, entry: 'scripts/failed.py', status: 'failed' },
        { kind: 'python', component: skill.name, entry: 'scripts/extract.py', status: 'succeeded' },
      ])
      assert.deepEqual(answer.artifactEncodings, { 'output.png': 'base64' })
      assert.equal(answer.artifacts?.['output.png'], png)
      assert.equal(gradeFiles(check, { ...answer, durationMs: 0 }).status, 'pass')
      for (const hidden of [
        png,
        data,
        'absoluteTolerance',
        '68.001',
        'private-expectation',
        'private-purpose',
      ])
        assert.ok(!requests.some((payload) => payload.includes(hidden)))
      assert.doesNotMatch(JSON.stringify([activities, answer.executions]), /private-argv|fixture-key|iVBOR/)
    },
  )
}
