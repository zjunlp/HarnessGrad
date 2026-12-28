import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { readSkill, searchSkills } from '../src/catalog.ts'
import { componentDigest, validateComponent } from '../src/components.ts'
import { makeVariant } from '../src/contrast.ts'
import { deliverBundle } from '../src/delivery.ts'
import { inspectZip } from '../src/deploy.ts'
import { designTool } from '../src/designer.ts'
import { pluginInventory } from '../src/plugin-inventory.ts'
import { packageChoices, pluginPlan, projectPlugin } from '../src/plugins.ts'
import { Records } from '../src/records.ts'
import { importSkills } from '../src/registry-source.ts'
import { Registry, registryCatalog } from '../src/registry-store.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { Workflow } from '../src/workflow.ts'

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
      { kind: 'local', source, scope: projectId ? 'project' : 'private' },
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

test('missing packages keep the latest release inspectable without promoting an older version', (t) => {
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

  assert.deepEqual(registryCatalog().map((item) => item.id), [latest.id])
  const entries = registryCatalog(undefined, history)
  assert.deepEqual(entries.filter((item) => item.historical).map((item) => item.id), [middle.id, first.id])
  for (const item of [first, latest]) {
    const skill = readSkill(item.id)
    assert.deepEqual(skill.runtime?.packages, ['example-tool'])
    assert.throws(() => validateComponent(skill), /example-tool/)
  }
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

  const visible = JSON.stringify([registryCatalog(), writer.parameters])
  assert.ok(visible.includes(latest.id))
  assert.ok(!visible.includes(old.id) && !visible.includes(old.description))
  const proposal = await writer.parse({ action: 'candidate', ...choose(locked.id) })
  assert.equal(proposal.skills[1].origin?.id, old.id)
})

test('withdrawal invalidates the selected group, inherited dependencies and new variants only', async (t) => {
  const { registry, release } = fixture(t)
  const plugin = projectPlugin('sorting', '1.0.0')
  const old = release('Sort ascending.', { plugin }, 'alpha')
  const latest = release('Sort descending.', { plugin }, 'alpha')
  const report = release('Display the sorted list.', {
    plugin, name: 'report', requires: [{ name: latest.name }],
  }, 'alpha')
  const runCatalog = new RunCatalog(registryCatalog('alpha', history), 'alpha', 'codex')
  const state = { ...input, runCatalog, previous: [] as Skill[] }
  const writer = designTool(state)
  const inventory = () => pluginInventory(runCatalog.entries(), [], 'codex')
  const group = { reason, pluginIds: [inventory()[0].id] }
  const { skills } = await writer.parse({
    ...group, author: [{ name: 'intro', summary: 'Title', description: 'Add a heading', body: 'Print a heading.' }],
  })
  state.previous = skills
  const saved = structuredClone(skills)
  const provider = skills.find(s => s.name === latest.name)!
  const selectPrior = (item: Skill) => designTool({ ...state, previous: [item] }).parse({ reason, retain: [item.name] })
  await assert.rejects(selectPrior({ ...provider, markdown: provider.markdown + 'Changed.' }), /内容不一致/)
  await assert.rejects(selectPrior({ ...provider, pluginGroup: '0'.repeat(64) }), /内容不一致/)
  assert.throws(() => makeVariant(skills, { remove: ['intro'] }, 'codex', 'beta'), /来源/)
  const inherited = { reason, retain: [report.name] }
  assert.equal((await writer.parse(inherited)).skills[1].origin?.id, latest.id)
  const edit = { reason, edit: [{
    from: latest.name, name: 'sort-prices', summary: 'Order prices',
    changes: [{ path: 'SKILL.md', before: 'Sort descending.', after: 'Sort prices descending.' }],
  }] }
  const [derived] = (await writer.parse(edit)).skills
  assert.equal(derived.derivedFrom?.id, latest.id)
  assert.equal(derived.pluginGroup, undefined)
  const reviewed = release(derived.summary, derived, 'alpha')
  const elsewhere = release(derived.summary, derived, 'beta', true)
  assert.equal(registry.change(elsewhere.key, 'published', 'beta'), false)
  assert.ok(registry.change(latest.key, 'withdrawn', 'alpha'))
  assert.deepEqual(inventory()[0].components.map(c => c.id), [old.id, report.id])
  await assert.rejects(writer.parse(group), /list_plugins/)
  await assert.rejects(writer.parse(choose(latest.id)), /目录/)
  await assert.rejects(writer.parse(inherited), /撤回/)
  await assert.rejects(writer.parse(edit), /撤回/)
  await assert.rejects(selectPrior(derived), /撤回/)
  await assert.rejects(writer.parse(choose(reviewed.id)), /目录/)
  const next = await designTool({ ...input, projectId: 'alpha' }).parse(choose(reviewed.id))
  assert.equal(next.skills[0].origin?.id, reviewed.id)
  assert.throws(() => makeVariant(skills, { remove: ['intro'] }, 'codex', 'alpha'), /撤回/)
  assert.deepEqual(makeVariant(skills, { remove: [latest.name, report.name] }, 'codex', 'alpha').skills,
    skills.filter(s => s.name === 'intro'))
  assert.deepEqual(skills, saved)
})

