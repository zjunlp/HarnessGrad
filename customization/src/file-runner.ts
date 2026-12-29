// This wrapper is mounted inside Bubblewrap. It runs only for file tasks, after
// the public inputs and any skills have been mounted read-only.
import { isUtf8 } from 'node:buffer'
import { collectablePath } from './project-file-path.ts'
import { spawn } from 'node:child_process'
import { Socket } from 'node:net'
import { json } from 'node:stream/consumers'
import {
  closeSync, constants, fstatSync, openSync, opendirSync, readSync, statfsSync,
} from 'node:fs'

async function collectArtifacts() {
  const channel = new Socket({ fd: 3, readable: true, writable: true })
  channel.write(Buffer.of(1))
  const manifest = await json(channel) as { inputs: string[]; outputs: string[]; binary: string[]; open: boolean }
  const inputs = new Set<string>(manifest.inputs)
  const outputs = new Set<string>(manifest.outputs)
  const binary = new Set<string>(manifest.binary)
  const encoded: string[] = []
  const artifacts: Record<string, string> = Object.create(null)
  let extraArtifactCount = 0
  const omissions: Record<string, number> = {}
  function omit(reason: string) {
    omissions[reason] = (omissions[reason] ?? 0) + 1
    extraArtifactCount++
  }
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
          if (!manifest.open && name.includes('\uFFFD')) throw new Error()
          const relative = prefix + name
          if (relative === '.agents' || inputs.has(relative)) continue
          if (manifest.open && !collectablePath(relative)) {
            omit('path')
            continue
          }
          const child = parent + '/' + name
          if (entry.isDirectory()) {
            try { visit(child, relative + '/') } catch (error) {
              if (!manifest.open) throw error
              omit('read')
            }
            continue
          }
          if (!entry.isFile()) {
            if (!manifest.open) throw new Error()
            omit('type')
            continue
          }
          // A fixed contract never opens unlisted files.
          if (!manifest.open && !outputs.has(relative)) {
            extraArtifactCount++
            continue
          }
          let fd: number | undefined
          try {
            fd = openSync(child, flags)
            const info = fstatSync(fd)
            const charge = info.size + Buffer.byteLength(relative)
            if (!info.isFile() || info.nlink !== 1) {
              if (!manifest.open) throw new Error()
              omit('type')
              continue
            }
            if (charge > remaining) {
              if (!manifest.open) throw new Error()
              omit('size')
              continue
            }
            const bytes = Buffer.alloc(info.size)
            for (let offset = 0; offset < bytes.length;) {
              const length = readSync(fd, bytes, offset, bytes.length - offset, null)
              if (!length) throw new Error()
              offset += length
            }
            const asBytes = binary.has(relative) || (manifest.open && (!isUtf8(bytes) || bytes.includes(0)))
            const value = asBytes ? bytes.toString('base64') : utf8.decode(bytes)
            if (value.includes('\0')) throw new Error()
            remaining -= charge
            artifacts[relative] = value
            if (manifest.open && asBytes) encoded.push(relative)
          } catch (error) {
            if (!manifest.open) throw error
            // One unreadable or oversized file must not erase the other evidence.
            omit('read')
          } finally { if (fd !== undefined) closeSync(fd) }
        }
      } finally { dir.closeSync() }
    } finally { closeSync(directory) }
  }
  visit('/work', '')
  return { artifacts, extraArtifactCount, ...(encoded.length && { encoded }),
    ...(manifest.open && extraArtifactCount && { omissions }) }
}

const probe = process.argv[2] === '--probe'
const [command, ...args] = process.argv.slice(probe ? 3 : 2)
// Never forward the collector's private channels to the actor or its tools.
const task = spawn(command, args, { stdio: ['inherit', 'inherit', 'inherit'] })
const code = await new Promise<number | null>(resolve => {
  task.once('error', () => resolve(null))
  task.once('close', resolve)
})
// Keep the exit status separate from file collection. The host decides
// whether this report is a submission or evidence of an interrupted turn.
if (code !== 0) process.exitCode = code ?? 1
function report(event: Record<string, unknown>) {
  if (probe) {
    const output = new Socket({ fd: 4, readable: false, writable: true })
    output.end(JSON.stringify({ ...event, exitCode: code, signal: task.signalCode }))
  } else {
    // A crashed command may have left a partial JSON line on stdout.
    process.stdout.write('\n' + JSON.stringify(event) + '\n')
  }
}
try {
  report({ type: 'file.artifacts', ...await collectArtifacts() })
} catch {
  report({ type: 'file.invalid' })
  process.exitCode ||= 1
}
