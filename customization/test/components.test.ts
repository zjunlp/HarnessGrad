import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Skill } from '../contract.ts'
import { readSkill } from '../src/catalog.ts'
import { componentLicenseIssue, licenseKey } from '../src/component-license.ts'
import {
  assembleComponents,
  componentDigest,
  sourceComponentDigest,
  validateComponent,
  validateComponents,
  withoutComponent,
} from '../src/components.ts'
import { designTool } from '../src/designer.ts'
import { pluginPlan } from '../src/plugins.ts'
import { receipts } from '../src/registry-manifest.ts'

const root = await mkdtemp(join(tmpdir(), 'hg-components-'))
const prior = {
  HG_CUSTOMIZATION_DIR: process.env.HG_CUSTOMIZATION_DIR,
  HG_CUSTOMIZATION_CATALOG_DIR: process.env.HG_CUSTOMIZATION_CATALOG_DIR,
  HG_CUSTOMIZATION_PROJECT_LIBRARY: process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY,
}
process.env.HG_CUSTOMIZATION_DIR = root
process.env.HG_CUSTOMIZATION_CATALOG_DIR = join(import.meta.dirname, '../examples/catalog')
delete process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
after(async () => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(root, { force: true, recursive: true })
})

const script = 'scripts/sum.py'
test('assembly checks the original license and each installed provider independently', () => {
  const origin = { id: 'p/main', version: '1', licensePending: true as const }
  const original = component('main', { origin, requires: [{ name: 'helper' }] })
  const provider = component('helper')
  const [assembled] = assembleComponents([original, provider])
  assert.notEqual(componentDigest(assembled), componentDigest(original))
  assert.equal(sourceComponentDigest(assembled), componentDigest(original))
  const review = { uses: ['trial' as const, 'self' as const], basis: 'Personal use', at: 1 }
  const records = { componentLicense: (key: string) => key === licenseKey(origin, componentDigest(original)) ? review : undefined }
  assert.equal(componentLicenseIssue([assembled, provider], records, 'self'), undefined)
  assert.match(componentLicenseIssue([assembled, { ...provider, origin }], records, 'self')!, /helper/)
  assert.match(componentLicenseIssue([{ ...assembled, markdown: 'changed' }], records, 'self')!, /main/)
  const [publisherPinned] = assembleComponents([{ ...original, requires: assembled.requires }, provider])
  assert.match(componentLicenseIssue([publisherPinned], records, 'self')!, /main/)
})
function component(name: string, fields: Partial<Skill> = {}): Skill {
  return {
    name,
    summary: 'private draft',
    markdown:
      '---\nname: ' + name + '\ndescription: Sum data\n---\n\nUse ' + script + ' on integer arguments.\n',
    ...fields,
  }
}
function tool(name: string, fields: Partial<Skill> = {}) {
  return component(name, {
    kind: 'tool',
    entry: script,
    files: { [script]: 'import sys\nprint(sum(map(int, sys.argv[1:])))\n' },
    ...fields,
  })
}
const shared = tool('sum')
const required = { name: shared.name }
const buyer = component('buyers', { requires: [required] })
const seller = component('sellers', { requires: [{ ...required, optional: true }] })
const state = (previous: Skill[] = []) => ({
  model: { apiKey: 'synthetic-key', baseUrl: 'https://example.invalid', model: 'test' },
  previous,
  examples: [],
  harness: 'codex' as const,
  projectId: 'test-project',
  signal: AbortSignal.timeout(20_000),
})
const sourceId = 'harnessgrad/ordered-routing@1.0.0'
const draft = {
  name: 'local-routes',
  description: 'Route support requests.',
  body: 'Handle urgent requests first.',
  summary: 'Set local priorities.',
}
const reason = 'Support local routing.'

test('component constraints bind the delivery to its target, independently of the plugin source format', () => {
  const plugin = { id: 'calculation', name: 'Calculation', version: '1.0.0', format: 'codex' as const }
  const item = tool('compute', { plugin, runtime: { harness: 'opencode' } })
  const items = assembleComponents([item])
  const plugins = pluginPlan(items, 'opencode')
  assert.equal(plugins[0].harness, 'opencode')
  assert.equal(plugins[0].plugin.format, 'codex')
  const { name, kind, runtime, entry } = item
  const components = [{ name, kind, runtime, entry, plugin, path: 'skills/' + name, files: ['SKILL.md', script] }]
  assert.equal(receipts(JSON.stringify({ harness: 'opencode', components, plugins })).size, 1)
  assert.equal(receipts(JSON.stringify({ components })).size, 1)
  for (const harness of ['pi', 'codex'] as const) {
    assert.throws(() => pluginPlan(items, harness), /OpenCode/)
    assert.throws(() => receipts(JSON.stringify({ harness, components })), /底座/)
    assert.throws(() => receipts(JSON.stringify({ harness, components, plugins })), /底座/)
    assert.throws(() => assembleComponents([item, component('other', { runtime: { harness } })]), /冲突.*OpenCode/)
  }
  assert.throws(() => receipts(JSON.stringify({ harness: 'unknown', components })), /底座/)
})

