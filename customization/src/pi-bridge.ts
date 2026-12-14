// Runs inside the answer sandbox. Only the Pi process can reach this loopback
// bridge. The host replaces all HTTP headers and chooses the upstream endpoint.
import { spawn } from 'node:child_process'
import { createConnection, createServer } from 'node:net'

createServer((client) => {
  const host = createConnection('/run/model.sock')
  client.on('error', () => host.destroy())
  host.on('error', () => client.destroy())
  client.pipe(host).pipe(client)
}).listen(7240, '127.0.0.1', () => {
  const child = spawn('/opt/pi/pi', process.argv.slice(2), { stdio: 'inherit' })
  child.once('close', (code) => process.exit(code ?? 1))
})
