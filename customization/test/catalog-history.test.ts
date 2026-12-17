import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Skill } from '../contract.ts'
import { readSkill, searchSkills } from '../src/catalog.ts'
import { componentDigest } from '../src/components.ts'
import { design, designTool } from '../src/designer.ts'
import { packageChoices, projectPlugin } from '../src/plugins.ts'
import { Registry, registryCatalog } from '../src/registry-store.ts'

const history = { includeHistory: true }
const model = { model: 'test', apiKey: 'synthetic-key', baseUrl: 'https://example.invalid' }
const input = { model, previous: [], examples: [] }
const reason = 'Check a reviewed revision.'
const choose = (id: string) => ({ reason, catalogIds: [id] })

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-catalog-history-'))
  const saved = process.env
  process.env = {
    ...saved,
    HG_CUSTOMIZATION_DIR: join(root, 'home'),
    HG_CUSTOMIZATION_PROJECT_LIBRARY: join(root, 'shared'),
  }
  delete process.env.HG_CUSTOMIZATION_CATALOG_DIR
  delete process.env.HG_CUSTOMIZATION_SKILL_PACKAGES
  const registry = new Registry()
  t.after(() => {
    registry.close()
    process.env = saved
    rmSync(root, { recursive: true, force: true })
  })

  function release(summary: string, fields: Partial<Skill> = {}, projectId?: string, draft = false) {
    const name = fields.name ?? 'order-records'
    const skill = {
      name,
      summary,
      markdown: '---\nname: ' + name + '\ndescription: Sort records\n---\n\n' + summary + '\n',
      ...fields,
    }
    const source = 'synthetic'
    const [key] = registry.draft(
      { kind: 'run', source, scope: projectId ? 'project' : 'private' },
      [{ source, skill, componentSha256: componentDigest(skill) }],
      projectId,
    )
    if (!draft) assert.equal(registry.change(key, 'published', projectId), true)
    return registry.get(key, projectId)!.entry
  }
  return { registry, release, root }
}

test('only explicit catalog history exposes superseded releases in the same project', (t) => {
  const { registry, release } = fixture(t)
  const local = release('Private version.')
  const old = release('Original order.', {}, 'alpha')
  const current = release('Reverse order.', {}, 'alpha')
  const draft = release('Undecided.', {}, 'alpha', true)
  release('Different project.', {}, 'beta')
  const ids = (includeHistory = false) =>
    searchSkills(old.name, 'alpha', { includeHistory })
      .filter((entry) => entry.name === old.name)
      .map((entry) => entry.id)

  assert.deepEqual(ids(), [local.id, current.id])
  assert.deepEqual(ids(true), [local.id, current.id, old.id])
  assert.deepEqual(registryCatalog(undefined, history).map((entry) => entry.id), [local.id])
  assert.equal(searchSkills(old.id, 'alpha', history)[0].id, old.id)
  const entries = registryCatalog('alpha', history)
  assert.deepEqual(entries.filter((entry) => entry.historical).map((entry) => entry.id), [old.id])
  assert.ok(!JSON.stringify(entries).includes('Different project.'))
  assert.throws(() => readSkill(draft.id, 'alpha'))
  assert.throws(() => readSkill(old.id, 'beta'))
  assert.equal(registry.change(current.key, 'withdrawn', 'alpha'), true)
  assert.deepEqual(ids(true), [local.id, old.id])
  assert.deepEqual(registryCatalog('alpha', history), registryCatalog('alpha'))
})

test('blocked releases are hidden without silently promoting older versions', (t) => {
  const { root, release } = fixture(t)
  const packages = join(root, 'packages')
  const info = join(packages, 'example_tool-1.dist-info')
  mkdirSync(info, { recursive: true })
  writeFileSync(join(info, 'METADATA'), 'Name: example-tool\nVersion: 1\n')
  writeFileSync(join(packages, 'example_tool.py'), 'raise RuntimeError("never execute")')
  process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = packages
  const needsPackage = { runtime: { packages: ['example-tool'] } }
  const first = release('Old tool.', needsPackage)
  const middle = release('No packages.')
  const latest = release('New tool.', needsPackage)
  delete process.env.HG_CUSTOMIZATION_SKILL_PACKAGES

  assert.deepEqual(registryCatalog(), [])
  const entries = registryCatalog(undefined, history)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].id, middle.id)
  assert.equal(entries[0].historical, true)
  for (const item of [first, latest]) assert.throws(() => readSkill(item.id), /example-tool/)
})

test('exact IDs obey the session snapshot and a republished plugin keeps its current group', async (t) => {
  const { registry, release } = fixture(t)
  const plugin = projectPlugin('sorting', '1.0.0')
  const old = release('Old instructions.', { plugin, runtime: { harness: 'codex' } })
  const latest = release('New instructions.', { plugin })
  const writer = designTool(input)
  const [group] = packageChoices(registryCatalog()).keys()
  assert.ok(!JSON.stringify(writer.parameters).includes(old.id))
  assert.equal((await writer.parse({ reason, pluginIds: [group] })).skills[0].origin?.id, latest.id)
  const selected = await writer.parse(choose(old.id))
  assert.deepEqual(selected.skills, [readSkill(old.id)])
  assert.ok(!('historical' in selected.skills[0].origin!))
  await assert.rejects(designTool({ ...input, harness: 'pi' }).parse(choose(old.id)), /Codex/)
  await assert.rejects(designTool({ ...input, catalog: registryCatalog() }).parse(choose(old.id)), /目录/)

  const future = release('Published later.', { plugin })
  await assert.rejects(writer.parse(choose(future.id)), /目录/)
  assert.equal(registry.change(old.key, 'withdrawn'), true)
  await assert.rejects(writer.parse(choose(old.id)), /目录/)
})

test('dependency pins resolve history and name-only imports require an explicit source selection', async (t) => {
  const { release } = fixture(t)
  const old = release('Old sorting algorithm.')
  const latest = release('New sorting algorithm.')
  const edge = { name: old.name }
  const locked = release('Pinned report.', {
    name: 'pinned-report',
    requires: [{ ...edge, sha256: old.componentSha256 }],
  })
  const current = release('Current report.', { name: 'current-report', requires: [edge] })
  const writer = designTool(input)
  await assert.rejects(writer.parse(choose(current.id)), /catalogIds/)
  const selected = await writer.parse({ reason, catalogIds: [current.id, latest.id] })
  assert.equal(selected.skills[1].origin?.id, latest.id)
  assert.equal(selected.skills[0].requires?.[0].sha256, latest.componentSha256)
  assert.equal((await writer.parse(choose(locked.id))).skills[1].origin?.id, old.id)

  const proposal = await design(
    {
      model,
      signal: new AbortController().signal,
      goal: 'Sort records.',
      check: { label: 'Sort', purpose: 'Check order', prompt: 'B A', expected: 'A B', match: 'exact' },
      original: { output: 'B A', skillRead: null, durationMs: 1 },
      verdict: { status: 'fail', reason: 'Wrong order.' },
    },
    async ({ context, tool }) => {
      const sent = JSON.stringify([context, tool])
      assert.ok(sent.includes(latest.id))
      assert.ok(!sent.includes(old.id) && !sent.includes(old.description))
      return { action: 'candidate', ...choose(locked.id) }
    },
  )
  assert.equal(proposal.skills[1].origin?.id, old.id)
})
