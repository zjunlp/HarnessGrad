import { fileURLToPath } from 'node:url'
import { fixedFileDigest } from '../fixed-runtime.ts'
import { sensitiveAttachment } from '../import-files.ts'
import { nativeBubblewrap } from '../sandbox-launcher.ts'
import type { ComponentResult, TaskProvider } from './component.ts'
import { EnvironmentIntegrityError } from './protocol.ts'
import {
  applyChanges, changes, checkedPaths, committedTree, openTree, RepositoryPathError, repositoryLimits,
  repositoryPath, treeDigest, withTree, type RepositoryLimits,
} from './repository-tree.ts'
import { publicRepositoryChecks, repositoryCheckHint } from './repository-actions.ts'
import { scriptRepositoryVerifier, type RepositoryScriptTest } from './repository-verifier.ts'
import { encode, requireId, sha256 } from './store.ts'

type FileCheck = {
  path: string
  contains?: string[]
  excludes?: string[]
  sha256?: string
  executable?: boolean
}
type Limits = RepositoryLimits & { memoryBytes?: number; timeoutMs?: number; outputBytes?: number }

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('请核对仓库组件的路径、测试、检查项和资源限制。')
}

function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k)))
}

function fileCheck(value: unknown): FileCheck {
  fields(value, ['path', 'contains', 'excludes', 'sha256', 'executable'])
  const { path, contains, excludes, sha256, executable } = value as FileCheck
  repositoryPath(path)
  for (const terms of [contains, excludes]) if (terms !== undefined)
    check(Array.isArray(terms) && terms.every(s => typeof s === 'string' && s.length && s.isWellFormed()))
  if (sha256 !== undefined) check(typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256))
  if (executable !== undefined) check(typeof executable === 'boolean')
  return { path, contains: contains?.slice(), excludes: excludes?.slice(), sha256, executable }
}

function scriptTest(value: unknown): RepositoryScriptTest {
  fields(value, ['id', 'entry', 'stdin', 'stdout', 'runtime'])
  const { id, entry, stdin = '', stdout } = value
  check(typeof id === 'string' && typeof entry === 'string')
  const { runtime = /\.[cm]?js$/.test(entry) ? 'node' : 'python' } = value
  requireId(id)
  repositoryPath(entry)
  check(runtime === 'python' || runtime === 'node')
  check(typeof stdin === 'string' && stdin.isWellFormed() && typeof stdout === 'string' && stdout.isWellFormed())
  return { id, entry, stdin, stdout, runtime }
}

function matches(rule: FileCheck, tree: ReturnType<typeof committedTree>) {
  const file = tree.get(rule.path)
  return file !== undefined && (rule.sha256 === undefined || rule.sha256 === file.sha256) &&
    (rule.executable === undefined || rule.executable === (file.mode === '100755')) &&
    !rule.contains?.some(term => !file.bytes.includes(term)) &&
    !rule.excludes?.some(term => file.bytes.includes(term))
}

const credential = /\b(?:Bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[a-z0-9_-]{8,})/i
function sensitivePath(path: string) {
  return /(?:^|\/)(?:\.env|\.netrc|\.npmrc|id_rsa|id_ed25519|credentials?)(?:\.|$)|\.(?:pem|pfx|p12|key)$/i.test(path) ||
    credential.test(path) || sensitiveAttachment('', path)
}

// The commit must already be approved for the actor. Check the original
// bytes on both input and export, since base64 would hide credential markers.
export function sensitiveRepositoryFile(path: string, bytes: Buffer, privatePaths: string[] = []) {
  const text = bytes.toString('utf8').replaceAll('\0', '')
  return sensitivePath(path) || credential.test(text) || privatePaths.some(dir => text.includes(dir)) ||
    sensitiveAttachment(path, text)
}

