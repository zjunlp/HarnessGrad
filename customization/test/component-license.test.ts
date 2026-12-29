import { Registry, checkEntrySourcePermission, registryComponentSources } from '../src/registry-store.ts'
import { tempDir } from './workflow-fixture.ts'
import { packageFixture } from './native-fixture.ts'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import type { Run, Skill } from '../contract.ts'
import { authorComponent, type Draft } from '../src/designer-components.ts'
import { componentLicenseIssue, importLicense } from '../src/component-license.ts'
import { originalIndex } from '../src/component-originals.ts'
import { canRunIsolatedUse, canSelfDownload, canShareOrRelease } from '../src/controls.ts'
import { exportSkill } from '../src/delivery.ts'
import { importSkills } from '../src/registry-source.ts'
import { Records } from '../src/records.ts'
import { registerRegistry } from '../src/registry.ts'
import type { Workflow } from '../src/workflow.ts'
import type { ComponentLicense } from '../src/registry-contract.ts'

function fixture(t: TestContext) {
  const records = new Records(':memory:')
  const app = Fastify()
  registerRegistry(app, { records } as Workflow)
  t.after(async () => { await app.close(); records.close() })
  const source: Skill = {
    name: 'table', summary: 'Prepare a table',
    markdown: '---\nname: table\ndescription: Prepare a table\n---\nSort by date.\n',
    origin: { id: 'upstream/table', version: '1', licensePending: true },
    files: { LICENSE: 'See the signed license agreement.', 'assets/layout.txt': 'sample' },
  }
  const run = { id: 'review', stage: 'planning', goal: 'Prepare tables', skills: [source] } as Run
  records.put(run)
  const url = () => '/api/customization/component-license?runId=review&name=' + run.skills![0].name
  const get = async () => {
    const res = await app.inject(url())
    assert.equal(res.statusCode, 200, res.body)
    return res.json() as ComponentLicense
  }
  const review = (target: string, changes: object = {}) => app.inject({
    method: 'POST', url: url(), payload: { target, uses: ['trial', 'self'], ...changes },
  })
  function select(skill: Skill) {
    run.skills = [skill]
    records.put(run)
  }
  function edit(input: Partial<Draft>, original = source) {
    const base = run.skills![0]
    const draft = { name: 'local', summary: 'Local table', ...input }
    const result = authorComponent(draft, new Map([[base.name, base]]), () => source,
      ({ path }) => originalIndex(original).read(path))
    select(result)
    return result
  }
  return { records, source, run, get, review, edit, select }
}

test('one upstream grant covers unchanged files, and only explicitly covered uses of later adaptations', async t => {
  const { source, run, records, get, review, edit } = fixture(t)
  const { target } = await get()
  assert.equal((await review(target)).statusCode, 200)
  edit({ deriveFrom: source.origin!.id, files: { 'references/help.md': 'An independent note' } })
  assert.ok(canSelfDownload(run, records).allowed)
  assert.equal((await get()).target, target)
  edit({ changes: [{ path: 'SKILL.md', before: 'date', after: 'category' }] })
  assert.ok(canRunIsolatedUse(run, records).allowed)
  assert.equal(canSelfDownload(run, records).allowed, false)
  assert.ok((await get()).files?.find(file => file.target === 'SKILL.md')?.adapted)
  assert.equal((await review(target, { adaptationUses: ['public'] })).statusCode, 409)
  const conditions = 'Retain attribution'
  assert.equal((await review(target, { uses: ['trial', 'self', 'project'], adaptationUses: ['self'], conditions })).statusCode, 200)
  edit({ body: 'Group by category and date.' })
  assert.equal((await get()).review?.conditions, conditions)
  assert.ok(canSelfDownload(run, records).allowed)
  assert.equal(canShareOrRelease(run, records, 'project').allowed, false)
  assert.equal((await review(target, { uses: [] })).statusCode, 200)
  assert.equal(canRunIsolatedUse(run, records).allowed, false)
})

