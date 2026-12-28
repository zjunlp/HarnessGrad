import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CatalogEntry, Harness, Skill } from '../contract.ts'
import { assembleComponents, componentDigest } from '../src/components.ts'
import { dependencyResolver } from '../src/designer-components.ts'
import { designTool } from '../src/designer.ts'

function part(name: string, fields: Partial<Skill> = {}): Skill {
  return {
    name,
    summary: name,
    markdown: '---\nname: ' + name + '\ndescription: Process data\n---\nRead the input.\n',
    ...fields,
  }
}
function source(id: string, skill: Skill, historical = false) {
  const { name, requires, kind, runtime } = skill
  const origin = { id, version: id.split('@')[1] }
  const entry: CatalogEntry = {
    ...origin,
    name,
    description: name,
    historical,
    component: { requires, kind, runtime },
    componentSha256: componentDigest(skill),
  }
  return { entry, skill: { ...skill, origin } }
}
function assemble(
  roots: Skill[],
  sources: ReturnType<typeof source>[],
  previous: Skill[] = [],
  harness: Harness = 'pi',
) {
  const load = (id: string) => sources.find(({ entry }) => entry.id === id)!.skill
  const resolve = dependencyResolver(
    new Map(previous.map((item) => [item.name, item])),
    sources.map(({ entry }) => entry),
    load,
    harness,
  )
  return assembleComponents(roots, harness, resolve)
}

const provider = part('provider')
const a = source('a/provider@1.0.0', provider)
const b = source('b/provider@1.0.0', { ...provider, markdown: provider.markdown + 'Alternate.\n' })
const edge = { name: provider.name }
const pin = { ...edge, sha256: componentDigest(provider) }
const free = part('free', { requires: [edge] })
const locked = part('locked', { requires: [pin] })

test('all consumers constrain the same provider, independent of proposal and catalog order', () => {
  for (const roots of [[free, locked], [locked, free]]) {
    for (const prior of [[], [b.skill]]) {
      for (const entries of [[a, b], [b, a]]) {
        const result = assemble(roots, entries, prior)
        assert.deepEqual(result.map((item) => item.name), [...roots.map((item) => item.name), 'provider'])
        assert.deepEqual(result[2], a.skill)
        for (const item of result.slice(0, 2)) assert.deepEqual(item.requires, [pin])
      }
    }
  }
  assert.deepEqual(free.requires, [edge])
  assert.throws(() => assemble([free, locked, b.skill], [a, b]), /locked.*provider.*冲突/)
})

test('a transitive pin resolves ambiguity and replaces only implicit defaults, pruning their old dependencies', () => {
  const client = part('client', { requires: [{ name: locked.name }] })
  const entries = [b, a, source('c/locked@1.0.0', locked)]
  const orphan = part('orphan', { runtime: { harness: 'codex' } })
  const previous = [{ ...b.skill, requires: [{ name: orphan.name }] }, orphan]
  for (const prior of [[], previous]) {
    const result = assemble([free, client], entries, prior)
    assert.deepEqual(result.map((item) => item.name), ['free', 'client', 'provider', 'locked'])
    assert.equal(result[2].origin?.id, a.entry.id)
  }
})

test('a pin is checked against final content after a provider acquires its own transitive pin', () => {
  const middle = part('middle', { requires: [edge] })
  const digest = componentDigest({ ...middle, requires: [pin] })
  const client = part('client', { requires: [{ name: middle.name, sha256: digest }] })
  const item = source('c/middle@1.0.0', middle)
  assert.deepEqual(assemble([client], [item, a])[1].requires, [pin])
  assert.throws(() => assemble([client], [item, b]), /client.*middle.*冲突/)
})

test('a newly pinned intermediate switches its nested lock and a circular default fails closed', () => {
  const prior = part('middle', { requires: [{ ...edge, sha256: componentDigest(b.skill) }] })
  const current = part('middle', { requires: [pin] })
  const bridge = part('bridge', { requires: [{ name: 'middle', sha256: componentDigest(current) }] })
  const root = part('root', { requires: [{ name: 'middle' }, { name: 'bridge' }] })
  const entries = [a, b, source('c/middle@1.0.0', current), source('c/bridge@1.0.0', bridge)]
  const installed = assemble([root], entries, [prior, b.skill])
  assert.deepEqual(installed.at(-1), a.skill)
  const cyclic = part('middle', { requires: [{ name: 'bridge' }] })
  const single = part('root', { requires: [{ name: 'middle' }] })
  assert.throws(() => assemble([single], entries, [cyclic]), /循环依赖/)
})

test('optional pins constrain an installed dependency without causing it to be installed', () => {
  const optional = part('optional', { requires: [{ ...pin, optional: true }] })
  assert.deepEqual(assemble([optional], [a, b]), [optional])
  assert.deepEqual(assemble([free, optional], [a, b])[2], a.skill)
  const other = part('other', { requires: [{ ...edge, sha256: componentDigest(b.skill) }] })
  assert.throws(() => assemble([other, locked], [a, b]), /provider.*冲突.*other.*locked/)
})

