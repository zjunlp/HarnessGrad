import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import type { TestContext } from 'node:test'
import { piVersion } from '../src/planner-sdk.ts'

export async function createOfflinePiSdkStub(t: TestContext, root: string) {
  const sdkDir = join(root, 'fake-pi-sdk')
  const binPath = join(sdkDir, 'dist/bundle/cli.js')
  await mkdir(join(sdkDir, 'dist/bundle'), { recursive: true })
  await writeFile(
    join(sdkDir, 'package.json'),
    JSON.stringify({
      name: '@earendil-works/pi-coding-agent',
      version: piVersion,
      type: 'module',
      bin: { pi: 'dist/bundle/cli.js' },
    }),
  )
  await writeFile(binPath, '#!/usr/bin/env node\n', { mode: 0o700 })
  await writeFile(
    join(sdkDir, 'dist/index.js'),
    [
      'const make = (name) => () => ({',
      '  name,',
      '  description: name,',
      '  parameters: { type: "object", properties: {} },',
      '  execute: async () => ({ content: [{ text: "" }] }),',
      '});',
      'export const createReadTool = make("read");',
      'export const createEditTool = make("edit");',
      'export const createWriteTool = make("write");',
      'export const createBashTool = make("bash");',
      'export const formatSkillsForPrompt = () => "";',
    ].join('\n'),
  )
  const prev = process.env.HG_CUSTOMIZATION_PI_BIN
  process.env.HG_CUSTOMIZATION_PI_BIN = binPath
  t.after(() => {
    if (prev === undefined) delete process.env.HG_CUSTOMIZATION_PI_BIN
    else process.env.HG_CUSTOMIZATION_PI_BIN = prev
  })
}

export async function startFakeOpenAIServer(
  t: TestContext,
  handler: (info: {
    isPeer: boolean
    messages: Record<string, unknown>[]
    lastToolResult?: { text: string; isError?: boolean }
    turn: number
  }) => { tool?: { name: string; args: Record<string, unknown> }; text?: string },
) {
  let mainTurn = 0
  let peerTurn = 0
  const server = createServer(async (req, res) => {
    const body = (await json(req)) as {
      model: string
      tools: { function?: { name: string }; name?: string }[]
      messages: Record<string, unknown>[]
    }
    const toolNames = body.tools.map((tool) => tool.function?.name ?? tool.name ?? '')
    const isPeer = toolNames.includes('read_review_material')
    const turn = isPeer ? ++peerTurn : ++mainTurn
    const last = body.messages.at(-1)
    let lastToolResult: { text: string; isError?: boolean } | undefined
    if (last && last.role === 'tool') {
      const content = typeof last.content === 'string' ? last.content : JSON.stringify(last.content)
      lastToolResult = { text: content }
    }
    const action = handler({ isPeer, messages: body.messages, lastToolResult, turn })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = (delta: unknown, finish_reason: string | null = null) =>
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'trial-synthetic',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      )
    chunk({ role: 'assistant' })
    if (action.tool) {
      chunk({
        tool_calls: [
          {
            id: `call_${isPeer ? 'peer' : 'main'}_${turn}`,
            index: 0,
            type: 'function',
            function: { name: action.tool.name, arguments: JSON.stringify(action.tool.args) },
          },
        ],
      })
      chunk({}, 'tool_calls')
    } else {
      chunk({ content: action.text ?? 'done' })
      chunk({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  return `http://127.0.0.1:${addr.port}/v1`
}
