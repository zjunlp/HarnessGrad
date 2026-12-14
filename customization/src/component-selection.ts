import type { Component } from '../contract.ts'

// Both the editor and the worker resolve removals against the proposed
// versions. A replacement can stop needing a tool or start depending on one.
type Item = Pick<Component, 'name' | 'kind' | 'requires'>
export function removedComponents(items: Item[], omit: string[], prune: boolean) {
  const removed = new Set(omit)
  if (!prune) return removed
  const installed = new Map(items.map((item) => [item.name, item]))
  const users = new Map<string, number>()
  for (const item of items)
    for (const edge of item.requires ?? []) users.set(edge.name, (users.get(edge.name) ?? 0) + 1)
  for (const name of removed) {
    for (const edge of installed.get(name)?.requires ?? []) {
      const count = users.get(edge.name)! - 1
      users.set(edge.name, count)
      const kind = installed.get(edge.name)?.kind
      if (!count && (kind === 'tool' || kind === 'mcp')) removed.add(edge.name)
    }
  }
  return removed
}