test('ambiguity identifies the available IDs and historical copies never become defaults', () => {
  const older = source('a/provider@0.1.0', provider, true)
  const old = source('a/provider@0.2.0', provider, true)
  assert.throws(
    () => assemble([free], [a, b, old]),
    (error: Error) =>
      error.message.includes('catalogIds') &&
      error.message.includes(a.entry.id) &&
      error.message.includes(b.entry.id) &&
      !error.message.includes(old.entry.id),
  )
  assert.throws(() => assemble([free], [old]), /缺少必需组件/)
  assert.deepEqual(assemble([locked], [old, older])[1], old.skill)
  assert.deepEqual(assemble([locked], [old, a])[1], a.skill)
  const copy = source('c/provider@0.1.0', provider, true)
  assert.throws(() => assemble([locked], [old, copy]), /catalogIds/)
})

test('a pinned lookup opens only the matching release from historical metadata', () => {
  const legacy = source('old/provider@0.1.0', provider, true)
  delete legacy.entry.componentSha256
  const match = source('other/provider@0.2.0', provider, true)
  const read: string[] = []
  const resolve = dependencyResolver(new Map(), [legacy.entry, match.entry], id => {
    read.push(id)
    return match.skill
  })
  assert.equal(resolve(pin), match.skill)
  assert.deepEqual(read, [match.entry.id])
})

test('incompatible harnesses are distinguished from missing providers and pins are never relaxed', () => {
  const codex = source('c/provider@1.0.0', { ...provider, runtime: { harness: 'codex' } })
  const mcp = source('m/provider@1.0.0', { ...provider, kind: 'mcp', runtime: { harness: 'codex' } })
  const pi = source('d/provider@1.0.0', { ...provider, runtime: { harness: 'pi' } })
  const pinned = part('client', { requires: [{ ...edge, sha256: componentDigest(codex.skill) }] })
  assert.throws(() => assemble([free], []), /缺少必需组件 provider/)
  for (const item of [codex, mcp]) assert.throws(() => assemble([free], [item]), /provider.*Codex.*pi/)
  assert.throws(() => assemble([free], [pi], [], 'codex'), /provider.*Pi.*codex/)
  assert.throws(() => assemble([pinned], [codex, pi]), /provider.*Codex.*pi/)
  assert.deepEqual(assemble([free], [codex, pi])[1], pi.skill)
  const open = source('e/provider@1.0.0', { ...provider, runtime: { harness: 'opencode' } })
  assert.deepEqual(assemble([free], [codex, pi, open], [], 'opencode')[1], open.skill)
  assert.throws(() => assemble([free], [open], [], 'codex'), /provider.*OpenCode.*codex/)
  assert.throws(() => assemble([free], [pi], [], 'opencode'), /provider.*Pi.*opencode/)
  assert.throws(() => assemble([pinned], [pi, codex], [], 'opencode'), /provider 需要 Codex，当前底座是 opencode/)
})

test('portable MCP pins travel across all harnesses without matching explicit Codex locks', () => {
  const service = {
    ...provider, kind: 'mcp' as const, entry: 'scripts/server.py', files: { 'scripts/server.py': 'pass' },
  }
  const portable = source('m/provider@1.1.0', service)
  const codex = source('m/provider@1.0.0', { ...service, runtime: { harness: 'codex' } }, true)
  const bound = part('bound', { requires: [{ ...edge, sha256: componentDigest(codex.skill) }] })
  const entries = [portable, codex]
  assert.deepEqual(assemble([bound], entries, [], 'codex')[1], codex.skill)
  for (const harness of ['codex', 'pi', 'opencode'] as const) {
    const [consumer, selected] = assemble([free], entries, [], harness)
    assert.deepEqual(selected, portable.skill)
    assert.equal(consumer.requires?.[0].sha256, componentDigest(service))
    if (harness !== 'codex') assert.throws(() => assemble([bound], entries, [], harness), /需要 Codex/)
  }
})

test('the proposal tool can explain a hidden incompatible dependency without loading its contents', async () => {
  const codex = source('c/provider@1.0.0', { ...provider, runtime: { harness: 'codex' } })
  const writer = designTool({
    model: { model: 'test', apiKey: 'offline-test', baseUrl: 'https://example.invalid' },
    harness: 'pi',
    previous: [],
    examples: [],
    catalog: [codex.entry],
  })
  assert.ok(!JSON.stringify(writer.parameters).includes(codex.entry.id))
  const draft = {
    name: 'consumer',
    description: 'Compare records.',
    body: 'Process records with the shared provider.',
    summary: 'Use the provider.',
    requires: [edge],
  }
  await assert.rejects(
    writer.parse({ reason: 'Process records.', author: [draft] }),
    /consumer.*provider.*Codex.*pi/,
  )
})
