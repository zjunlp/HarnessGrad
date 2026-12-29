import { createServer } from 'node:net'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, statSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { temporaryDirectory } from './temporary.ts'
import { privateDirectory } from './cli-client.ts'
import { Settings } from './settings.ts'
import { configuration } from './config.ts'
import { Records } from './records.ts'
import { Workflow } from './workflow.ts'
import { requestDecision, runSession, setDecisionGuard } from './planner.ts'
import { canCallModelDestination, effectiveOutboundPolicy } from './controls.ts'
import { createTask, reviewTask } from './task-review.ts'
import { designTool } from './designer.ts'
import { designChecks, grade } from './checks.ts'
import { answerAdapters } from './answer-adapters.ts'
import { api } from './api.ts'
import { customizationHome, defaultPort, lockAddress, runDatabase } from './state-paths.ts'
import { formats } from './store-schema.ts'

process.umask(0o077)
const root = fileURLToPath(new URL('../../', import.meta.url))
const home = customizationHome()
process.env.HG_CUSTOMIZATION_DIR = home
const headless = process.argv[2] === '--headless'
const port = headless ? defaultPort : Number(process.argv[2] || defaultPort)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请指定有效的 Console 端口')
const runs = process.env.HG_CONSOLE_RUNS || join(home, 'runs')
mkdirSync(home, { recursive: true })
await privateDirectory(home)
if (!headless && !process.env.HG_CONSOLE_RUNS) mkdirSync(runs, { recursive: true })
// Linux abstract sockets disappear on process exit. Take ownership before
// recovering interrupted jobs, even when another port was requested.
const { dev, ino } = statSync(home, { bigint: true })
const lock = createServer((client) => client.destroy())
lock.listen(lockAddress(dev, ino))
try {
  await once(lock, 'listening')
} catch {
  console.error('定制服务已在运行。请使用已有服务或另选 HG_CUSTOMIZATION_DIR。')
  process.exit(1)
}
const runtimeDir = await temporaryDirectory('hg-customization-', 'service.sock')
const socket = join(runtimeDir, 'service.sock')
process.on('exit', () => rmSync(runtimeDir, { recursive: true, force: true }))
const settings = new Settings(home)
settings.install()
const runtime = configuration()
const records = new Records(join(home, runDatabase))
setDecisionGuard((baseUrl) => {
  const perm = canCallModelDestination(baseUrl, effectiveOutboundPolicy(undefined, records))
  if (!perm.allowed) throw new Error(perm.reason)
})
const flow = new Workflow(
  runtime,
  records,
  {
    designTool,
    session: runSession,
    createTask,
    reviewTask,
    acceptanceSession: runSession,
    designChecks,
    grade,
    actors: answerAdapters,
  },
  { deferDispatch: true },
)
const app = api(flow, settings)
await app.listen({ path: socket })

// The directory lock guarantees that any previous endpoint is stale.
const descriptor = join(home, 'service.json')
rmSync(descriptor, { force: true })

const publicEnv: NodeJS.ProcessEnv = {}
for (const key of [
  'PATH',
  'LANG',
  'HOME',
  'XDG_DATA_HOME',
  'HG_HARNESS_INSTALL_ROOT',
  'HG_HARNESS_BINDINGS_ROOT',
  'HG_HARNESS_RUNTIME_ROOT',
  'HG_CONSOLE_HARNESS_INSTALL_ROOT',
]) {
  publicEnv[key] = process.env[key]
}
const consoleDistDir = process.env.HG_CONSOLE_DIST_DIR?.trim() || join(root, 'console/static/dist-v2')
const server = headless
  ? undefined
  : spawn(process.env.HG_CUSTOMIZATION_PYTHON || 'python3', ['console/server.py', '--port', String(port)], {
      cwd: root,
      stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
      env: {
        ...publicEnv,
        HG_CONSOLE_RUNS: runs,
        HG_CONSOLE_STATE_ROOT: join(home, 'console'),
        HG_CONSOLE_DIST_DIR: consoleDistDir,
        HG_CUSTOMIZATION_PARENT_PID: String(process.pid),
        HG_CUSTOMIZATION_SOCKET: socket,
        HG_CUSTOMIZATION_BODY_BYTES: String(app.initialConfig.bodyLimit),
      },
    })
let shutdown: Promise<void> | undefined
let published = false
// Use the local HTTP server's own idle connection grace for shutdown.
// This never limits a running task or the time allowed to start Python.
const shutdownGraceMs = app.server.keepAliveTimeout
function stop(code: number) {
  shutdown ??= (async () => {
    if (published) rmSync(descriptor, { force: true })
    if (server?.pid && server.exitCode === null && !server.signalCode && server.kill('SIGTERM')) {
      const reap = setTimeout(() => server.kill('SIGKILL'), shutdownGraceMs).unref()
      server.once('exit', () => clearTimeout(reap))
    }
    await flow.close()
    await app.close()
    records.close()
    lock.close()
    process.exitCode = code
  })()
}

function ready() {
  if (shutdown) return
  const temp = descriptor + '.' + randomUUID()
  try {
    writeFileSync(
      temp,
      JSON.stringify({ socket, pid: process.pid, formatVersion: formats.runs, viewSource: records.viewSource }),
      { mode: 0o600, flag: 'wx' },
    )
    renameSync(temp, descriptor)
    published = true
    flow.activate()
  } catch {
    console.error('无法发布本机服务或恢复定制队列，请检查状态目录和数据库。')
    stop(1)
    return
  } finally {
    rmSync(temp, { force: true })
  }
  if (headless) console.log('定制服务已就绪，可通过本机 CLI 访问')
  else console.log(`定制 Harness http://127.0.0.1:${port}/domain.html`)
  if (runtime.status.problem) console.warn(runtime.status.problem)
}

process.once('SIGINT', () => stop(0))
process.once('SIGTERM', () => stop(0))
if (server) {
  function failed() {
    if (!shutdown) console.error('Console 未就绪，请检查端口和 HG_CUSTOMIZATION_PYTHON。')
    stop(1)
  }
  server.once('error', failed)
  server.once('close', (code) => (published ? stop(code ?? 1) : failed()))
  // Only this child can confirm that it bound the port. Probing localhost
  // could mistake another service already using that port for our Console.
  const channel = server.stdio[3]!
  channel.once('error', failed)
  channel.once('end', () => {
    if (!published && !shutdown) failed()
  })
  channel.once('data', (data: Buffer) => (data.toString() === '1' ? ready() : failed()))
} else ready()
