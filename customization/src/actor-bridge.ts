// Runs inside Bubblewrap. The network namespace has its own loopback interface.
// The host socket accepts only model requests for this one invocation.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'

// Keep workspace-write's socket restrictions. Only the outer process can
// make the task request, selected by index from the read-only operation list.
if (existsSync('/run/task-client.mjs')) {
  const client = await import(new URL('./task-client.mjs', import.meta.url).href)
  client.startTaskRelay()
}

createServer(client => {
  const relay = createConnection('/run/model.sock')
  client.on('error', () => relay.destroy())
  relay.on('error', () => client.destroy())
  client.pipe(relay).pipe(client)
}).listen(7240, '127.0.0.1', () => {
  const child = spawn('/bin/codex', process.argv[2] === '--workbench' ? ['app-server', '--stdio'] : [
    'exec', '--ephemeral', '--json', '--skip-git-repo-check',
    '--sandbox', process.argv[2] === '--scratch' ? 'workspace-write' : 'read-only',
    ...(process.argv[3] === '--repo' ? ['--add-dir', '/repo'] : []),
    '--strict-config', '-',
  ], { stdio: 'inherit' })
  child.once('exit', status => process.exit(status ?? 1))
})