function verifierDigest(tests: RepositoryScriptTest[], publicChecks = false) {
  const scripts = ['repository-component.ts', 'repository-tree.ts', 'repository-verifier.ts', '../python-isolation.ts']
  if (publicChecks) scripts.push('repository-actions.ts')
  const tools = scripts.map(file => fileURLToPath(new URL(file, import.meta.url)))
  if (publicChecks || tests.length) tools.push(nativeBubblewrap())
  if (publicChecks || tests.some(test => test.runtime === 'node')) tools.push(process.execPath, '/usr/bin/prlimit')
  if (publicChecks || tests.some(test => test.runtime === 'python')) tools.push('/usr/bin/python3')
  return sha256(encode(tools.map(fixedFileDigest)))
}

export const repositoryProvider: TaskProvider = config => {
  fields(config, ['source', 'commit', 'paths', 'tests', 'files', 'requireChanges', 'limits', 'verifyWith', 'publicChecks'])
  const { publicChecks = false } = config
  check(typeof publicChecks === 'boolean' && (!publicChecks || process.platform === 'linux'))
  const { source, commit, paths: allowed, tests: scripts = [], files: rules = [], requireChanges = true, limits = {} } = config
  check(typeof source === 'string' && typeof commit === 'string' && typeof requireChanges === 'boolean')
  check(Array.isArray(allowed) && Array.isArray(scripts) && Array.isArray(rules))
  const paths = checkedPaths(allowed)
  check(!paths.some(sensitivePath))
  const tests = scripts.map(scriptTest)
  const { verifyWith = [] } = config
  check(Array.isArray(verifyWith) && verifyWith.every(id => typeof id === 'string' && /^[a-z][a-z0-9_-]*$/.test(id)) &&
    new Set(verifyWith).size === verifyWith.length && (!verifyWith.length || tests.length))
  const targets = verifyWith.map(id => '/tools/' + id).sort()
  const ids = tests.map(test => test.id)
  check(new Set(ids).size === ids.length)
  const files = rules.map(fileCheck)
  fields(limits, ['maxBytes', 'maxFiles', 'gitTimeoutMs', 'timeoutMs', 'memoryBytes', 'outputBytes'])
  check(Object.values(limits).every(value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0))
  const { timeoutMs, memoryBytes, outputBytes } = limits as Limits
  const testLimits = { timeoutMs, memoryBytes, outputBytes }
  const treeLimits = repositoryLimits(limits)
  let base: ReturnType<typeof committedTree>
  let verifier: string
  try {
    base = committedTree(source, commit, treeLimits)
    verifier = verifierDigest(tests)
  } catch {
    throw new Error('无法准备仓库，请检查本地 Git 提交、文件限制和隔离测试工具。')
  }
  const privatePaths = [source]
  for (const [path, file] of base) {
    if (sensitiveRepositoryFile(path, file.bytes, privatePaths)) throw new Error('仓库快照含疑似凭据或私有路径，请提供可公开的提交。')
  }
  // Pin public execution dependencies independently of all private test choices.
  const publicVerifier = publicChecks ? verifierDigest([], true) : undefined
  const baseDigest = treeDigest(base)
  const identity = {
    commit, baseDigest, paths: [...paths], requireChanges, treeLimits: { ...treeLimits }, testLimits: { ...testLimits },
    ...(targets.length && { targets }), verifier, ...(publicVerifier && { publicVerifier }), checks: sha256(encode({ files, tests })),
  }
  return {
    verifies: requireChanges || files.length || tests.length ? 'artifact' : 'integrity',
    identity,
    async open({ signal, root, mounts }) {
      signal?.throwIfAborted()
      if (mounts.some(m => m.target === '/repo' || m.target.startsWith('/repo/'))) throw new Error('仓库挂载路径冲突。')
      const runtimes = targets.map(target => {
        const matches = mounts.filter(m => m.target === target)
        const mount = matches[0]
        if (matches.length !== 1 || mount.writable || !mount.runtimeDigest)
          throw new Error('仓库验收依赖须来自前置的只读运行时组件。')
        return { source: mount.source, target, sha256: mount.runtimeDigest }
      })
      const copy = openTree(base, treeLimits)
      const hidden = [...privatePaths, root, copy.directory]
      let closed = false
      let finished: Promise<ComponentResult> | undefined
      const actor = publicVerifier ? publicRepositoryChecks(base, copy.directory, treeLimits, { ...testLimits, signal },
        () => !closed && !finished && verifierDigest([], true) === publicVerifier) : undefined
      async function assess(): Promise<ComponentResult> {
        let captured: ReturnType<typeof changes>
        try {
          signal?.throwIfAborted()
          captured = changes(base, copy.directory, paths, treeLimits)
        } catch (error) {
          if (error instanceof RepositoryPathError) return { status: 'fail', reason: '仓库变更超出授权路径。' }
          if (error instanceof EnvironmentIntegrityError) return { status: 'fail', reason: '仓库文件不符合快照要求或超出限制。' }
          return { status: 'uncertain', reason: '未能完整收取仓库变更。' }
        }
        try {
          const restored = applyChanges(base, paths, captured.changes)
          if (treeDigest(restored) !== captured.finalDigest) throw new EnvironmentIntegrityError()
          for (const change of captured.changes) {
            if (change.kind !== 'delete' && sensitiveRepositoryFile(change.path, restored.get(change.path)!.bytes, hidden))
              return { status: 'fail', reason: '仓库变更包含疑似凭据或私有路径，已阻止导出。' }
          }
          const checks = {
            total: tests.length + files.length, executed: files.length, failed: files.filter(f => !matches(f, restored)).length,
          }
          // Report what the isolated verifier actually ran. An entry may be a
          // program under test or a test suite, and either can have changed.
          const programs = { total: tests.length, executed: 0, failed: 0, changedEntryRuns: 0 }
          const details = { commit, baseDigest, ...captured, checks, programs, ...actor?.report(captured.finalDigest) }
          if (tests.length) {
            if (verifierDigest(tests) !== verifier) return { status: 'uncertain', reason: '隔离测试环境已改变。', details }
            const verify = scriptRepositoryVerifier(tests, { ...testLimits, signal, runtimes })
            const report = await withTree(restored, treeLimits, async directory => verify({ directory, tests: ids }))
            const changed = new Set(captured.changes.map(change => change.path))
            const ran = new Set(report.executed)
            programs.executed = report.executed.length
            programs.failed = report.failed.length
            programs.changedEntryRuns = tests.filter(t => ran.has(t.id) && changed.has(t.entry)).length
            checks.executed += report.executed.length
            checks.failed += report.failed.length
          }
          if (requireChanges && !captured.changes.length) return { status: 'fail', reason: '未提交仓库变更。', details }
          if (checks.failed) return { status: 'fail', reason: '仓库未通过指定检查。', details }
          if (checks.executed !== checks.total) return { status: 'uncertain', reason: '隔离测试未全部完成。', details }
          const reason = checks.total ? '仓库已按授权路径复原并通过配置的检查。' : '已核对仓库快照和授权路径，未配置独立检查。'
          return { status: 'pass', reason, details }
        } catch {
          return { status: 'uncertain', reason: '未能复原仓库或运行隔离测试。' }
        }
      }
      return {
        ...(actor && { tools: { verify: repositoryCheckHint }, invoke: actor.invoke }),
        mounts: [{ source: copy.directory, target: '/repo', writable: true }],
        instructions: '仓库快照已挂载在 /repo。允许修改的相对路径为 ' + JSON.stringify(paths) +
          '。仅提交普通文件，直接保存修改，无需 git commit。',
        async finish() {
          if (closed) throw new Error('仓库回合已关闭。')
          return finished ??= assess()
        },
        async close() {
          if (closed) return
          copy.close()
          closed = true
        },
      }
    },
  }
}
