// This wrapper is mounted inside Bubblewrap. It runs only for file tasks, after
// the public inputs and any skills have been mounted read-only.
import { spawn } from 'node:child_process'
import { Socket } from 'node:net'
import { json } from 'node:stream/consumers'
import {
  closeSync, constants, fstatSync, openSync, opendirSync, readSync, statfsSync,
} from 'node:fs'

async function collectArtifacts() {
  const channel = new Socket({ fd: 3, readable: true, writable: true })
  channel.write(Buffer.of(1))
  const manifest = await json(channel) as { inputs: string[]; outputs: string[]; binary: string[] }
  const inputs = new Set<string>(manifest.inputs)
  const outputs = new Set<string>(manifest.outputs)
  const binary = new Set<string>(manifest.binary)
  const artifacts: Record<string, string> = Object.create(null)
  let extraArtifactCount = 0
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const fs = statfsSync('/work')
  // Reject sparse output that would exceed the workspace capacity when read.
  let remaining = fs.bsize * fs.blocks
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  function visit(path: string, prefix: string) {
    const directory = openSync(path, flags | constants.O_DIRECTORY)
    try {
      // Keep each parent pinned. A replaced directory or a symlink cannot
      // redirect the next lookup outside the workspace.
      const parent = '/proc/self/fd/' + directory
      const dir = opendirSync(parent)
      try {
        for (let entry; (entry = dir.readSync());) {
          const name = entry.name
          if (name.includes('\uFFFD')) throw new Error()
          const relative = prefix + name
          if (relative === '.agents' || inputs.has(relative)) continue
          const child = parent + '/' + name
          if (entry.isDirectory()) {
            visit(child, relative + '/')
            continue
          }
          if (!entry.isFile()) throw new Error()
          // Unrequested scratch files may contain sensitive intermediates.
          // Count them for grading without opening them or exporting names.
          if (!outputs.has(relative)) {
            extraArtifactCount++
            continue
          }
          const fd = openSync(child, flags)
          try {
            const info = fstatSync(fd)
            remaining -= info.size + Buffer.byteLength(relative)
            if (!info.isFile() || info.nlink !== 1 || remaining < 0) throw new Error()
            const bytes = Buffer.alloc(info.size)
            for (let offset = 0; offset < bytes.length;) {
              const length = readSync(fd, bytes, offset, bytes.length - offset, null)
              if (!length) throw new Error()
              offset += length
            }
            const value = binary.has(relative) ? bytes.toString('base64') : utf8.decode(bytes)
            if (value.includes('\0')) throw new Error()
            artifacts[relative] = value
          } finally { closeSync(fd) }
        }
      } finally { dir.closeSync() }
    } finally { closeSync(directory) }
  }
  visit('/work', '')
  return { artifacts, extraArtifactCount }
}

const [command, ...args] = process.argv.slice(2)
// Never forward the collector's private channel to the actor or its tools.
const task = spawn(command, args, { stdio: ['inherit', 'inherit', 'inherit'] })
const code = await new Promise<number | null>(resolve => {
  task.once('error', () => resolve(null))
  task.once('close', resolve)
})
// Keep the exit status separate from file collection. The host decides
// whether this report is a submission or evidence of an interrupted turn.
if (code !== 0) process.exitCode = code ?? 1
try {
  // A crashed command may have left a partial JSON line on stdout.
  process.stdout.write('\n' + JSON.stringify({ type: 'file.artifacts', ...await collectArtifacts() }) + '\n')
} catch {
  process.stdout.write('\n{"type":"file.invalid"}\n')
  process.exitCode ||= 1
}
