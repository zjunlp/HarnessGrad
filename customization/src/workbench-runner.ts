// Runs in the answer namespace. Only this wrapper inherits the snapshot
// channel. The CLI gets a writable copy in tmpfs, never the host directory.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, cpSync, existsSync, statfsSync } from 'node:fs'
import { Socket } from 'node:net'
import { openProjectFile, outputs } from './workbench-files.ts'

const root = '/work'
// Only the read-only delivery mounts exist before we copy user files.
const hasInstructions = existsSync('/work/AGENTS.md')
cpSync('/run/inputs', root, { recursive: true })
chmodSync(root, 0o700)
const [command, ...args] = process.argv.slice(2)
const cli = spawn(command, args, { stdio: ['inherit', 'inherit', 'inherit'] })
const [code] = await once(cli, 'close')
if (code !== 0) process.exit(code ?? 1)

const channel = new Socket({ fd: 3, readable: false, writable: true })
const fs = statfsSync(root)
// Sparse files must fit in the workspace even after materialization.
try {
  for (const { path } of outputs(root, hasInstructions, { bytes: fs.blocks * fs.bsize })) {
    const name = Buffer.from(path)
    const file = openProjectFile(root, path)
    try {
      const header = Buffer.alloc(12)
      header.writeUInt32BE(name.length)
      header.writeBigUInt64BE(BigInt(file.size), 4)
      channel.write(header)
      if (!channel.write(name)) await once(channel, 'drain')
      for (const chunk of file.chunks()) if (!channel.write(chunk)) await once(channel, 'drain')
    } finally {
      file.close()
    }
  }
  // Only a full snapshot has a terminator. Never publish a partial listing.
  channel.write(Buffer.alloc(12))
} catch {
  // An incomplete stream causes the host to discard the staging directory.
}
channel.end()
