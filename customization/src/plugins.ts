import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { CatalogEntry, Component, Harness } from '../contract.ts'
import type { PluginPlan, PluginSource } from './plugin-contract.ts'
import { requireHarness } from './component-selection.ts'
import { mcpPaths } from './harness.ts'
import { privateContent } from './planner-data.ts'

const fields = new Set(['id', 'name', 'version', 'format', 'manifest', 'licenses', 'revision', 'gaps'])
const manifests = new Set([
  '.codex-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  'plugin.json',
  'harnessgrad-plugin.json',
  'apm.yml',
])
const clean = (x: unknown): x is string =>
  typeof x === 'string' && x.isWellFormed() && x.trim() === x && x !== '' && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(x)
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const release = /^\d+\.\d+\.\d+$/
export const projectPluginFields = {
  name: { type: 'string', pattern: slug.source, description: '用小写英文字母、数字和单个短横线分隔的名称，如 station-log。' },
  version: { type: 'string', pattern: release.source, description: '三段数字版本，如 1.0.0。' },
}
const sensitive = /(?:https?|file):|hg-(?:private|project)[-/]/i

export function validatePlugin(value: unknown): asserts value is PluginSource {
  const p = value as PluginSource
  if (
    !p ||
    typeof p !== 'object' ||
    Array.isArray(p) ||
    Object.keys(p).some((key) => !fields.has(key)) ||
    !clean(p.id) ||
    !slug.test(p.id) ||
    !clean(p.name) ||
    !clean(p.version) ||
    /[\\/]/.test(p.name + p.version) ||
    !['codex', 'claude', 'native', 'catalog', 'project'].includes(p.format) ||
    (p.manifest !== undefined && !manifests.has(p.manifest)) ||
    (p.licenses !== undefined && (!p.licenses || typeof p.licenses !== 'object' || Array.isArray(p.licenses) ||
      Object.entries(p.licenses).some(([file, value]) => !manifests.has(file) || !clean(value) || /[\\/]/.test(value)))) ||
    (p.revision !== undefined && (!clean(p.revision) || !/^[a-f0-9]{7,64}$/.test(p.revision))) ||
    (p.gaps !== undefined &&
      (!Array.isArray(p.gaps) ||
        p.gaps.some(
          (s) => !clean(s) || /\\|(?:^|[\s:：])(?:~?\/|[A-Za-z]:\/)|\/(?:mnt|home|tmp|root|Users)\//u.test(s),
        )))
  )
    throw new Error('请核对插件来源、名称、版本、清单类型和未适配能力。')
  if (
    [p.id, p.name, p.version, ...(p.gaps ?? [])].some((label) => sensitive.test(label)) ||
    privateContent(p)
  )
    throw new Error('请移除插件来源中疑似敏感的内容。')
}

type Selection = Pick<Component,
  'name' | 'kind' | 'entry' | 'origin' | 'plugin' | 'pluginGroup' | 'requires' | 'derivedFrom' | 'runtime' | 'reuse'>

// Report the locked selection. The live catalog may change or be withdrawn
// before a reviewer examines it. Never forward local source paths.
export function selectedSource({ origin, derivedFrom, plugin, reuse }: Selection) {
  function reference({ id, version, upstreamId }: NonNullable<Selection['origin']>) {
    return { id, version, ...(upstreamId && { upstreamId }) }
  }
  return {
    selection: origin ? 'catalog' : derivedFrom || reuse?.length ? 'derived' : 'project',
    ...(reuse?.length && { reuse: reuse.map(({ origin, sha256, files }) => ({
      ...reference(origin), sha256, files: files.length, adapted: files.some(file => file.adapted),
    })) }),
    ...(origin && { catalog: reference(origin) }),
    ...(derivedFrom && { derivedFrom: reference(derivedFrom) }),
    ...(plugin && { plugin: { id: plugin.id, version: plugin.version, revision: plugin.revision } }),
  }
}

export function projectPlugin(name: string, version: string): PluginSource {
  if (!clean(name) || !slug.test(name) || !clean(version) || !release.test(version))
    throw new Error('自编插件需要小写短横线名称和版本，例如 station-log、1.0.0。')
  const source = { id: 'project-' + name, name, version, format: 'project' as const }
  validatePlugin(source)
  return source
}