test('content identity is deterministic and covers executable inputs, excluding attribution and review text', () => {
  const scripts = { ...shared.files, 'scripts/extra.py': 'pass' }
  const first = { ...shared, files: scripts, runtime: { python: '3' } }
  const second = {
    ...first,
    files: Object.fromEntries(Object.entries(scripts).reverse()),
    origin: { id: 'example/a@1.0', version: '1.0' },
    summary: 'private',
    history: [],
  }
  assert.match(componentDigest(first), /^[a-f0-9]{64}$/)
  assert.equal(componentDigest(first), componentDigest(second))
  for (const change of [
    { entry: 'scripts/extra.py' },
    { runtime: { harness: 'codex' as const } },
    { requires: [required] },
    { markdown: first.markdown + '!' },
    { files: shared.files },
  ])
    assert.notEqual(componentDigest(first), componentDigest({ ...first, ...change }))
})

test('assembly resolves mandatory dependencies once, locks transitively and leaves the originals intact', () => {
  const inner = tool('inner')
  const middle = { ...shared, requires: [{ name: inner.name }] }
  const original = [seller, buyer]
  const originalCopy = structuredClone(original)
  const calls: string[] = []
  const result = assembleComponents(original, 'pi', ({ name }) => {
    calls.push(name)
    return name === middle.name ? middle : inner
  })
  assert.deepEqual(calls, ['sum', 'inner'])
  assert.deepEqual(
    result.map((s) => s.name),
    ['sellers', 'buyers', 'sum', 'inner'],
  )
  assert.deepEqual(original, originalCopy)
  assert.equal(middle.requires[0].name, inner.name)
  assert.equal(Object.hasOwn(middle.requires[0], 'sha256'), false)
  assert.equal(result[2].requires![0].sha256, componentDigest(inner))
  assert.equal(result[0].requires![0].sha256, componentDigest(result[2]))
  assert.equal(result[1].requires![0].sha256, componentDigest(result[2]))
  assert.deepEqual(assembleComponents(result), result)
  const changed = tool('inner', { files: { [script]: 'print(0)' } })
  assert.throws(() => validateComponents([...result.slice(0, -1), changed]), /sum.*inner.*冲突/)
  assert.throws(() => assembleComponents([buyer], 'pi', () => inner), /名称不一致/)
})

test('only declared entry points are shared across components', () => {
  const call = '.agents/skills/sum/scripts/sum.py'
  const consumer = { ...buyer, markdown: buyer.markdown + 'Run python3 ' + call }
  assert.doesNotThrow(() => validateComponents([consumer, shared]))
  assert.throws(() => validateComponents([{ ...consumer, requires: [] }, shared]), /requires/)
  const helper = 'scripts/private.py'
  const provider = { ...shared, files: { ...shared.files, [helper]: 'pass' } }
  const misuse = { ...consumer, markdown: consumer.markdown.replace(call, '.agents/skills/sum/' + helper) }
  assert.throws(() => validateComponents([misuse, provider]), /共享工具入口/)
  assert.throws(
    () =>
      validateComponents([
        component('reader', { files: { 'scripts/read.py': 'path = "' + call + '"' } }),
        shared,
      ]),
    /requires/,
  )
  assert.throws(() => validateComponent({ ...shared, entry: helper }), /入口脚本/)
  assert.throws(() => validateComponent({ ...shared, kind: 'skill' }), /共享工具/)
  assert.throws(() => validateComponent({ ...shared, entry: script, files: { [script]: ' ' } }), /入口脚本/)
})

