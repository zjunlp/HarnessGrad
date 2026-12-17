import type { CatalogEntry, Harness } from '../contract.ts'
import type { KnowledgeItem } from './knowledge-contract.ts'
import { supportsHarness } from './component-selection.ts'
import { packageChoices } from './plugins.ts'

// The writer and list_plugins must resolve the same release, membership and
// harness constraints. Historical entries are accessible by exact ID only.
export function targetChoices(entries: CatalogEntry[], harness: Harness) {
  const incompatible = new Set(
    entries.filter(({ component }) => !supportsHarness(component, harness)).map(({ id }) => id),
  )
  return { incompatible, packages: packageChoices(entries.filter((entry) => !entry.historical)) }
}

function target(entry: CatalogEntry, available: boolean) {
  const { id, name, version, componentSha256, source, author, license, upstreamId, component } = entry
  return {
    id, name, version, available,
    kind: component?.kind ?? 'skill',
    entry: component?.entry ?? 'SKILL.md',
    requires: component?.requires ?? [],
    runtime: component?.runtime,
    dependencies: component?.dependencies,
    sha256: componentSha256,
    source, author, license, upstreamId,
  }
}

// Only project explicitly visible active methods into the index. No source
// project identifiers, scripts, examples or other knowledge fields cross it.
function method(item: KnowledgeItem) {
  const { id, title, version } = item
  const available = !item.script || (!!item.authorized && item.lastTest?.result === 'pass')
  return {
    purpose: 'method' as const,
    select: 'apply_method' as const,
    id: 'method-' + id + '@' + version,
    plugin: { id, name: title, version: String(version), format: 'method' as const },
    components: [{
      id, name: title, version, available,
      kind: item.script ? 'python' : 'skill',
      ...(item.script && { authorized: !!item.authorized, test: item.lastTest?.result }),
    }],
  }
}

// The listing is shared, execution is not. Only target choices flow into
// component resolution and delivery. apply_method rechecks the method grant.
export function pluginInventory(entries: CatalogEntry[], methods: KnowledgeItem[], harness: Harness) {
  const { incompatible, packages } = targetChoices(entries, harness)
  const grouped = new Set<string>()
  function selection(id: string, members: CatalogEntry[], group: boolean) {
    const first = members[0]
    const components = members.map((entry) => target(entry, !incompatible.has(entry.id)))
    return {
      id,
      purpose: 'target' as const,
      select: group && components.every((item) => item.available) ? 'pluginIds' as const : 'catalogIds' as const,
      plugin: first.plugin ?? first.component?.plugin ?? {
        id: first.id, name: first.name, version: first.version, format: 'catalog' as const,
      },
      components,
    }
  }
  const targets = Array.from(packages, ([id, members]) => {
    for (const entry of members) grouped.add(entry.id)
    return selection(id, members, true)
  })
  for (const entry of entries)
    if (!entry.historical && !grouped.has(entry.id)) targets.push(selection(entry.id, [entry], false))
  const visible = methods.filter((item) => item.kind === 'method' && item.state === 'active' && item.effectiveness)
  return [...visible.map(method), ...targets]
}