test('same-name releases stay separate through delivery and import', async (t) => {
  const { registry, release } = fixture(t)
  const plugin = projectPlugin('sorting', '1.0.0')
  release('Sort rows.', { plugin })
  release('Sort columns.', { plugin, name: 'columns' })
  const second = release('Summarize.', { plugin, name: 'summary' }, 'alpha')
  const entries = registryCatalog('alpha')
  const runCatalog = new RunCatalog(entries, 'alpha', 'codex')
  const pluginIds = [...packageChoices(entries).keys()]
  assert.equal(pluginIds.length, 2)
  const { skills } = await designTool({ ...input, runCatalog }).parse({ reason, pluginIds })
  const zip = await deliverBundle(skills, 'fixture', t.signal, async () => {}, {})
  const files = unzipSync(zip)
  const text = strFromU8(files['manifest.json'])
  for (const entry of entries) assert.ok(!text.includes(entry.catalogGroup!))
  const manifest = JSON.parse(text)
  assert.equal(manifest.plugins.length, 2)
  assert.deepEqual(manifest.plugins, pluginPlan(skills, 'codex'))
  assert.ok(registry.change(second.key, 'withdrawn', 'alpha'))
  assert.deepEqual(pluginPlan(inspectZip(zip).skills, 'codex'), manifest.plugins)

  const archive = { kind: 'zip' as const, source: Buffer.from(zip).toString('base64'), batch: true }
  const imported = await importSkills(archive, '')
  const keys = registry.draft(archive, imported)
  const ids = keys.map(key => {
    assert.ok(registry.change(key, 'published'))
    return registry.get(key)!.entry.id
  })
  const groups = packageChoices(registryCatalog().filter(row => ids.includes(row.id)))
  assert.deepEqual([...groups.values()].map(group => group.length).sort(), [1, 2])

  const rewrite = () => zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)) })
  manifest.components[0].pluginGroup = '0'.repeat(64)
  assert.throws(() => inspectZip(rewrite()), /分组/)
})

test('a fresh reuse checks publication while a locked child and its historical control stay readable', async t => {
  const { registry, release } = fixture(t)
  const entry = release('Sort rows.')
  const skills = [readSkill(entry.id)]
  const zip = await deliverBundle(skills, 'fixture', t.signal, async () => {}, {})
  const records = new Records(':memory:')
  const request = { goal: 'Sort the records.', trial: 'B A', parentId: 'saved' }
  const { goal, trial, parentId } = request
  const actors = { planner: model.model, actor: model.model, mode: 'offline' as const }
  records.put({
    ...actors, id: parentId, goal, title: goal, trial, stage: 'ready', restored: true, skills,
    harness: 'codex', harnessVersion: 'fixture', createdAt: 1, updatedAt: 1, activities: [],
  }, zip)
  const unexpected = async (): Promise<never> => assert.fail('Paused before dispatch')
  const flow = new Workflow({
    planner: model, actor: model,
    status: { ...actors, available: true, example: { goal, trial }, harnesses: [{ id: 'codex', versions: ['fixture'] }] },
  }, records, {
    designTool, grade: unexpected, createTask: unexpected, reviewTask: unexpected,
    designChecks: unexpected, session: unexpected, actors: {},
  })
  try {
    const reuse = { ...request, reuseSkill: true }
    const child = flow.start(reuse)
    assert.equal((await flow.pause(child.id)).stage, 'paused')
    assert.ok(registry.change(entry.key, 'withdrawn'))
    assert.throws(() => flow.start(reuse), /撤回/)
    assert.equal(records.list().length, 2)
    assert.deepEqual(flow.resume(child.id).skills, skills)
    await flow.pause(child.id)
    const control = flow.start({ ...request, baselineId: parentId })
    assert.equal(control.baselineId, parentId)
    await flow.pause(control.id)
    assert.deepEqual(records.get(parentId)?.skills, skills)
    assert.deepEqual(records.archive(parentId), Buffer.from(zip))
  } finally {
    await flow.close()
    records.close()
  }
})