// Standalone components remain independently selectable without an extra manifest.
function owner(component: Selection): PluginSource {
  if (component.plugin) return component.plugin
  const source = component.origin
  return source
    ? { id: 'catalog-' + component.name, name: component.name, version: source.version, format: 'catalog' }
    : { id: 'project-' + component.name, name: component.name, version: 'local', format: 'project' }
}

export function pluginPlan(components: readonly Selection[], harness: Harness): PluginPlan[] {
  const plans = new Map<string, PluginPlan>()
  for (const component of components) {
    const plugin = owner(component)
    validatePlugin(plugin)
    const { pluginGroup } = component
    if (pluginGroup !== undefined &&
        (!component.plugin || !component.origin || typeof pluginGroup !== 'string' || !/^[a-f0-9]{64}$/.test(pluginGroup)))
      throw new Error('插件的来源分组无效。')
    const key = JSON.stringify([pluginGroup, plugin.id])
    const plan: PluginPlan = plans.get(key) ?? { plugin, ...(pluginGroup && { pluginGroup }), harness, components: [] }
    if (!isDeepStrictEqual(plan.plugin, plugin))
      throw new Error('同一插件不能混用不同版本或来源。请核对 ' + plugin.name + ' 的全部组件。')
    const { name, kind = 'skill', entry, origin, requires } = component
    requireHarness(component, harness, name)
    const originId = origin?.id ?? component.derivedFrom?.id
    const nativeFile = kind === 'instruction' ? 'AGENTS.md' : kind === 'mcp' ? mcpPaths(harness).archive : undefined
    plan.components.push({
      name,
      kind,
      installPath: '.agents/skills/' + name,
      ...(originId && { originId }),
      ...(entry && { entry }),
      ...(nativeFile && { nativeFile }),
      requires: (requires ?? []).filter((edge) => !edge.optional).map((edge) => edge.name),
    })
    plans.set(key, plan)
  }
  return [...plans.values()]
}

// Only a host-assigned namespace can establish common ownership. A legacy
// component without one stays individually selectable.
export function packageIdentity(entry: Pick<CatalogEntry, 'id' | 'catalogGroup' | 'plugin' | 'component'>) {
  const plugin = entry.plugin ?? entry.component?.plugin
  if (!plugin) return
  validatePlugin(plugin)
  return JSON.stringify([
    entry.catalogGroup ?? entry.id,
    plugin.format,
    plugin.id,
    plugin.name,
    plugin.version,
    plugin.revision,
    plugin.manifest,
    plugin.gaps,
  ])
}

// Preserve catalog partitions without exporting the local catalogGroup.
// This fingerprint does not confer selection or publication rights.
export function deliveryGroup(entry: Parameters<typeof packageIdentity>[0]) {
  const key = packageIdentity(entry)
  return key && createHash('sha256').update(key).digest('hex')
}

// A staged archive has an immutable remote namespace. Check a copy so
// legacy jobs keep their original snapshot and packaging receipts.
export function bindRemoteGroup(skill: Component): Component {
  const { origin, plugin } = skill
  if (!plugin || !origin?.id.startsWith('remote-')) return skill
  const pluginGroup = deliveryGroup({ id: origin.id, catalogGroup: origin.id.split('/')[0], plugin })
  if (skill.pluginGroup === pluginGroup) return skill
  if (skill.pluginGroup !== undefined) throw new Error('临时组件的来源分组与原发布不一致。')
  return { ...skill, pluginGroup }
}

export function packageChoices(entries: CatalogEntry[]) {
  const options = new Map<string, CatalogEntry[]>()
  for (const entry of entries) {
    const key = packageIdentity(entry)
    if (!key) continue
    const group = options.get(key) ?? []
    group.push(entry)
    options.set(key, group)
  }
  // The same release can be imported in several batches. A previously
  // inspected choice must never silently acquire another member. Preserve
  // order too, as it determines the order of combined project instructions.
  const selections = new Map<string, CatalogEntry[]>()
  for (const [key, group] of options) {
    // Competing producers for one path require an explicit catalog ID.
    if (new Set(group.map((e) => e.name)).size !== group.length) continue
    const members = group.map(({ id, version, componentSha256 }) => [id, version, componentSha256])
    const digest = createHash('sha256').update(JSON.stringify([key, members])).digest('hex')
    selections.set('group-' + digest, group)
  }
  return selections
}
