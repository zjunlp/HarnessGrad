import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pythonIsolation } from '../python-isolation.ts'
import { nativeBubblewrap } from '../sandbox-launcher.ts'
import type { RepositoryVerifier } from './repository.ts'
import { repositoryPath } from './repository-tree.ts'
import { requireId } from './store.ts'

export interface PythonRepositoryTest {
  id: string
  entry: string
  stdin: string
  stdout: string
}
export type RepositoryScriptTest = PythonRepositoryTest & { runtime: 'python' | 'node' }

interface TestLimits {
  timeoutMs?: number
  memoryBytes?: number
  outputBytes?: number
  signal?: AbortSignal
}

const launch = promisify(execFile)
const nodeStart = 'data:text/javascript,' + encodeURIComponent("import fs from 'node:fs';fs.writeSync(2, Buffer.of(1))")
const bootstrap = `
import os, resource, runpy, sys
memory = int(sys.argv.pop())
resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
${pythonIsolation}
entry = sys.argv[1]
sys.path.insert(0, os.path.dirname(entry))
sys.path.append('/work')
os.write(2, b'\\x01')
runpy.run_path(entry, run_name='__main__')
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
  const memory = limits.memoryBytes ?? 256 * 1024 ** 2
  const maxBuffer = limits.outputBytes ?? 1024 ** 2
  if (![memory, maxBuffer, ...(limits.timeoutMs === undefined ? [] : [limits.timeoutMs])]
    .every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('仓库测试资源限制无效。')
  return async ({ directory, tests }) => {
    const executed: string[] = []
    const failed: string[] = []
    const launcher = nativeBubblewrap()
    for (const id of tests) {
      limits.signal?.throwIfAborted()
      const test = selected.get(id)
      if (!test) continue
      const node = test.runtime === 'node'
      const entry = '/work/' + test.entry
      // Node reserves a larger virtual address space at startup. Apply an
      // OS address-space limit to the entire process, including native buffers.
      const args = node ? [
        '/bin/prlimit', '--core=0', '--as=' + (limits.memoryBytes ?? 2 * 1024 ** 3),
        '/bin/node', '--permission', '--allow-fs-read=/work', '--no-addons', '--no-warnings',
        '--import=' + nodeStart, entry,
      ] : ['/bin/python3', '-I', '-S', '-B', '-u', '-X', 'utf8', '-c', bootstrap, entry, String(memory)]
      const child = launch(launcher, [
        '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
        '--disable-userns', '--cap-drop', 'ALL', '--clearenv', '--die-with-parent', '--new-session',
        '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind-try', '/usr/lib64', '/usr/lib64',
        '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
        ...(node ? ['--ro-bind', process.execPath, '/bin/node', '--ro-bind', '/usr/bin/prlimit', '/bin/prlimit']
          : ['--ro-bind', '/usr/bin/python3', '/bin/python3']),
        '--ro-bind', directory, '/work', '--chdir', '/work', '--remount-ro', '/', '--', ...args,
      ], {
        cwd: '/', env: {}, encoding: 'buffer', timeout: limits.timeoutMs, killSignal: 'SIGKILL',
        signal: limits.signal, maxBuffer,
      })
      child.child.stdin?.on('error', () => {}).end(test.stdin)
      try {
        const { stdout, stderr } = await child
        if (stderr[0] !== 1) continue
        executed.push(id)
        if (!stdout.equals(Buffer.from(test.stdout))) failed.push(id)
      } catch (error) {
        limits.signal?.throwIfAborted()
        const { stderr, code, signal } = error as { stderr?: Buffer; code?: unknown; signal?: unknown }
        // Setup failures, timeouts and output limits leave this item unmeasured.
        if (signal || typeof code !== 'number' || stderr?.[0] !== 1) continue
        executed.push(id)
        failed.push(id)
      }
    }
    return { executed, failed, exitCode: failed.length ? 1 : 0 }
  }
}
