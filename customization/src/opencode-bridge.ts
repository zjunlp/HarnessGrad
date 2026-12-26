// This process lives in the CLI's private network namespace. Tools run in a
// second namespace, without the relay, the CLI's home or its process tree.
import { spawn, spawnSync } from 'node:child_process'
import { createConnection, createServer } from 'node:net'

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
}).listen(7240, '127.0.0.1', async () => {
  const cli = spawn('/opt/opencode', process.argv.slice(2), { stdio: ['inherit', 'pipe', 'ignore'] })
  const closed = new Promise<number | null>((resolve) => {
    cli.once('error', () => resolve(null))
    cli.once('close', resolve)
  })
  // The service owns retries. Stop only the CLI on its first retry event so
  // the enclosing file runner still collects any already written deliverables.
  let pending = ''
  for await (const chunk of cli.stdout.setEncoding('utf8')) {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()!
    for (const line of lines) {
      if (!line) continue
      try {
        if (JSON.parse(line).type === 'retry') cli.kill('SIGKILL')
      } catch {
        cli.kill('SIGKILL')
      }
      process.stdout.write(line + '\n')
    }
  }
  const code = await closed
  // stdout shares the runner's socket. Flush without closing its write side.
  process.stdout.write('', () => process.exit(pending ? 1 : (code ?? 1)))
})
