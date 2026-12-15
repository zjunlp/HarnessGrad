import type { Component, Harness } from '../contract.ts'
import type { ComponentFields } from './component-contract.ts'

export function supportsHarness(component: ComponentFields | undefined, harness: Harness) {
  const target = component?.runtime?.harness
  return (!target || target === harness) && (component?.kind !== 'mcp' || harness === 'codex')
}

type Item = Pick<Component, 'name' | 'kind' | 'requires'>
export function removedComponents(items: Item[], omit: string[], prune: boolean, baseline: Item[] = items) {
  const removed = new Set(omit)
  if (!prune || !removed.size) return removed
  const installed = new Map(items.map((item) => [item.name, item]))
  const users = new Map<string, number>()
  for (const item of items)
    for (const edge of item.requires ?? []) users.set(edge.name, (users.get(edge.name) ?? 0) + 1)

  // Only tools used in the original combination can become newly unused.
  const tools = new Set<string>()
  for (const item of baseline) {
    for (const edge of item.requires ?? []) {
      const kind = installed.get(edge.name)?.kind
      if (kind === 'tool' || kind === 'mcp') tools.add(edge.name)
    }
  }
  // A replacement can drop the last reference before any explicit removal.
  for (const name of tools) if (!users.has(name)) removed.add(name)
  for (const name of removed) {
    for (const edge of installed.get(name)?.requires ?? []) {
      const count = users.get(edge.name)! - 1
      users.set(edge.name, count)
      if (!count && tools.has(edge.name)) removed.add(edge.name)
    }
  }
  return removed
}
