import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename } from 'node:path'
import type { Harness, Skill } from '../contract.ts'
import { componentKinds, type ComponentRequirement, type ComponentRuntime } from './component-contract.ts'
import { projectInstructions } from './project-instructions.ts'
import { skillBody, validateBundle, validateSkillPath } from './bundle-files.ts'

const componentName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const digest = /^[a-f0-9]{64}$/
const name = (value: unknown): value is string => typeof value === 'string' && componentName.test(value)
const sha = (value: unknown) => typeof value === 'string' && digest.test(value)
const fields = (value: unknown, keys: string[]) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key))

// Only deployed bytes and the execution contract determine this identity.
// Catalog republication and ZIP export may change attribution and summaries.
export function componentDigest(skill: Skill): string {
  const { runtime } = skill
  const payload = {
    name: skill.name,
    markdown: skill.markdown,
    files: Object.keys(skill.files ?? {})
      .sort()
      .map((path) => [path, skill.files![path]]),
    kind: skill.kind ?? 'skill',
    entry: skill.entry,
    requires: (skill.requires ?? [])
      .map(({ name, sha256, optional }) => [name, sha256, optional ?? false])
      .sort(([a], [b]) => (a === b ? 0 : String(a) < String(b) ? -1 : 1)),
    harness: runtime?.harness ?? (skill.kind === 'mcp' ? 'codex' : undefined),
    python: runtime?.python,
    packages: [...(runtime?.packages ?? [])].sort(),
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

function checkRuntime(label: string, runtime: ComponentRuntime, harness?: Harness) {
  if (!fields(runtime, ['harness', 'python', 'packages'])) throw new Error(label + ' 的运行环境声明无效。')
  if (runtime.harness !== undefined && !['pi', 'codex'].includes(runtime.harness))
    throw new Error(label + ' 声明了不支持的答题底座。')
  if (harness && runtime.harness && runtime.harness !== harness)
    throw new Error(label + ' 需要 ' + runtime.harness + '，当前底座是 ' + harness + '。')
  if (runtime.packages !== undefined) {
    if (
      !Array.isArray(runtime.packages) ||
      !runtime.packages.every((item) => typeof item === 'string' && item.trim())
    )
      throw new Error(label + ' 的第三方依赖清单无效。')
    if (runtime.packages.length)
      throw new Error(label + ' 需要第三方包，当前隔离环境仅支持 Python 标准库，不会自动安装外部依赖。')
  }
  if (runtime.python !== undefined && (typeof runtime.python !== 'string' || !pythonSpec.test(runtime.python)))
    throw new Error(label + ' 的 Python 版本需写成 3、3.10 或 >=3.10 等格式。')
}

const pythonSpec = /^(>=)?(\d+)(?:\.(\d+))?$/

// Only opening a component should depend on the installed interpreter.
function checkPython(label: string, python: string) {
  const version = pythonSpec.exec(python)!
  // The actors and the isolated compiler bind the same interpreter. Inspect
  // its symlink rather than starting a host interpreter to probe it.
  let available
  try {
    available = /^python3\.(\d+)$/.exec(basename(realpathSync('/usr/bin/python3')))
  } catch {}
  if (!available) throw new Error(label + ' 需要 Python，当前隔离环境无法确认 Python 3 版本。')
  const minor = Number(available[1])
  if (
    version[2] !== '3' ||
    (version[3] && (version[1] ? minor < Number(version[3]) : minor !== Number(version[3])))
  )
    throw new Error(label + ' 需要 Python ' + python + '，当前隔离环境是 Python 3.' + minor + '。')
}

// A catalog listing can describe an entry without transferring its files.
export function validateDeclaration(
  skill: Pick<Skill, 'name' | 'entry' | 'kind' | 'requires' | 'runtime'>,
  harness?: Harness,
) {
  const { kind = 'skill', entry, runtime, requires = [] } = skill
  if (!name(skill.name)) throw new Error('组件名称不能作为目录名。')
  if (!componentKinds.includes(kind)) throw new Error('组件类型仅支持 ' + componentKinds.join('、') + '。')
  if (kind === 'mcp' && (harness === 'pi' || runtime?.harness === 'pi'))
    throw new Error(skill.name + ' 需要 Codex 才能启动本地 MCP 服务，Pi 暂未适配。')
  if (kind === 'skill' || kind === 'instruction') {
    if (entry !== undefined) throw new Error('仅共享工具、资料、模板和 MCP 服务可以指定 entry。')
  } else {
    const prefix = kind === 'reference' ? 'references/' : kind === 'template' ? 'assets/' : 'scripts/'
    if (typeof entry !== 'string' || !entry.startsWith(prefix))
      throw new Error(skill.name + ' 需要一个位于 ' + prefix + ' 下的入口文件 entry。')
    validateSkillPath(entry)
  }
  if (runtime !== undefined) checkRuntime(skill.name, runtime, harness)
  if (!Array.isArray(requires)) throw new Error(skill.name + ' 的 requires 应为依赖数组。')
  const seen = new Set<string>()
  for (const item of requires) {
    if (
      !fields(item, ['name', 'sha256', 'optional']) ||
      !name(item.name) ||
      (item.sha256 !== undefined && !sha(item.sha256)) ||
      (item.optional !== undefined && typeof item.optional !== 'boolean')
    )
      throw new Error(skill.name + ' 的依赖声明无效，请检查名称、SHA-256 和 optional。')
    if (seen.has(item.name)) throw new Error(skill.name + ' 对 ' + item.name + ' 的依赖重复或冲突。')
    if (item.name === skill.name) throw new Error(skill.name + ' 不能循环依赖自身。')
    seen.add(item.name)
  }
}

function checkFields(skill: Skill, harness?: Harness) {
  validateDeclaration(skill, harness)
  if (skill.runtime?.python) checkPython(skill.name, skill.runtime.python)
  const { kind, entry, history = [], derivedFrom } = skill
  if (kind === 'instruction' || kind === 'reference' || kind === 'template') {
    if (Object.keys(skill.files ?? {}).some((path) => path.startsWith('scripts/')))
      throw new Error(skill.name + ' 是只读组件，请将脚本放入单独的工具。')
    if (kind === 'instruction') projectInstructions([skill])
  }
  if (entry) {
    if (!skill.files?.[entry]?.trim()) {
      const label = kind === 'tool' || kind === 'mcp' ? 'Python 入口脚本' : '入口文件'
      throw new Error(skill.name + ' 需要非空的' + label + ' ' + entry + '。')
    }
    if (kind !== 'mcp' && !skillBody(skill.markdown).includes(entry))
      throw new Error(skill.name + ' 的正文需要说明入口 ' + entry + '。')
  }
  if (
    !Array.isArray(history) ||
    !history.every(
      (revision) =>
        fields(revision, ['name', 'sha256', 'summary']) &&
        name(revision.name) &&
        sha(revision.sha256) &&
        (revision.summary === undefined || typeof revision.summary === 'string'),
    )
  )
    throw new Error(skill.name + ' 的修改历史无效。')
  if (
    derivedFrom !== undefined &&
    (!fields(derivedFrom, ['id', 'version', 'source', 'author', 'license', 'upstreamId']) ||
      !derivedFrom.id ||
      !derivedFrom.version ||
      !Object.values(derivedFrom).every((s) => s === undefined || typeof s === 'string') ||
      !history.length)
  )
    throw new Error(skill.name + ' 缺少派生来源或原始组件摘要。')
}

// A registry entry may be stored separately from its dependencies.
export function validateComponent(skill: Skill, harness?: Harness): void {
  validateBundle([skill])
  checkFields(skill, harness)
}

// Shared helpers are invoked via their public entry point, not by reaching
// into another component's implementation. Only inspect literal bundle paths.
function checkLinks(skill: Skill, installed: Map<string, Skill>) {
  const dependencies = new Set(skill.requires?.map((edge) => edge.name))
  const paths = /\.agents\/skills\/([a-z0-9-]+)\/((?:scripts|references|assets)\/[\p{L}\p{M}\p{N}_.\/-]+\.[a-zA-Z0-9]+)\b/gu
  const scripts = Object.entries(skill.files ?? {}).filter(([key]) => key.startsWith('scripts/'))
  for (const text of [skill.markdown, ...scripts.map(([, source]) => source)]) {
    for (const [, target, path] of text.matchAll(paths)) {
      if (target === skill.name) {
        if (!Object.hasOwn(skill.files ?? {}, path)) throw new Error(target + ' 没有随附文件 ' + path + '。')
        continue
      }
      if (!dependencies.has(target))
        throw new Error(skill.name + ' 调用了 ' + target + '，请在 requires 中声明该依赖。')
      const provider = installed.get(target)
      if (provider && (provider.kind === 'mcp' || provider.entry !== path))
        throw new Error(skill.name + ' 只能访问 ' + target + ' 声明的共享工具入口或资料、模板入口。')
    }
  }
}

// Resolve bottom-up so a lock also covers the provider's own locked dependencies.
// Preserve proposal order (it controls presentation and the primary Skill).
export function assembleComponents(
  skills: Skill[],
  harness?: Harness,
  resolve?: (edge: ComponentRequirement) => Skill | undefined,
): Skill[] {
  validateBundle(skills)
  const installed = new Map(skills.map((skill) => [skill.name, skill]))
  for (const skill of skills) checkFields(skill, harness)
  if (resolve) {
    // Add the mandatory closure before processing any optional edges. A
    // provider may be optional for one consumer and mandatory for another.
    for (const skill of installed.values()) {
      for (const edge of skill.requires ?? []) {
        if (edge.optional || installed.has(edge.name)) continue
        const provider = resolve(edge)
        if (!provider) continue
        if (provider.name !== edge.name) throw new Error('解析到的依赖组件与声明名称不一致。')
        validateComponent(provider, harness)
        installed.set(provider.name, provider)
      }
    }
  }
  const targets = new Set(Array.from(installed.values(), (skill) =>
    skill.kind === 'mcp' ? 'codex' : skill.runtime?.harness,
  ).filter(Boolean))
  if (targets.size > 1) throw new Error('底座要求冲突，组合中有仅支持 Pi 和仅支持 Codex 的组件。')
  const visiting = new Set<string>()
  const resolved = new Map<string, Skill>()
  const hashes = new Map<string, string>()
  function visit(skill: Skill): Skill {
    const prior = resolved.get(skill.name)
    if (prior) return prior
    if (visiting.has(skill.name))
      throw new Error('组件循环依赖 ' + [...visiting, skill.name].join(' → ') + '。')
    visiting.add(skill.name)
    let changed = false
    const requires = skill.requires?.map((edge): ComponentRequirement => {
      const target = installed.get(edge.name)
      if (!target) {
        if (edge.optional) return edge
        throw new Error(skill.name + ' 缺少必需组件 ' + edge.name + '。请加入依赖或修改使用方。')
      }
      const pinned = visit(target)
      const sha256 = hashes.get(edge.name) ?? componentDigest(pinned)
      hashes.set(edge.name, sha256)
      if (edge.sha256 === sha256) return edge
      if (edge.sha256 !== undefined)
        throw new Error(
          skill.name + ' 固定的 ' + edge.name + ' 版本与本次内容冲突，请恢复原版或显式更新依赖。',
        )
      changed = true
      return { ...edge, sha256 }
    })
    checkLinks(skill, installed)
    visiting.delete(skill.name)
    const pinned = changed ? { ...skill, requires } : skill
    resolved.set(skill.name, pinned)
    return pinned
  }
  return Array.from(installed.values(), visit)
}

export function validateComponents(skills: Skill[], harness?: Harness): void {
  assembleComponents(skills, harness)
}

export function withoutComponent(
  skills: Skill[],
  name: string,
  harness?: Harness,
  pruneUnusedTools = false,
): Skill[] {
  const original = assembleComponents(skills, harness)
  const installed = new Map(original.map((skill) => [skill.name, skill]))
  if (!installed.has(name)) throw new Error('找不到要移除的组件。')
  const removed = new Set([name])
  if (pruneUnusedTools) {
    const users = new Map<string, number>()
    for (const skill of original)
      for (const edge of skill.requires ?? []) users.set(edge.name, (users.get(edge.name) ?? 0) + 1)
    // Visit only newly orphaned tools. An independent tool may be useful on
    // its own even if no other component in this combination calls it.
    for (const item of removed) {
      for (const edge of installed.get(item)!.requires ?? []) {
        const count = users.get(edge.name)! - 1
        users.set(edge.name, count)
        const kind = installed.get(edge.name)?.kind
        if (!count && (kind === 'tool' || kind === 'mcp')) removed.add(edge.name)
      }
    }
  }
  const remaining = original.filter((skill) => !removed.has(skill.name))
  if (!remaining.length) throw new Error('移除后没有可试用的组件，请直接比较原版。')
  // Removing an optional provider preserves its lock for later reattachment.
  // All surviving content hashes are unchanged, so no need to hash them twice.
  for (const skill of remaining)
    for (const edge of skill.requires ?? [])
      if (!edge.optional && removed.has(edge.name))
        throw new Error(
          skill.name + ' 缺少必需组件 ' + edge.name + '。请先修改使用方或改为可独立工作的可选依赖。',
        )
  return remaining
}
