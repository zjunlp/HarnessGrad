import { skillFileInfo } from './skill-files.ts'
import { componentHarness, removedComponents } from './component-selection.ts'
import { harnessName, isHarness } from './harness.ts'
import { createHash } from 'node:crypto'
import { privateContent } from './planner-data.ts'
import { requireDependencies } from './dependency-check.ts'
import { validateDependencies } from './import-dependencies.ts'
import type { Harness, Skill } from '../contract.ts'
import { componentKinds, type ComponentRequirement, type ComponentRuntime } from './component-contract.ts'
import { bindRemoteGroup, pluginPlan, validatePlugin } from './plugins.ts'
import { projectInstructions } from './project-instructions.ts'
import { isNodeHelper, isPythonHelper, skillBody, validateBundle, validateSkillPath } from './bundle-files.ts'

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
  const { runtime, dependencies } = skill
  const required = dependencies && (dependencies.network || dependencies.python.length ||
    dependencies.packages.length || dependencies.commands.length || dependencies.services.length)
  const payload = {
    name: skill.name,
    markdown: skill.markdown,
    reuse: skill.reuse?.map(({ sha256, componentSha256, files }) => [sha256, componentSha256,
      files.map(({ path, target, sha256, adapted }) => [path, target, sha256, !!adapted])]),
    files: Object.keys(skill.files ?? {})
      .sort()
      .map(path => [path, skill.fileEncodings?.[path] ? skillFileInfo(skill, path) : skill.files![path]]),
    kind: skill.kind ?? 'skill',
    entry: skill.entry,
    requires: (skill.requires ?? [])
      .map(({ name, sha256, optional }) => [name, sha256, optional ?? false])
      .sort(([a], [b]) => (a === b ? 0 : String(a) < String(b) ? -1 : 1)),
    harness: componentHarness(skill),
    python: runtime?.python,
    packages: [...(runtime?.packages ?? [])].sort(),
    dependencies: required ? {
      python: [...dependencies.python].sort(),
      packages: [...dependencies.packages].sort(),
      commands: [...dependencies.commands].sort(),
      services: [...dependencies.services].sort(),
      network: dependencies.network,
    } : undefined,
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

// Runtime observations refer to both the selected files and the exact
// dependency set. Source grants and component-to-component pins use only
// componentDigest, which is established before preparing a host environment.
export function deployedComponentDigest(skill: Skill) {
  const component = componentDigest(skill)
  return skill.dependencyPin
    ? createHash('sha256').update(JSON.stringify([component, skill.dependencyPin])).digest('hex')
    : component
}

// User approvals bind the original files and declaration. Verify each
// installed provider separately, including host-resolved dependency locks.
export function sourceComponentDigest(skill: Skill) {
  if (!skill.origin || !skill.resolvedRequirements?.length) return componentDigest(skill)
  const resolved = new Set(skill.resolvedRequirements)
  const requires = skill.requires?.map(edge => resolved.has(edge.name) ? { ...edge, sha256: undefined } : edge)
  return componentDigest({ ...skill, requires })
}

function checkRuntime(label: string, runtime: ComponentRuntime, harness?: Harness) {
  if (!fields(runtime, ['harness', 'python', 'packages'])) throw new Error(label + ' 的运行环境声明无效。')
  if (runtime.harness !== undefined && !isHarness(runtime.harness))
    throw new Error(label + ' 声明了不支持的答题底座。')
  if (harness && runtime.harness && runtime.harness !== harness)
    throw new Error(label + ' 需要 ' + runtime.harness + '，当前底座是 ' + harness + '。')
  if (runtime.packages !== undefined) {
    if (
      !Array.isArray(runtime.packages) ||
      !runtime.packages.every((item) => typeof item === 'string' && item.trim())
    )
      throw new Error(label + ' 的第三方依赖清单无效。')
    validateDependencies({ packages: runtime.packages, python: [], commands: [], services: [], network: false, notes: [] })
  }
  if (
    runtime.python !== undefined &&
    (typeof runtime.python !== 'string' || !pythonSpec.test(runtime.python))
  )
    throw new Error(label + ' 的 Python 版本需写成 3、3.10 或 >=3.10.1 等格式。')
}

const pythonSpec = /^(?:>=)?\d+(?:\.\d+){0,2}$/

// A catalog listing can describe an entry without transferring its files.
type Declaration = Pick<Skill, 'name' | 'entry' | 'kind' | 'requires' | 'runtime' | 'dependencies'>
export function validateStoredDeclaration(
  skill: Declaration,
  harness?: Harness,
) {
  const { kind = 'skill', entry, runtime, requires = [] } = skill
  if (!name(skill.name)) throw new Error('组件名称不能作为目录名。')
  if (!componentKinds.includes(kind)) throw new Error('组件类型仅支持 ' + componentKinds.join('、') + '。')
  if (harness !== undefined && !isHarness(harness)) throw new Error('不支持该答题底座。')
  if (kind === 'skill' || kind === 'instruction') {
    if (entry !== undefined) throw new Error('仅共享工具、资料、模板和 MCP 服务可以指定 entry。')
  } else {
    const prefix = kind === 'reference' ? 'references/' : kind === 'template' ? 'assets/' : 'scripts/'
    if (typeof entry !== 'string' || !entry.startsWith(prefix))
      throw new Error(skill.name + ' 需要一个位于 ' + prefix + ' 下的入口文件 entry。')
    validateSkillPath(entry)
    if ((kind === 'tool' || kind === 'mcp') && !isPythonHelper(entry))
      throw new Error(skill.name + ' 需要 scripts/ 下的 Python 入口脚本。')
  }
  if (runtime !== undefined) checkRuntime(skill.name, runtime, harness)
  if (skill.dependencies !== undefined) validateDependencies(skill.dependencies)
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
  validateStoredDeclaration(skill, harness)
  if (skill.plugin !== undefined) validatePlugin(skill.plugin)
  const { kind, entry, history = [], derivedFrom } = skill
  if (kind === 'instruction' || kind === 'reference' || kind === 'template') {
    if (Object.keys(skill.files ?? {}).some((path) => path.startsWith('scripts/') || isPythonHelper(path) || isNodeHelper(path)))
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
  if (skill.reuse !== undefined) {
    const path = (p: string) => typeof p === 'string' && p && !p.includes('\\') &&
      p.split('/').every(part => part && part !== '.' && part !== '..')
    const texts = (map?: Record<string, string>) => map === undefined ||
      (map && typeof map === 'object' && !Array.isArray(map) && Object.entries(map).every(([p, v]) => path(p) && typeof v === 'string'))
    if (!Array.isArray(skill.reuse) || !skill.reuse.length || privateContent(skill.reuse) ||
      skill.reuse.some(source => !fields(source, ['origin', 'sha256', 'componentSha256', 'files', 'notices', 'declarations']) ||
        !source.origin?.version || !source.origin.id || !sha(source.sha256) ||
        (source.componentSha256 !== undefined && !sha(source.componentSha256)) || !texts(source.notices) || !texts(source.declarations) ||
        !Array.isArray(source.files) || !source.files.length ||
        source.files.some(file => !fields(file, ['path', 'target', 'sha256', 'adapted']) ||
          !path(file.path) || !sha(file.sha256) || (file.adapted !== undefined && file.adapted !== true) ||
          !(file.target === 'SKILL.md' || Object.hasOwn(skill.files ?? {}, file.target)))))
      throw new Error(skill.name + ' 的复用来源、文件或条款无效。')
  }
  if (
    derivedFrom !== undefined &&
    (!fields(derivedFrom, ['id', 'version', 'source', 'author', 'license', 'upstreamId', 'upstreamVersion', 'trialOnly', 'licensePending', 'noAdaptation']) ||
      !derivedFrom.id ||
      !derivedFrom.version ||
      !Object.entries(derivedFrom).every(([key, value]) =>
        value === undefined || (key === 'trialOnly' || key === 'licensePending' || key === 'noAdaptation' ? value === true : typeof value === 'string')) ||
      !history.length)
  )
    throw new Error(skill.name + ' 缺少派生来源或原始组件摘要。')
}

// A registry entry may be stored separately from its dependencies.
export function validateStoredComponent(skill: Skill, harness?: Harness): void {
  validateBundle([skill])
  checkFields(skill, harness)
}

export function validateComponent(skill: Skill, harness?: Harness): void {
  validateStoredComponent(skill, harness)
  requireDependencies(skill)
}

// Shared helpers are invoked via their public entry point, not by reaching
// into another component's implementation. Only inspect literal bundle paths.
function checkLinks(skill: Skill, installed: Map<string, Skill>) {
  const dependencies = new Set(skill.requires?.map((edge) => edge.name))
  const paths =
    /\.agents\/skills\/([a-z0-9-]+)\/((?:scripts|lib|src|helpers|references|assets)\/[\p{L}\p{M}\p{N}_.\/-]+\.[a-zA-Z0-9]+)\b/gu
  const scripts = Object.entries(skill.files ?? {}).filter(([key]) => isPythonHelper(key) || isNodeHelper(key))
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

export class DependencySelectionError extends Error {}

type Resolve = (edge: ComponentRequirement) => Skill | undefined
type Need = { requiredBy?: string; pins: Map<string, string> }

// Collect all known consumers before choosing a provider. A later branch may
// disambiguate an earlier requirement, including one on an optional edge.
function completeDependencies(explicit: Map<string, Skill>, harness: Harness | undefined, resolve: Resolve, deferPackages: boolean) {
  const chosen = new Map<string, { skill: Skill; sha256?: string }>()
  const seen = new Set<string>()
  for (;;) {
    // Rebuild reachability if a newly discovered pin displaced a previous
    // default. Its former dependencies must not leak into the proposal.
    const installed = new Map(explicit)
    const needs = new Map<string, Need>()
    for (const consumer of installed.values()) {
      for (const { name, optional, sha256 } of consumer.requires ?? []) {
        if (explicit.has(name)) continue
        const need: Need = needs.get(name) ?? { pins: new Map() }
        if (sha256) need.pins.set(sha256, consumer.name)
        if (!optional) {
          need.requiredBy ??= consumer.name
          const provider = chosen.get(name)
          if (provider) installed.set(name, provider.skill)
        }
        needs.set(name, need)
      }
    }
    let changed = false
    let replaced = false
    let issue: Error | undefined
    for (const [name, { requiredBy, pins }] of needs) {
      if (!requiredBy) continue
      if (pins.size > 1) {
        const details = Array.from(pins, ([hash, consumer]) => consumer + ' 固定 ' + hash)
        issue ??= new Error(name + ' 的版本锁冲突，' + details.join('，') + '。请统一使用方依赖的版本。')
        continue
      }
      const sha256 = pins.keys().next().value
      const prior = chosen.get(name)
      if (prior && prior.sha256 === sha256) continue
      let provider
      try {
        provider = resolve({ name, ...(sha256 && { sha256 }) })
      } catch (error) {
        if (!(error instanceof DependencySelectionError)) throw error
        issue ??= new Error('无法补齐 ' + requiredBy + ' 的依赖。' + error.message)
        continue
      }
      if (!provider) {
        issue ??= new Error(requiredBy + ' 缺少必需组件 ' + name + '。请加入依赖或修改使用方。')
        continue
      }
      if (provider.name !== name) throw new Error('解析到的依赖组件与声明名称不一致。')
      validateStoredComponent(provider, harness)
      requireDependencies(provider, deferPackages)
      chosen.set(name, { skill: provider, sha256 })
      replaced ||= !!prior
      changed = true
    }
    // A circular chain of defaults can alternately introduce and remove its
    // own pin. Do not retry the same selection indefinitely.
    if (replaced) {
      const state = JSON.stringify(Array.from(chosen, ([name, item]) => [name, item.sha256]))
      if (seen.has(state)) throw new Error('组件循环依赖导致版本锁冲突，请用 catalogIds 明确选择兼容版本。')
      seen.add(state)
    }
    if (changed) continue
    if (issue) throw issue
    return installed
  }
}

// Resolve bottom-up so a lock also covers the provider's own locked dependencies.
// Preserve proposal order (it controls presentation and the primary Skill).
function assemble(skills: Skill[], harness: Harness | undefined, resolve: Resolve | undefined, mode: 'stored' | 'proposal' | 'execution') {
  validateBundle(skills)
  const explicit = new Map(skills.map((skill) => [skill.name, skill]))
  for (const skill of skills) {
    checkFields(skill, harness)
    if (mode !== 'stored') requireDependencies(skill, mode === 'proposal')
  }
  const installed = resolve ? completeDependencies(explicit, harness, resolve, mode === 'proposal') : explicit
  const items = [...installed.values()]
  const targets = [...new Set(items.map(componentHarness).filter(isHarness))]
  if (targets.length > 1)
    throw new Error('底座要求冲突，组合中的组件分别需要 ' + targets.map(harnessName).join('、') + '。')
  if (items.some((item) => item.plugin)) pluginPlan(items.map(bindRemoteGroup), harness ?? targets[0] ?? 'codex')
  const visiting = new Set<string>()
  const resolved = new Map<string, Skill>()
  const hashes = new Map<string, string>()
  function visit(skill: Skill): Skill {
    const prior = resolved.get(skill.name)
    if (prior) return prior
    if (visiting.has(skill.name))
      throw new Error('组件循环依赖 ' + [...visiting, skill.name].join(' → ') + '。')
    visiting.add(skill.name)
    const added: string[] = []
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
          `${skill.name} 固定的 ${edge.name} 版本与本次内容冲突，要求 ${edge.sha256}，实际 ${sha256}。` +
            '请恢复原版或显式更新依赖。',
        )
      added.push(edge.name)
      return { ...edge, sha256 }
    })
    checkLinks(skill, installed)
    visiting.delete(skill.name)
    const pinned = added.length ? { ...skill, requires } : skill
    if (added.length && skill.origin) pinned.resolvedRequirements = [...(skill.resolvedRequirements ?? []), ...added]
    resolved.set(skill.name, pinned)
    return pinned
  }
  return Array.from(installed.values(), visit)
}