test('incomplete, conflicting, cyclic and unsupported runtime declarations fail before trial', () => {
  assert.doesNotThrow(() => validateComponent(buyer)) // individually storable
  assert.throws(() => validateComponents([buyer]), /buyers.*必需组件 sum/)
  assert.throws(() => validateComponents([buyer, shared, shared]), /重复/)
  assert.throws(
    () => validateComponents([buyer, tool(shared.name, { requires: [{ name: buyer.name }] })]),
    /循环/,
  )
  for (const requires of [
    [required, required],
    [{ name: buyer.name }],
    [{ ...required, sha256: 'fake' }],
    [{ name: '../sum' }],
    [{ ...required, optional: 1 }],
    [{ ...required, field: 'unknown' }],
    [null],
    null,
  ])
    assert.throws(() => validateComponent({ ...buyer, requires } as Skill), /依赖|requires/)
  const invalid = (runtime: unknown, error: RegExp) =>
    assert.throws(() => validateComponent({ ...shared, runtime } as Skill, 'pi'), error)
  invalid({ harness: 'codex' }, /需要 codex.*pi/)
  invalid({ python: '>=3.9999' }, /Python/)
  invalid({ python: '3.*' }, /Python/)
  invalid({ packages: ['numpy'] }, /准备.*numpy/)
  invalid({ run: 'pip install' }, /运行环境/)
  invalid(null, /运行环境/)
  assert.throws(
    () =>
      validateComponents([
        component('native', { runtime: { harness: 'codex' } }),
        component('pi-only', { runtime: { harness: 'pi' } }),
      ]),
    /底座要求冲突/,
  )
})

test('ablation preserves usable tools unless requested to prune only newly orphaned dependencies', () => {
  const unrelated = tool('standalone')
  const leaf = tool('nested')
  const hub = { ...shared, requires: [{ name: leaf.name }] }
  const all = assembleComponents([buyer, seller, hub, leaf, unrelated])
  const keep = withoutComponent(all, buyer.name)
  assert.deepEqual(keep, all.slice(1))
  assert.deepEqual(withoutComponent(all, buyer.name, 'pi', true), keep)
  assert.deepEqual(withoutComponent(keep, seller.name), all.slice(2))
  assert.deepEqual(withoutComponent(keep, seller.name, 'pi', true), [unrelated])
  assert.throws(() => withoutComponent(all, shared.name), /buyers.*必需组件/)
  assert.throws(() => withoutComponent(all, 'unknown'), /找不到/)
  const missingOptional = withoutComponent(keep, shared.name, 'pi', true)
  assert.deepEqual(missingOptional, [keep[0], unrelated])
  assert.equal(missingOptional[0].requires![0].sha256, componentDigest(keep[1]))
  assert.throws(() => withoutComponent([buyer, shared], buyer.name, 'codex', true), /原版/)
  assert.equal(all.length, 5)
})

test('a named derivative retains catalog attribution, license, previous digests and later edits', async () => {
  const source = readSkill(sourceId)
  const input = state()
  const writer = designTool(input)
  const first = await writer.parse({ reason, author: [{ ...draft, deriveFrom: sourceId }] })
  const derivative = first.skills[0]
  assert.equal(derivative.origin, undefined)
  assert.deepEqual(derivative.derivedFrom, source.origin)
  assert.deepEqual(derivative.files, source.files)
  assert.ok(derivative.files?.LICENSE)
  assert.ok(derivative.files?.['references/decision-table.md'])
  assert.deepEqual(derivative.history, [
    { name: source.name, sha256: componentDigest(source), summary: draft.summary },
  ])
  assert.match(first.changes[0], /派生自 harnessgrad/)
  input.previous = first.skills
  const revised = { ...draft, body: 'When urgency ties, sort by ticket ID.', summary: 'Break ties by ID.' }
  const second = (await writer.parse({ reason, author: [revised] })).skills[0]
  assert.deepEqual(second.derivedFrom, source.origin)
  assert.deepEqual(second.files, source.files)
  assert.deepEqual(second.history, [
    ...derivative.history!,
    {
      name: draft.name,
      sha256: componentDigest(derivative),
      summary: revised.summary,
    },
  ])
  assert.equal(derivative.history!.length, 1)
  assert.deepEqual(readSkill(sourceId), source)
  for (const change of [
    { name: source.name, deriveFrom: sourceId },
    { deriveFrom: 'not-approved' },
    { derivedFrom: source.origin },
    { history: derivative.history },
    { files: { LICENSE: 'replacement' } },
    { deriveFrom: 'harnessgrad/record-extraction@1.0.0' },
  ])
    await assert.rejects(writer.parse({ reason, author: [{ ...draft, ...change }] }))
})

