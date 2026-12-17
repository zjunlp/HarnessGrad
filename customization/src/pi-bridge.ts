// Runs inside the answer sandbox. Only the Pi process can reach this loopback
// bridge. The host replaces all HTTP headers and chooses the upstream endpoint.
import { spawn, spawnSync } from 'node:child_process'
import { createConnection, createServer } from 'node:net'

// Test the exact nested sandbox, file mount and interpreter before opening
// the model connection. A host failure must not become a failed answer.
const probe = spawnSync(
  '/run/terminal/bash',
  ['-c', 'test -w /work && test -w "$HOME" && test -w /tmp && python3 -I -c "import csv,json"'],
  { stdio: 'ignore' },
)
if (probe.status !== 0) process.exit(1)

createServer((client) => {
  const host = createConnection('/run/model.sock')
  client.on('error', () => host.destroy())
  host.on('error', () => client.destroy())
  client.pipe(host).pipe(client)
}).listen(7240, '127.0.0.1', () => {
  const child = spawn('/opt/pi/pi', process.argv.slice(2), { stdio: 'inherit' })
  child.once('close', (code) => process.exit(code ?? 1))
})
