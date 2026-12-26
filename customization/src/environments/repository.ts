import { EnvironmentIntegrityError, type Manifest, type WorkspaceReceipt } from './protocol.ts'
import { readEvidence, runEnvironment, type Attempt } from './runner.ts'
import { encode, requireId, sha256 } from './store.ts'
import {
  applyChanges, changes, checkedPaths, committedTree, repositoryLimits, treeDigest, withTree,
  type RepositoryChange, type RepositoryLimits,
} from './repository-tree.ts'

export const repositoryManifest = {
  id: 'repository',
  version: '1',
  capabilities: ['git-snapshot', 'writable-copy', 'clean-rebuild'],
  evidence: {
    source: 'repository-adapter',
    fields: ['commit', 'baseDigest', 'finalDigest', 'paths', 'changes'],
    granularity: 'one record per changed file, including Git mode and raw byte identity',
    coverage: 'all regular files, from the pinned commit through actor exit',
  },
  termination: 'actor stopped and no further writes to its private copy are possible',
  recovery: 'collect',
} as const satisfies Manifest

export interface RepositoryResult<T> {
  answer: T
  commit: string
  paths: string[]
  limits: ReturnType<typeof repositoryLimits>
  baseDigest: string
  finalDigest: string
  changes: RepositoryChange[]
}

// Only the trusted adapter receives a host path. It must isolate the actor,
// expose this copy alone and await termination of every writer before return.
export function runRepository<T>(
  request: Attempt & { source: string; commit: string; paths: string[]; limits?: RepositoryLimits },
  actor: (workspace: { directory: string }) => T | Promise<T>,
) {
  const { source, commit } = request
  const paths = checkedPaths(request.paths)
  const limits = repositoryLimits(request.limits)
  const base = committedTree(source, commit, limits)
  const initial = { commit, paths, limits, baseDigest: treeDigest(base) }
  return runEnvironment({ ...request, initial, manifest: repositoryManifest }, () =>
    withTree(base, limits, async directory => {
      const answer = await actor({ directory })
      return { answer, ...initial, ...changes(base, directory, paths, limits) } satisfies RepositoryResult<T>
    }))
}

export type RepositoryReport = { exitCode: number; executed: string[]; failed: string[] }
export type RepositoryVerifier = (context: {
  directory: string; tests: readonly string[]
}) => RepositoryReport | Promise<RepositoryReport>

// The verifier and its selected test IDs come from the evaluator. The original
// actor's answer, test command and working copy are never consulted here.
export async function assessRepository(
  request: { root: string; projectId: string; receipt: WorkspaceReceipt; source: string; tests: string[] },
  verify: RepositoryVerifier,
) {
  const tests = [...request.tests]
  if (!tests.length || new Set(tests).size !== tests.length) throw new Error('必须指定互不重复的测试项。')
  tests.forEach(requireId)
  const evidence = readEvidence<RepositoryResult<unknown>>(request.root, request.projectId, request.receipt)
  if (!evidence.complete || evidence.reason !== 'completed' || evidence.manifest.id !== repositoryManifest.id ||
      evidence.manifest.version !== repositoryManifest.version) throw new EnvironmentIntegrityError()
  const { commit, paths, limits, baseDigest, finalDigest, changes } = evidence.result
  if (sha256(encode({ commit, paths, limits, baseDigest })) !== evidence.initialDigest) throw new EnvironmentIntegrityError()
  const base = committedTree(request.source, commit, limits)
  if (treeDigest(base) !== baseDigest) throw new EnvironmentIntegrityError()
  const restored = applyChanges(base, checkedPaths(paths), changes)
  if (treeDigest(restored) !== finalDigest) throw new EnvironmentIntegrityError()
  const report = await withTree(restored, limits, async directory => verify({ directory, tests: Object.freeze(tests) }))
  const executed = new Set(report.executed)
  const missing = tests.filter(id => !executed.has(id))
  const details = { report, missing, evidenceDigest: request.receipt.evidenceDigest }
  if (missing.length || report.failed.some(id => !executed.has(id)))
    return { ...details, status: 'uncertain', reason: '指定测试未完整执行或报告相互矛盾。' } as const
  if (report.failed.length)
    return { ...details, status: 'fail', reason: '独立测试报告了失败项。' } as const
  if (report.exitCode !== 0)
    return { ...details, status: 'uncertain', reason: '测试进程异常终止。' } as const
  return { ...details, status: 'pass', reason: '已在干净副本上通过全部指定测试。' } as const
}