// Resolve a proposal before the host prepares its permitted Python packages.
// Execution and installation continue to require the complete runtime.
export function assembleProposal(skills: Skill[], harness: Harness, resolve?: Resolve): Skill[] {
  return assemble(skills, harness, resolve, 'proposal')
}

export function assembleComponents(skills: Skill[], harness?: Harness, resolve?: Resolve): Skill[] {
  return assemble(skills, harness, resolve, 'execution')
}

// The installer checks the target runtime separately. Do not reapply the
// actor's interpreter constraints to a project using another Python.
export function validateStoredComponents(skills: Skill[], harness?: Harness): void {
  assemble(skills, harness, undefined, 'stored')
}

export function validateComponents(skills: Skill[], harness?: Harness): void {
  assembleComponents(skills, harness)
}

export function withoutComponent(
  skills: Skill[],
  name: string | string[],
  harness?: Harness,
  pruneUnusedTools = false,
): Skill[] {
  const original = assembleComponents(skills, harness)
  const installed = new Map(original.map((skill) => [skill.name, skill]))
  const removed = removedComponents(original, Array.isArray(name) ? name : [name], pruneUnusedTools)
  if (!removed.size || [...removed].some((item) => !installed.has(item)))
    throw new Error('找不到要移除的组件。')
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
