// Runs in the outer answer namespace. Check the nested terminal before the
// first provider request, including its inability to see this bridge.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'

const probe = spawnSync('/run/terminal/bash', [
  '-c', 'test -w /work && test -w /tmp && test ! -e /run/model.sock && test ! -e /opt/deepseek-harness && ' +
    'test -z "$DSH_ACTOR_KEY" && python3 -I -c "import csv,json"',
], { stdio: 'ignore' })
if (probe.status !== 0) process.exit(1)

createServer((client) => {
  if (!existsSync('/scratch/runtime/policy-ready')) process.exit(1)
  const host = createConnection('/run/model.sock')
  client.on('error', () => host.destroy())
  host.on('error', () => client.destroy())
  client.pipe(host).pipe(client)
}).listen(7240, '127.0.0.1', () => {
  const [node, ...args] = process.argv.slice(2)
  const child = spawn(node, args, { stdio: 'inherit' })
  child.once('close', (code) => process.exit(code ?? 1))
})