test('proposals resolve only required previous and catalog components, rejecting unavailable or incompatible pins', async () => {
  const source = readSkill(sourceId)
  const previous = component('team-guide')
  const writer = designTool(state([previous]))
  const requires = [{ name: previous.name }, { name: source.name }, { name: 'unavailable', optional: true }]
  const submit = (fields: object) => writer.parse({ reason, author: [{ ...draft, ...fields }] })
  await assert.rejects(submit({ requires }), /catalogIds.*ordered-routing/)
  const proposed = await writer.parse({ reason, catalogIds: [sourceId], author: [{ ...draft, requires }] })
  assert.deepEqual(proposed.skills[0], source)
  assert.deepEqual(proposed.skills[2], previous)
  assert.deepEqual(proposed.skills[1].requires, [
    { ...requires[0], sha256: componentDigest(previous) },
    { ...requires[1], sha256: componentDigest(source) },
    requires[2],
  ])
  await assert.rejects(submit({ requires: [{ name: 'unavailable' }] }), /缺少必需组件/)
  await assert.rejects(submit({ requires: [{ name: previous.name, sha256: '0'.repeat(64) }] }), /冲突/)
  await assert.rejects(submit({ runtime: { harness: 'pi' } }), /需要 pi/)
  const deferred = await submit({ runtime: { packages: ['unavailable'] } })
  assert.deepEqual(deferred.skills[0].runtime?.packages, ['unavailable'])
  assert.throws(() => validateComponent(deferred.skills[0]), /unavailable/)
})

test(
  'an upstream Python tool can be forked and revised, with explicit repinning by its consumer',
  {
    skip:
      process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN
        ? false
        : 'Set HG_CODEX_BIN or HG_BWRAP_BIN for Bubblewrap',
  },
  async () => {
    const input = state()
    const writer = designTool(input)
    const id = 'harnessgrad/ocean-water-level-qc@0.1.0'
    const upstream = readSkill(id)
    const entry = 'scripts/inspect_levels.py'
    const tool = {
      ...draft,
      kind: 'tool',
      entry,
      name: 'inspect-water',
      description: 'Inspect gauge readings.',
      body: 'Inspect a CSV using python3 .agents/skills/inspect-water/' + entry + ' levels.csv',
      summary: 'Share the inspection tool.',
      runtime: { python: '>=3.7' },
    }
    const consumer = {
      ...draft,
      name: 'daily-tides',
      requires: [{ name: tool.name }],
      body: tool.body + ' Report missing values.',
    }
    const first = await writer.parse({ reason, author: [consumer, { ...tool, deriveFrom: id }] })
    const [report, fork] = first.skills
    assert.deepEqual(fork.files, upstream.files)
    assert.deepEqual(fork.derivedFrom, upstream.origin)
    assert.equal(report.requires?.[0].sha256, componentDigest(fork))
    input.previous = first.skills
    const revised = {
      ...tool,
      summary: 'Add a local note.',
      files: { [entry]: upstream.files![entry] + '\n# revision\n' },
    }
    await assert.rejects(writer.parse({ reason, retain: [consumer.name], author: [revised] }), /冲突/)
    const updated = await writer.parse({ reason, author: [consumer, revised] })
    const [repinned, latest] = updated.skills
    assert.ok(latest.files?.LICENSE)
    assert.equal(latest.history?.[1].sha256, componentDigest(fork))
    assert.equal(repinned.requires?.[0].sha256, componentDigest(latest))
    assert.notEqual(report.requires?.[0].sha256, repinned.requires?.[0].sha256)
    assert.deepEqual(readSkill(id), upstream)
  },
)

test(
  'extracting a local script into a shared tool preserves its filename and ignores analysis-only overrides',
  {
    skip:
      process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN
        ? false
        : 'Set HG_CODEX_BIN or HG_BWRAP_BIN for Bubblewrap',
  },
  async (t) => {
    const old = process.env.HG_CUSTOMIZATION_ANALYSIS_PYTHON
    process.env.HG_CUSTOMIZATION_ANALYSIS_PYTHON = '/missing/analysis-interpreter'
    t.after(() => {
      if (old === undefined) delete process.env.HG_CUSTOMIZATION_ANALYSIS_PYTHON
      else process.env.HG_CUSTOMIZATION_ANALYSIS_PYTHON = old
    })
    const local = component(draft.name, { files: shared.files })
    const writer = designTool(state([local]))
    const consumer = {
      ...draft,
      body: 'Run python3 .agents/skills/sum/' + script + '.',
      remove: [script],
      requires: [required],
    }
    const provider = {
      ...draft,
      name: shared.name,
      kind: 'tool',
      entry: script,
      files: shared.files,
      body: 'Run ' + script,
    }
    const revised = await writer.parse({ reason, author: [consumer, provider] })
    assert.match(revised.changes[0], /移除脚本 scripts\/sum.py/)
    assert.equal(revised.skills[0].files, undefined)
    assert.equal(revised.skills[0].requires?.[0].sha256, componentDigest(revised.skills[1]))
    assert.deepEqual(revised.skills[1].files, local.files)
    await assert.rejects(
      writer.parse({ reason, author: [{ ...consumer, requires: [] }, provider] }),
      /requires/,
    )
  },
)
