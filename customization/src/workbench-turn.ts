import type { ChildProcess } from 'node:child_process'
import { closeSync, readFileSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { Socket } from 'node:net'
import { join } from 'node:path'
import type { Message } from './chat-actor.ts'
import type { Model } from './config.ts'
import { contentCheck } from './workbench-content.ts'
import { piChatCompat } from './thinking.ts'
import { checkSpace, workspaceBytes, writableBytes, type StorageLimits } from './workbench-storage.ts'
import { checkQuota, stageFile, verifyWorkbenchFiles, WorkbenchFileError } from './workbench-files.ts'

// Host-only capability supplied by the delivery service. No trial, project
// database, browser request or CLI event can choose these mount sources.
export const workbenchTurn = Symbol('workbench')
export type WorkbenchTurn = {
  inputs: string
  staging: string
  limits: StorageLimits
  history: { prompt: string; output: string }[]
}

// Keep CLI commands and user messages intact. The host adds its file policy
// to the system prompt and restores only previously completed user/assistant
// pairs. Neither tool results nor private reasoning are persisted or replayed.
export function resumeWorkbench(items: Partial<Message>[], history: WorkbenchTurn['history'], model: Model, prompt?: string) {
  const instructions = 'Use the working directory /work for user inputs and deliverables. Only ordinary project files persist. ' +
    'Do not create hidden files, instructions or configuration. Trial environment tools and business systems are not connected.'
  const system = items.find(item => item.role === 'system')
  if (typeof system?.content === 'string') system.content += '\n\n' + instructions
  else if (Array.isArray(system?.content)) system.content.push({
    type: model.wireApi === 'openai-responses' ? 'input_text' : 'text', text: instructions,
  })
  else items.unshift({ role: 'system', content: instructions })
  const first = items.findIndex(item => item.role === 'user')
  // Pi trims stdin, including indentation in a pasted code block. Restore
  // whitespace only on an exact trimmed match, leaving skill expansion intact.
  if (prompt && prompt !== prompt.trim()) {
    const message = items[first]
    const content = message?.content
    if (content === prompt.trim()) message.content = prompt
    else if (Array.isArray(content) && content.length === 1 && content[0].type === 'text' && content[0].text === prompt.trim())
      content[0].text = prompt
  }
  if (!history.length) return
  if (first < 0) throw new Error('无法恢复当前会话。')
  const reasoning = model.wireApi !== 'openai-responses' && piChatCompat(model.model).requiresReasoningContentOnAssistantMessages
    ? { reasoning_content: '' } : {}
  // Spreading all pairs as splice arguments would impose a JS call-stack
  // limit on the number of turns even when the model can take the input.
  const current = items.splice(first)
  for (const { prompt, output } of history)
    items.push({ role: 'user', content: prompt }, { role: 'assistant', content: output, ...reasoning })
  for (const item of current) items.push(item)
}

const files = [
  ['workbench-runner.ts', readFileSync(new URL('./workbench-runner.ts', import.meta.url))],
  ['project-file-path.ts', readFileSync(new URL('./project-file-path.ts', import.meta.url))],
  ['workbench-files.ts', readFileSync(new URL('./workbench-files.ts', import.meta.url))],
] as const

export async function mountWorkbench(root: string, { inputs, limits }: WorkbenchTurn) {
  const size = workspaceBytes()
  const usage = verifyWorkbenchFiles(inputs, limits)
  checkSpace(usage.bytes, Math.min(size, writableBytes(inputs)))
  checkSpace(1, size)
  const args = ['--ro-bind', inputs, '/run/inputs', '--size', String(size), '--tmpfs', '/work']
  for (const [name, source] of files) {
    const path = join(root, name)
    await writeFile(path, source, { flag: 'wx', mode: 0o400 })
    args.push('--ro-bind', path, '/run/' + name)
  }
  return args
}

export class SnapshotError extends Error {}

// Also used for the separate, already bounded trial input payload.
export function privateWorkbenchFile(path: string, data: Buffer, apiKey: string) {
  const check = contentCheck(path, apiKey)
  check.push(data)
  return check.private()
}

// FD 3 carries a length-delimited stream, separate from CLI JSON. Validate
// every path and byte count independently, never allocate the declared size.
export async function collectWorkbench(child: ChildProcess, staging: string, apiKey: string, limits: StorageLimits) {
  const socket = child.stdio[3]
  if (!(socket instanceof Socket)) return false
  const stream = socket[Symbol.asyncIterator]()
  let pending: Buffer = Buffer.alloc(0)
  async function consume(length: number, receive: (bytes: Buffer) => void) {
    while (length > 0) {
      if (!pending.length) {
        const chunk = await stream.next()
        if (chunk.done) throw new SnapshotError()
        pending = chunk.value
      }
      const piece = pending.subarray(0, length)
      receive(piece)
      pending = pending.subarray(piece.length)
      length -= piece.length
    }
  }
  async function read(length: number) {
    const bytes = Buffer.alloc(length)
    let offset = 0
    await consume(length, data => { offset += data.copy(bytes, offset) })
    return bytes
  }
  try {
    const available = Math.min(writableBytes(staging), workspaceBytes())
    const usage = { bytes: 0, entries: 0 }
    function entry() {
      usage.entries++
      checkQuota(usage, limits)
    }
    for (;;) {
      const header = await read(12)
      const length = header.readUInt32BE()
      const size = Number(header.readBigUInt64BE(4))
      if (!length && !size) return !pending.length && (await stream.next()).done === true
      if (!length || length >= 4096 || !Number.isSafeInteger(size)) return false
      usage.bytes += size
      checkSpace(usage.bytes, available)
      entry()
      const path = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await read(length))
      const check = contentCheck(path, apiKey)
      const fd = stageFile(staging, path, entry)
      try {
        await consume(size, data => {
          check.push(data)
          writeFileSync(fd, data)
        })
        if (check.private()) return false
      } finally {
        closeSync(fd)
      }
    }
  } catch (error) {
    if (error instanceof WorkbenchFileError && [413, 507].includes(error.statusCode)) return error
    return false
  } finally {
    socket.destroy()
  }
}
