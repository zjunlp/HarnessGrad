import type { ChildProcess } from 'node:child_process'
import { Socket } from 'node:net'
import type { ActorFiles } from './file-task.ts'
import { pythonIsolation } from './python-isolation.ts'
import type { ScriptObservation } from './script-probe-contract.ts'

export type ScriptProbe = {
  command: NonNullable<ScriptObservation['command']>
  mounts: string[]
  timeoutMs?: number
  files?: ActorFiles
  collect: (child: ChildProcess, limit: number) => void
}

// Keep arguments out of host command lines. The child gets its own stdin,
// including EOF, without first consuming a JSON envelope from that stream.
const nodeStart = 'data:text/javascript,' + encodeURIComponent(`
import fs from 'node:fs'
const { argv } = JSON.parse(fs.readFileSync('/run/probe.json', 'utf8'))
for (const arg of argv) process.argv.push(arg)
for (const fd of [1, 2]) fs.writeSync(fd, Buffer.of(1))
`)

// The project launcher selects its own bin/python3. Apply the probe's
// process policy before loading that exact selector and the plugin. Nothing
// in the wheel set is visible during bootstrap, including startup hooks.
const pythonStart = `
import json, os, resource, runpy, shutil, sys
memory = int(sys.argv.pop())
resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
${pythonIsolation}
with open("/run/probe.json", encoding="utf-8") as stream:
    job = json.load(stream)
selector = shutil.which("python3")
if selector != os.path.abspath(os.path.join(os.path.dirname(job["launcher"]), "bin", "python3")):
    raise RuntimeError("wrong project launcher")
sys.argv = [selector, job["entry"], *job["argv"]]
os.write(1, b"\\x01")
os.write(2, b"\\x01")
runpy.run_path(selector, run_name="__main__")
`

export function probeCommand({ command, files }: ScriptProbe, memory: number) {
  const start = command.program === 'node' ? [
    '/usr/bin/prlimit', '--core=0', '--as=' + memory,
    '/usr/bin/node', '--permission', '--no-addons',
    '--allow-fs-read=/run/probe.json', '--allow-fs-read=/work', '--allow-fs-write=/work',
    '--allow-fs-read=/tmp', '--allow-fs-write=/tmp',
    '--import=' + nodeStart, command.entry,
  ] : ['/usr/bin/python3', '-IBS', '-u', '-X', 'utf8', '-c', pythonStart, String(memory)]
  return [...(files ? ['--probe'] : []), ...(command.launcher ? [command.launcher] : []), ...start]
}

// fd 4 belongs to the trusted collector alone. Unlike stdout, a partial
// frame can never expose Base64 data or be supplied by the script.
export function probeReport() {
  const chunks: Buffer[] = []
  let overLimit = false
  let complete = false
  return {
    collect(child: ChildProcess, limit: number) {
      const stream = child.stdio[4]
      if (!(stream instanceof Socket)) return
      stream.on('error', () => { complete = false })
      stream.on('data', (chunk: Buffer) => {
        limit -= chunk.length
        if (limit < 0) overLimit = true
        else chunks.push(chunk)
      })
      stream.once('end', () => { complete = true })
    },
    read() {
      if (overLimit) return { truncated: true as const }
      if (!complete) return
      try {
        const message = JSON.parse(Buffer.concat(chunks).toString())
        if (message && typeof message === 'object') return { event: message as Record<string, unknown> }
      } catch { /* an interrupted collector may leave only a prefix */ }
    },
  }
}
