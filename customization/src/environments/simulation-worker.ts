import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { nativeBubblewrap } from '../sandbox-launcher.ts'
import { EnvironmentIntegrityError } from './protocol.ts'
import { encode, sha256 } from './store.ts'

// Both operator adapters and the built-in worker use a separate mount and
// network namespace. Never mount the actor's workspace or inherit its env.
export function simulationSandbox(worker: string, python?: string, mounts: [string, string][] = [], launcher = nativeBubblewrap()) {
  const args = [
    '--die-with-parent', '--unshare-all', '--clearenv', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--symlink', 'usr/bin', '/bin',
  ]
  let interpreter = '/usr/bin/python3'
  if (python !== undefined) {
    if (!isAbsolute(python) || basename(dirname(python)) !== 'bin')
      throw new Error('请提供仿真虚拟环境解释器的绝对路径。')
    const base = dirname(dirname(realpathSync(python)))
    const venv = dirname(dirname(python))
    if (base === '/' || venv === '/' || !readFileSync(join(venv, 'pyvenv.cfg'), 'utf8').includes('home ='))
      throw new Error('请使用独立的仿真 Python 虚拟环境。')
    if (base !== '/usr') args.push('--ro-bind', base, base)
    args.push('--ro-bind', venv, '/venv')
    interpreter = '/venv/bin/' + basename(python)
  }
  if (![launcher, worker, ...mounts.flat()].every(isAbsolute)) throw new Error('仿真资源请使用绝对路径。')
  return {
    launcher,
    identity: { python: sha256(readFileSync(python ?? interpreter)), worker: sha256(readFileSync(worker)) },
    args: [
      ...args, ...mounts.flatMap(([source, target]) => ['--ro-bind', source, target]),
      '--ro-bind', worker, '/worker.py', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
      '--setenv', 'HOME', '/tmp', '--setenv', 'XDG_CACHE_HOME', '/tmp/cache',
      '--setenv', 'PATH', '/usr/bin', '--setenv', 'LANG', 'C.UTF-8', '--chdir', '/tmp',
      '--', interpreter, '-I', '-B', '-u', '/worker.py',
    ],
  }
}

// One in-flight request and one bounded JSON line per reply. A timeout or
// malformed stream makes the episode unusable. Never retry an action batch.
export function simulationWorker({ launcher, args }: { launcher: string; args: string[] }, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const child = spawn(launcher, args, { signal, env: {}, stdio: ['pipe', 'pipe', 'ignore'], killSignal: 'SIGKILL' })
  let pending: ((line?: string) => void) | undefined
  let failed = false
  let size = 0
  const chunks: Buffer[] = []
  const closed = new Promise<number | null>(resolve => child.once('close', code => {
    pending?.()
    resolve(code)
  }))
  function stop() {
    failed = true
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  child.once('error', stop)
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  child.stdout.on('data', (chunk: Buffer) => {
    const newline = chunk.indexOf(10)
    size += chunk.length
    if (!pending || size > 32 * 1024 * 1024 || (newline >= 0 && newline !== chunk.length - 1)) return stop()
    chunks.push(chunk)
    if (newline < 0) return
    pending(Buffer.concat(chunks).toString('utf8'))
    chunks.length = size = 0
    pending = undefined
  })
  return {
    async exchange(message: unknown): Promise<unknown> {
      signal?.throwIfAborted()
      if (failed || pending || !child.stdin.writable) throw new EnvironmentIntegrityError()
      const timer = setTimeout(stop, 240_000)
      try {
        const line = await new Promise<string | undefined>(resolve => {
          pending = resolve
          child.stdin.write(encode(message) + '\n')
        })
        signal?.throwIfAborted()
        if (failed || !line) throw new Error('未收到完整仿真记录，请核对运行环境、场景和动作。')
        try {
          return JSON.parse(line)
        } catch {
          throw new EnvironmentIntegrityError()
        }
      } finally {
        clearTimeout(timer)
      }
    },
    async finish() {
      const timer = setTimeout(stop, 15_000)
      try {
        child.stdin.end()
        if (await closed !== 0 || failed) throw new EnvironmentIntegrityError()
        signal?.throwIfAborted()
      } finally {
        clearTimeout(timer)
      }
    },
    async close() {
      stop()
      await closed
    },
  }
}
