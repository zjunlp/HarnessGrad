import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pythonIsolation } from '../python-isolation.ts'
import { nativeBubblewrap } from '../sandbox-launcher.ts'
import type { RepositoryVerifier } from './repository.ts'
import { repositoryPath } from './repository-tree.ts'
import { runtimeTree } from './runtime-files.ts'
import { requireId } from './store.ts'

export interface PythonRepositoryTest {
  id: string
  entry: string
  stdin: string
  stdout: string
}
export type RepositoryScriptTest = PythonRepositoryTest & { runtime: 'python' | 'node' }

export interface TestLimits {
  timeoutMs?: number
  memoryBytes?: number
  outputBytes?: number
  signal?: AbortSignal
  runtimes?: { source: string; target: string; sha256: string }[]
}

const launch = promisify(execFile)
const nodeStart = 'data:text/javascript,' + encodeURIComponent("import fs from 'node:fs';fs.writeSync(2, Buffer.of(1))")
const bootstrap = (unittest: boolean) => `
import os, resource, runpy, sys
memory = int(sys.argv.pop())
resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
${pythonIsolation}
entry = sys.argv[1]
# Strip the bootstrap's own operands before runpy enters user code.
# unittest.main() interprets a stray entry path as a test selector.
sys.argv[:] = [entry]
${unittest ? 'import unittest' : ''}
sys.path.insert(0, os.path.dirname(entry))
sys.path.append('/work')
os.write(2, b'\\x01')
${unittest ? "unittest.main(module=None, argv=['unittest', entry])" : "runpy.run_path(entry, run_name='__main__')"}
`

// Run each chosen program in a fresh read-only namespace. Test IDs, expected
// answers and the authority to mark tests as executed stay in this process.
// stdout is untrusted data. No project runner, import hook or package installer
// is invoked on the host.
export function pythonRepositoryVerifier(cases: PythonRepositoryTest[], limits: TestLimits = {}): RepositoryVerifier {
  return scriptRepositoryVerifier(cases.map(test => ({ ...test, runtime: 'python' })), limits)
}

export function scriptRepositoryVerifier(cases: RepositoryScriptTest[], limits: TestLimits = {}): RepositoryVerifier {
  const selected = new Map<string, RepositoryScriptTest>()
  for (const test of cases) {
    requireId(test.id)
    if (selected.has(test.id)) throw new Error('仓库测试编号重复。')
    selected.set(test.id, { ...test, entry: repositoryPath(test.entry) })
  }
  // Only staged runtime trees explicitly authorized by the registered
  // repository are visible. Never propagate all actor mounts into a test.
  const runtimes = structuredClone(limits.runtimes ?? [])
  function validateRuntimes() {
    for (const { source, target, sha256 } of runtimes) {
      if (!/^\/tools\/[a-z][a-z0-9_-]*$/.test(target) || runtimeTree(source).sha256 !== sha256)
        throw new Error('仓库验收依赖与只读运行时快照不一致。')
    }
  }
  const execute = executor(limits, runtimes)
  return async ({ directory, tests }) => {
    const executed: string[] = []
    const failed: string[] = []
    validateRuntimes()
    for (const id of tests) {
      limits.signal?.throwIfAborted()
      const test = selected.get(id)
      if (!test) continue
      const result = await execute(directory, test)
      if (result.state !== 'zero' && result.state !== 'nonzero') continue
      executed.push(id)
      if (result.state !== 'zero' || !result.stdout?.equals(Buffer.from(test.stdout))) failed.push(id)
    }
    validateRuntimes()
    return { executed, failed, exitCode: failed.length ? 1 : 0 }
  }
}

type Program = Pick<RepositoryScriptTest, 'entry' | 'stdin'> & { runtime: 'python' | 'node' | 'unittest' }
type Result = { state: 'zero' | 'nonzero' | 'unfinished' | 'unconfirmed'; stdout?: Buffer }

// Separate the actor's choice to launch a public entry from the operator's
// private equality checks. The actor never receives captured streams.
export async function runPublicEntry(directory: string, entry: string, runtime: Program['runtime'], limits: TestLimits) {
  return (await executor(limits)(directory, { entry: repositoryPath(entry), runtime, stdin: '' })).state
}

function executor(limits: TestLimits, runtimes: TestLimits['runtimes'] = []) {
  const memory = limits.memoryBytes ?? 256 * 1024 ** 2
  const maxBuffer = limits.outputBytes ?? 1024 ** 2
  if (![memory, maxBuffer, ...(limits.timeoutMs === undefined ? [] : [limits.timeoutMs])]
    .every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('仓库测试资源限制无效。')
  return async (directory: string, test: Program): Promise<Result> => {
    limits.signal?.throwIfAborted()
    const launcher = nativeBubblewrap()
    const node = test.runtime === 'node'
    const entry = '/work/' + test.entry
    // Node reserves a larger virtual address space at startup. Apply an
    // OS address-space limit to the entire process, including native buffers.
    const args = node ? [
      '/bin/prlimit', '--core=0', '--as=' + (limits.memoryBytes ?? 2 * 1024 ** 3),
      '/bin/node', '--permission', '--allow-fs-read=/work', '--no-addons', '--no-warnings',
      ...runtimes.map(r => '--allow-fs-read=' + r.target), '--import=' + nodeStart, entry,
    ] : ['/bin/python3', '-I', '-S', '-B', '-u', '-X', 'utf8', '-c', bootstrap(test.runtime === 'unittest'), entry, String(memory)]
    const child = launch(launcher, [
      '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
      '--disable-userns', '--cap-drop', 'ALL', '--clearenv', '--die-with-parent', '--new-session',
      '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind-try', '/usr/lib64', '/usr/lib64',
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      ...(node ? ['--ro-bind', process.execPath, '/bin/node', '--ro-bind', '/usr/bin/prlimit', '/bin/prlimit']
        : ['--ro-bind', '/usr/bin/python3', '/bin/python3']),
      ...runtimes.flatMap(r => ['--ro-bind', r.source, r.target]),
      '--ro-bind', directory, '/work', '--chdir', '/work', '--remount-ro', '/', '--', ...args,
    ], {
      cwd: '/', env: {}, encoding: 'buffer', timeout: limits.timeoutMs, killSignal: 'SIGKILL',
      signal: limits.signal, maxBuffer,
    })
    child.child.stdin?.on('error', () => {}).end(test.stdin)
    try {
      const { stdout, stderr } = await child
      return stderr[0] === 1 ? { state: 'zero', stdout } : { state: 'unconfirmed' }
    } catch (error) {
      limits.signal?.throwIfAborted()
      const { stderr, code, signal } = error as { stderr?: Buffer; code?: unknown; signal?: unknown }
      if (stderr?.[0] !== 1) return { state: 'unconfirmed' }
      // Setup failures, timeouts and output limits do not give an exit verdict.
      return { state: signal || typeof code !== 'number' ? 'unfinished' : 'nonzero' }
    }
  }
}
