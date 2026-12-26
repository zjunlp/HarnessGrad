import { ComponentInputError } from './component.ts'
import { snapshotForCheck, treeDigest, withTree, type repositoryLimits } from './repository-tree.ts'
import { runPublicEntry, type TestLimits } from './repository-verifier.ts'

export const repositoryCheckHint =
  '选择原提交已有的公开入口，在当前仓库的隔离只读副本执行。传 {"entry":"相对路径"} 运行 Python 或 Node 脚本。' +
  'Python 可加 "runner":"unittest" 用标准库加载测试。不挂载额外工具或数据依赖。只返回启动和退出状态，零退出不保证有测试。'

type Run = {
  runner: 'python' | 'node' | 'unittest'
  state: Awaited<ReturnType<typeof runPublicEntry>>
  originalEntry: boolean
}

// No grading rules, hidden test inputs, command strings, native environment
// or host file names are parameters of this actor-facing capability.
export function publicRepositoryChecks(
  base: ReturnType<typeof snapshotForCheck>, directory: string,
  treeLimits: ReturnType<typeof repositoryLimits>, limits: TestLimits,
  available: () => boolean,
) {
  const observations: (Run & { snapshot: string })[] = []
  return {
    async invoke(tool: string, input: unknown) {
      limits.signal?.throwIfAborted()
      const invalid = () => new ComponentInputError('请选择原提交中的 Python 或 Node 文件。参数仅支持 entry 和可选的 unittest 运行方式。')
      if (tool !== 'verify' || !input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).some(key => !['entry', 'runner'].includes(key))) throw invalid()
      const { entry, runner } = input as Record<string, unknown>
      if (typeof entry !== 'string' || !base.has(entry)) throw invalid()
      const python = entry.endsWith('.py')
      if ((!python && !/\.[cm]?js$/.test(entry)) || (runner !== undefined && (!python || runner !== 'unittest')))
        throw invalid()
      const kind = runner === 'unittest' ? runner : python ? 'python' : 'node'
      try {
        if (!available()) throw new Error()
        const files = snapshotForCheck(directory, treeLimits)
        const current = files.get(entry)
        if (!current) throw new Error()
        const original = base.get(entry)!
        const originalEntry = current.sha256 === original.sha256 && current.mode === original.mode
        const state = await withTree(files, treeLimits, copy => runPublicEntry(copy, entry, kind, limits))
        const result: Run = { runner: kind, state, originalEntry }
        observations.push({ ...result, snapshot: treeDigest(files) })
        return result
      } catch {
        limits.signal?.throwIfAborted()
        throw new ComponentInputError('未取得可执行的仓库副本或执行环境不可用。请检查入口、普通文件和环境限制。')
      }
    },
    // The comparison is made only after submission. Persist no intermediate
    // tree, paths, command, arguments, stdout, stderr or content fingerprints.
    report(finalDigest: string) {
      return observations.length ? {
        actorChecks: observations.map(({ snapshot, ...facts }) => ({ ...facts, sameSubmission: snapshot === finalDigest })),
      } : {}
    },
  }
}