test('copied resources retain independent terms and stop restricting a candidate once removed', async t => {
  const { source, select, run, records, get, review, edit } = fixture(t)
  source.files = { ...source.files, 'theme/LICENSE': 'Separate terms for theme files.', 'theme/style.txt': 'blue' }
  select(source)
  const { target, additionalSources } = await get()
  await review(target)
  const composed = edit({ deriveFrom: source.origin!.id, remove: ['theme/style.txt'],
    copy: [{ catalogId: source.origin!.id, path: 'theme/style.txt', target: 'assets/style.txt' }] })
  const [theme] = (await get()).additionalSources!
  assert.notEqual(theme.target, target)
  assert.equal(theme.target, additionalSources![0].target)
  assert.equal(theme.notices['theme/LICENSE'], source.files['theme/LICENSE'])
  assert.deepEqual(theme.allowedUses, ['trial'])
  assert.equal(canSelfDownload(run, records).allowed, false)
  assert.equal((await review(theme.target)).statusCode, 200)
  assert.ok(canSelfDownload(run, records).allowed)
  const archive = exportSkill(composed)
  const [restored] = await importSkills({ kind: 'zip', source: 'fixture' }, '', archive)
  assert.deepEqual(restored.skill.reuse, composed.reuse)
  assert.equal(componentLicenseIssue([restored.skill], records, 'self'), undefined)
  await review(theme.target, { uses: [] })
  assert.equal(canRunIsolatedUse(run, records).allowed, false)
  edit({ remove: ['assets/style.txt'] })
  assert.ok(canSelfDownload(run, records).allowed)
  assert.equal((await get()).additionalSources, undefined)
})

test('a local component can reuse files from several publishers without bundling a grant for either', async t => {
  const { source, run, records, get, review, select } = fixture(t)
  const other: Skill = { ...source, origin: { ...source.origin!, id: 'other/layout' } }
  const catalog = new Map([source, other].map(skill => [skill.origin!.id, skill]))
  const local = authorComponent({
    name: 'local', summary: 'Combine layouts', description: 'Two layouts', body: 'Use both layouts.',
    copy: [source, other].map((skill, n) =>
      ({ catalogId: skill.origin!.id, path: 'assets/layout.txt', target: 'assets/layout-' + n + '.txt' })),
  }, new Map(), id => catalog.get(id)!, ({ catalogId, path }) => originalIndex(catalog.get(catalogId)!).read(path))
  select(local)
  const { target, additionalSources } = await get()
  assert.ok(canRunIsolatedUse(run, records).allowed)
  await review(target)
  assert.deepEqual((await get()).componentUses, ['trial'])
  await review(additionalSources![0].target)
  assert.ok(canSelfDownload(run, records).allowed)
  const archive = exportSkill(local)
  const [item] = await importSkills({ kind: 'zip', source: 'reloaded' }, '', archive)
  assert.deepEqual(item.skill.reuse, local.reuse)
  assert.ok(componentLicenseIssue([item.skill], undefined, 'self'))
})

test('a declared prohibition on adaptation coexists with a restriction on redistribution', async t => {
  const { source, run, records, get, review, edit, select } = fixture(t)
  source.markdown = source.markdown.replace('name: table', 'name: table\nlicense: No-Derivatives')
  Object.assign(source.origin!, importLicense({ skill: source, license: 'No-Redistribution' }, true))
  select(source)
  const { target, adaptationRestricted, restrictedUses } = await get()
  assert.ok(adaptationRestricted)
  assert.deepEqual(restrictedUses, ['project', 'public'])
  assert.equal((await review(target, { adaptationUses: ['self'] })).statusCode, 409)
  assert.equal((await review(target)).statusCode, 200)
  assert.ok(canSelfDownload(run, records).allowed)
  edit({ deriveFrom: source.origin!.id, body: 'Changed instructions.' })
  assert.equal(canRunIsolatedUse(run, records).allowed, false)
})

test('publishing the chosen local composition keeps its reviewed upstream scope, including revocation', async t => {
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_DIR: tempDir(t) }
  delete process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
  t.after(() => { process.env = env })
  const { source, run, records, get, review, edit } = fixture(t)
  const target = (await get()).target
  await review(target, { adaptationUses: ['self'] })
  const chosen = edit({ deriveFrom: source.origin!.id, body: 'Adapted table handling.' })
  const bytes = Buffer.from(exportSkill(chosen))
  run.delivery = packageFixture(bytes)
  run.stage = 'ready'
  records.put(run, bytes)
  const registry = new Registry(records)
  t.after(() => registry.close())
  const input = { source: run.id, kind: 'run' } as const
  const [key] = registry.draft(input, await importSkills(input, '', bytes), run.id, run.id)
  assert.ok(registry.change(key, 'published'))
  const { skill, entry } = registry.get(key)!
  assert.ok(checkEntrySourcePermission(entry, records, 'download').allowed)
  assert.ok(registryComponentSources([skill], run.id, records).length)
  assert.equal(componentLicenseIssue([skill], records, 'self'), undefined)
  await review(target, { uses: [] })
  assert.equal(checkEntrySourcePermission(entry, records, 'download').allowed, false)
})
