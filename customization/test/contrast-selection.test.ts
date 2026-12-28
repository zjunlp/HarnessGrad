import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Component, Comparison } from '../contract.ts'
import { removedComponents } from '../src/component-selection.ts'
import { assembleComponents } from '../src/components.ts'
import { componentChanges, makeVariant, observedChange } from '../src/contrast.ts'

function part(name: string, fields: Partial<Component> = {}): Component {
  return {
    name,
    summary: name,
    markdown: `---\nname: ${name}\ndescription: Test\n---\nUse ${fields.entry ?? 'the current rules'}.\n`,
    ...fields,
  }
}

const entry = 'scripts/main.py'
const tool = { kind: 'tool' as const, entry, files: { [entry]: 'pass\n' } }
const baseline = assembleComponents([
  part('route', { requires: [{ name: 'lookup' }, { name: 'rules' }] }),
  part('audit'),
  part('lookup', { ...tool, requires: [{ name: 'service' }] }),
  part('service', { ...tool, kind: 'mcp' }),
  part('standalone', tool),
  part('rules'),
])
const origin = { id: 'example/route@2', version: '2' }
const replace = [{ name: 'route', catalogId: origin.id }]
const variant = { remove: ['audit'], replace, pruneUnusedTools: true }
const load = () => part('route', { origin })
const names = (items: Component[]) => items.map((item) => item.name)

test('only an explicit bare comparison can remove the final component, including pruned dependencies', () => {
  const remove = ['route', 'audit', 'rules', 'standalone']
  const all = { remove, pruneUnusedTools: true }
  assert.throws(() => makeVariant(baseline, all, 'codex'), /bare=true/)
  assert.throws(() => makeVariant(baseline, { bare: true, remove }, 'codex'), /全部组件/)
  assert.throws(() => makeVariant(baseline, { bare: true, remove, replace }, 'codex'))
  assert.throws(() => makeVariant([], { bare: true }, 'codex'))
  for (const proposed of [{ bare: true, ...all }, { bare: true }]) {
    const result = makeVariant(baseline, proposed, 'codex')
    assert.equal(result.versionKind, 'bare')
    assert.deepEqual(result.skills, [])
    assert.deepEqual(result.changes.sort(), names(baseline).map(name => '移除 ' + name).sort())
  }
})

test('mixed edits prune a tool chain dropped by a replacement and keep standalone tools and non-tools', () => {
  const next = makeVariant(baseline, variant, 'codex', undefined, load)
  assert.deepEqual(names(next.skills), ['route', 'standalone', 'rules'])
  assert.deepEqual(next.changes.slice(1), ['移除 audit', '移除 lookup', '移除 service'])
  const keep = makeVariant(baseline, { remove: ['audit'], replace }, 'codex', undefined, load)
  assert.deepEqual(keep.skills, [load(), ...baseline.slice(2)])
})

test('a new optional consumer keeps a service when its old consumer is pruned', () => {
  const next = makeVariant(baseline, variant, 'codex', undefined, () => ({
    ...load(),
    requires: [{ name: 'service', optional: true }],
  }))
  assert.deepEqual(names(next.skills), ['route', 'service', 'standalone', 'rules'])
})

test('a replacement cannot target a tool orphaned by another replacement', () => {
  const lookup = { name: 'lookup', catalogId: 'example/lookup@2' }
  const edits = { ...variant, replace: [...replace, lookup] }
  const replacement = part('lookup', {
    ...tool,
    origin: { id: lookup.catalogId, version: '2' },
    requires: [{ name: 'standalone' }],
  })
  const resolve = (id: string) => id === origin.id ? load() : replacement
  const proposed = [load(), baseline[1], replacement, ...baseline.slice(3)]
  const removed = removedComponents(proposed, edits.remove, true, baseline)
  assert.deepEqual(removed, new Set(['audit', 'lookup', 'service']))
  assert.throws(
    () => makeVariant(baseline, edits, 'codex', undefined, resolve),
    /不能替换将被清理的工具/,
  )
})

test('replacement alone keeps former tools and does not accept an explicit cleanup request', () => {
  const next = makeVariant(baseline, { replace }, 'codex', undefined, load)
  assert.deepEqual(next.skills, [load(), ...baseline.slice(1)])
  assert.equal(removedComponents(next.skills, [], true, baseline).size, 0)
  assert.throws(
    () => makeVariant(baseline, { replace, pruneUnusedTools: true }, 'codex', undefined, load),
    /只在移除组件时清理工具/,
  )
})

test('a runtime dependency edit appears once even when component requirements change too', () => {
  const dependencies = { commands: ['cat'], python: [], packages: [], services: [], network: false, notes: [] }
  const before = part('reader', { dependencies })
  const after = part('reader', { dependencies: { ...dependencies, commands: ['sed'] } })
  const [change] = componentChanges([before], [after])
  assert.equal(change?.action, 'edit')
  assert.deepEqual(change.parts, ['dependencies'])
  const both = { ...after, requires: [{ name: 'rules' }] }
  assert.deepEqual(componentChanges([before], [both])[0].parts, ['dependencies'])
  assert.deepEqual(componentChanges([before], [structuredClone(before)]), [])
})

test('executing a Python script observes a changed environment even when the script is identical', () => {
  const before = part('lookup', { ...tool, dependencyPin: 'a'.repeat(64) })
  const after = { ...before, dependencyPin: 'b'.repeat(64) }
  const changed = new Set(['lookup'])
  const read = { candidate: { skillReads: ['lookup'] } } as Comparison
  assert.equal(observedChange(read, [before], [after], changed), false)
  const called = { candidate: { executions: [
    { component: 'lookup', kind: 'python', entry, status: 'succeeded' },
  ] } } as Comparison
  assert.equal(observedChange(called, [before], [after], changed), true)
  assert.equal(observedChange(called, [before], [before], changed), false)
})
