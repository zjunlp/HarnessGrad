// Runs inside Bubblewrap. The network namespace has its own loopback interface.
// The host socket accepts only model requests for this one invocation.
import { spawn } from 'node:child_process'
import { createConnection, createServer } from 'node:net'

createServer(client => {
  const relay = createConnection('/run/model.sock')
  client.on('error', () => relay.destroy())
  relay.on('error', () => client.destroy())
  client.pipe(relay).pipe(client)
}).listen(7240, '127.0.0.1', () => {
  const child = spawn('/bin/codex', [
    'exec', '--ephemeral', '--json', '--skip-git-repo-check',
    '--sandbox', process.argv[2] === '--scratch' ? 'workspace-write' : 'read-only',
    '--strict-config', '-',
  ], { stdio: 'inherit' })
  child.once('exit', status => process.exit(status ?? 1))
})
