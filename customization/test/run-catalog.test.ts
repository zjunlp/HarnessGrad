import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import type { Run, Skill } from '../contract.ts'
import { catalog, readSkill } from '../src/catalog.ts'
import { componentDigest } from '../src/components.ts'
import { makeVariant } from '../src/contrast.ts'
import { designTool } from '../src/designer.ts'
import { detectDependencies } from '../src/import-dependencies.ts'
import { checkScripts } from '../src/designer-scripts.ts'
import { deliveryGroup, packageChoices, pluginPlan } from '../src/plugins.ts'
import { pluginInventory } from '../src/plugin-inventory.ts'
import { knowledgeStore, closeKnowledge } from '../src/knowledge-store.ts'
import { Records } from '../src/records.ts'
import { RunCatalog } from '../src/run-catalog.ts'

const reason = 'Use a reusable format.'
const plugin = { id: 'format', name: 'Format', version: '1.0.0', format: 'native' as const }
const model = { model: 'fixture', apiKey: 'offline-example', baseUrl: 'https://example.invalid' }
const draft = { name: 'format-rule', description: reason, body: 'Follow the format.', summary: reason }

function remote(name: string, source = 'one') {
  const catalogGroup = 'remote-' + source
  const id = catalogGroup + '/' + name + '@1.0.0'
  return {
    name,
    summary: 'Format a record.',
    markdown: '---\nname: ' + name + '\ndescription: Format a record.\n---\nKeep the record order.\n',
    files: { LICENSE: 'Example fixture' },
    plugin,
    pluginGroup: deliveryGroup({ id, catalogGroup, plugin }),
    origin: { id, version: '1.0.0', license: 'MIT' },
  }
}

function session(runCatalog: RunCatalog, checkReading?: (skill: Skill) => void) {
  const input = { model, runCatalog, previous: [] as Skill[], examples: [], checkReading }
  return { input, ...designTool(input) }
}

test('a run freezes the initial allowlist and atomically adds private copies of checked releases', (t) => {
  const previous = process.env.HG_CUSTOMIZATION_CATALOG_DIR
  process.env.HG_CUSTOMIZATION_CATALOG_DIR = join(import.meta.dirname, '../examples/catalog')
  t.after(() => {
    if (previous === undefined) delete process.env.HG_CUSTOMIZATION_CATALOG_DIR
    else process.env.HG_CUSTOMIZATION_CATALOG_DIR = previous
  })
  const snapshot = catalog()
  const local = snapshot[0].id
  const run = new RunCatalog(snapshot, 'project', 'codex')
  const other = new RunCatalog([], 'project', 'codex')
  snapshot.length = 0
  assert.deepEqual(run.read(local), readSkill(local))
  assert.throws(() => other.read(local), /目录/)
  const record = remote('record')
  const id = record.origin.id
  const spoofed = { ...record, origin: { ...record.origin, id: local } }
  assert.throws(() => run.add([record, spoofed]), /冲突/)
  assert.throws(() => run.read(id), /目录/)
  assert.throws(() => run.add([{ ...record, origin: undefined }]), /来源/)
  run.add([record])
  run.add([structuredClone(record)])
  assert.throws(() => run.add([{ ...record, origin: { ...record.origin, license: 'Unknown' } }]), /冲突/)
  const rows = run.entries().filter((entry) => entry.id === id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].componentSha256, componentDigest(record))
  assert.doesNotMatch(JSON.stringify(rows), /Example fixture|Keep the record order/)
  rows[0].plugin!.name = 'Changed'
  record.files.LICENSE = 'Changed'
  run.read(id).files!.LICENSE = 'Changed'
  assert.deepEqual(run.read(id), remote('record'))
  assert.deepEqual(run.entries().find((entry) => entry.id === id)?.plugin, plugin)
  assert.throws(() => other.read(id), /目录/)
})

test('failed persistence exposes none of the new components, and a retry publishes the batch once', () => {
  const run = new RunCatalog([], 'project', 'codex')
  const prior = remote('prior')
  const one = remote('first')
  const two = remote('second')
  run.add([prior])
  const snapshot = run.entries()
  const batch = [prior, one, two, one]
  assert.throws(
    () =>
      run.add(batch, (pending) => {
        assert.deepEqual(pending, [one, two])
        assert.deepEqual(run.entries(), snapshot)
        throw new Error('write failed')
      }),
    /write failed/,
  )
  assert.deepEqual(run.entries(), snapshot)
  for (const { origin } of [one, two]) {
    assert.equal(run.isStaged(origin.id), false)
    assert.throws(() => run.read(origin.id), /目录/)
  }
  let saved: Skill[] = []
  run.add(batch, (pending) => {
    saved = pending
  })
  assert.deepEqual(saved, [one, two])
  saved[0].files!.LICENSE = 'Changed'
  assert.deepEqual(run.read(one.origin.id), one)
  assert.deepEqual(run.read(two.origin.id), two)
  run.add([{ ...one, runtime: undefined }], () => assert.fail('Already persisted'))
})

function fixtureRun(): Run {
  return {
    id: 'one',
    stage: 'paused',
    title: 'Format',
    goal: reason,
    mode: 'offline',
    createdAt: 1,
    updatedAt: 1,
    planner: 'fixture',
    actor: 'fixture',
    harness: 'codex',
    harnessVersion: 'fixture',
    activities: [],
  }
}

test('a stored ID is immutable within its run, including across a crash before recording its receipt', (t) => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const run = fixtureRun()
  const other = { ...run, id: 'two' }
  records.put(run)
  records.put(other)
  const load = (record: Run, { origin, name }: ReturnType<typeof remote>) => {
    const listing = { provider: 'github' as const, id: origin.id, url: 'https://example.invalid' }
    const candidate = {
      id: name,
      name,
      description: reason,
      source: { kind: 'metadata' as const },
      listing,
      listings: [listing],
    }
    return records.loadedComponents({
      ...record,
      discoveries: [{ catalogId: origin.id, version: origin.version, subdir: name, candidate }],
    })
  }
  const first = remote('first')
  const second = remote('second')
  const persist = (items: Skill[]) => records.storeComponents(run.id, items)
  persist([first])
  // Identical snapshots can replay in any key order.
  const { origin, ...fields } = first
  persist([first, { origin, ...fields }])
  const catalog = new RunCatalog([], run.id, 'codex')
  catalog.add(records.loadedComponents(run))
  assert.deepEqual(catalog.entries(), [])
  const changed = { ...first, markdown: first.markdown + 'Changed.' }
  const metadata = { ...first, origin: { ...origin, license: 'Different' } }
  for (const conflict of [changed, metadata]) {
    assert.throws(() => catalog.add([second, conflict], persist), /相同 ID/)
    assert.deepEqual(catalog.entries(), [])
    assert.throws(() => load(run, second), /缺失/)
    assert.deepEqual(load(run, first), [first])
  }
  catalog.add([first, second], persist)
  assert.deepEqual(load(run, second), [second])
  records.storeComponents(other.id, [changed])
  assert.deepEqual(load(other, first), [changed])
  assert.deepEqual(load(run, first), [first])
})

test('a tool created against an empty snapshot accepts new IDs, groups, dependencies, retention and derivation', async () => {
  const run = new RunCatalog([], 'project', 'codex')
  const writer = session(run)
  const schema = JSON.parse(JSON.stringify(writer.parameters))
  for (const key of ['catalogIds', 'pluginIds']) {
    assert.deepEqual(schema.properties[key].items, { type: 'string' })
    assert.equal(schema.properties[key].maxItems, undefined)
  }
  const table = remote('table')
  const rule = { ...remote('rule'), requires: [{ name: table.name }] }
  const id = rule.origin.id
  await assert.rejects(writer.parse({ reason, catalogIds: [id] }), /目录/)
  run.add([rule, table])
  const direct = await writer.parse({ reason, catalogIds: [id] })
  assert.deepEqual(direct.skills[0].requires, [{ name: table.name, sha256: componentDigest(table) }])
  assert.deepEqual(direct.skills[1], table)
  const [key] = packageChoices(run.entries()).keys()
  assert.deepEqual((await writer.parse({ reason, pluginIds: [key] })).skills, direct.skills)
  const derived = await writer.parse({ reason, author: [{ ...draft, deriveFrom: id }] })
  assert.deepEqual(derived.skills[0].derivedFrom, rule.origin)
  assert.deepEqual(derived.skills[0].files, rule.files)
  assert.deepEqual(derived.skills[1], table)
  const independent = await writer.parse({ reason, author: [{ ...draft, name: rule.name }] })
  assert.equal(independent.skills[0].origin, undefined)
  assert.deepEqual(run.read(id), rule)
  for (const contender of [
    { author: [{ ...draft, name: table.name }] },
    { author: [{ ...draft, name: table.name, deriveFrom: id, requires: [] }] },
  ]) await assert.rejects(writer.parse({ reason, catalogIds: [id], ...contender }), /未锁定依赖/)
  writer.input.previous = direct.skills
  const kept = await writer.parse({ reason, retain: [rule.name] })
  assert.deepEqual(kept.skills, direct.skills)
  assert.deepEqual(run.read(id).requires, [{ name: table.name }])
})

test('matching plugin labels stay separate across snapshots and a same-name dependency needs a choice', async () => {
  const run = new RunCatalog([], 'project', 'pi')
  const writer = session(run)
  const one = remote('table')
  const two = { ...remote('table', 'two'), markdown: one.markdown + 'Another layout.\n' }
  run.add([one])
  const [key] = packageChoices(run.entries()).keys()
  run.add([two])
  assert.equal(packageChoices(run.entries()).size, 2)
  assert.deepEqual((await writer.parse({ reason, pluginIds: [key] })).skills, [one])
  const choose = (sha256?: string) =>
    writer.parse({ reason, author: [{ ...draft, requires: [{ name: one.name, sha256 }] }] })
  await assert.rejects(choose(), /catalogIds.*remote-one.*remote-two/)
  assert.deepEqual((await choose(componentDigest(two))).skills[1], two)
  const variant = { replace: [{ name: one.name, catalogId: two.origin.id }] }
  assert.deepEqual(makeVariant([one], variant, 'pi', 'project', run.read).skills, [two])
  const other = new RunCatalog([], 'project', 'pi')
  assert.throws(() => makeVariant([one], variant, 'pi', 'project', other.read), /目录/)
})

test('a retained release cannot inherit the plugin group of a different release', async () => {
  const catalog = new RunCatalog([], 'project', 'pi')
  catalog.add([remote('layout'), remote('summary', 'two')])
  const pluginIds = [...packageChoices(catalog.entries()).keys()]
  const { skills } = await session(catalog).parse({ reason, pluginIds })
  assert.equal(pluginPlan(skills, 'pi').length, 2)
  assert.deepEqual(skills, [remote('layout'), remote('summary', 'two')])
  const writer = session(catalog)
  writer.input.previous = [{ ...skills[0], pluginGroup: skills[1].pluginGroup }]
  await assert.rejects(writer.parse({ reason, retain: ['layout'] }), /来源分组/)
})

test('the common inventory exposes authorized method metadata without granting install rights', async (t) => {
  const env = process.env
  process.env = { ...env }
  delete process.env.HG_CUSTOMIZATION_DIR
  const records = new Records(':memory:')
  t.after(() => {
    closeKnowledge(records)
    records.close()
    process.env = env
  })
  const run = { ...fixtureRun(), id: 'private-run', projectId: 'private-project' }
  records.put(run)
  const store = knowledgeStore(records)
  const text = { title: 'Check dependencies', body: 'Check the members first.', basis: 'Fixture notes.' }
  const method = store.change(run, { kind: 'method', text }, 'user')
  const script = store.change(run, { kind: 'method', text: { ...text, title: 'Prepare', script: 'print(9)' } }, 'user')
  store.change(run, { kind: 'experience', text: { ...text, title: 'Experience' } }, 'user')
  const catalog = new RunCatalog([], run.projectId, 'codex')
  const standalone = { ...remote('standalone'), plugin: undefined, pluginGroup: undefined }
  catalog.add([standalone])
  const choices = () => pluginInventory(catalog.entries(), store.catalog(run), catalog.harness)
  const rows = choices()
  assert.equal(rows.length, 3)
  assert.doesNotMatch(JSON.stringify(rows), /private-project|private-run|print\(9\)|Fixture notes|Experience|Check the members/)
  const choice = rows.find((item) => item.plugin.id === method.id)!
  assert.equal(choice.purpose, 'method')
  assert.equal(choice.select, 'apply_method')
  assert.equal(choice.components[0].available, true)
  assert.equal(choice.components[0].version, method.version)
  const untested = rows.find((item) => item.plugin.id === script.id)?.components[0]
  assert.equal(untested?.available, true)
  assert.ok(untested && 'test' in untested && untested.test === 'untested')
  store.control(run, script.id, script.version, 'authorize', false)
  assert.equal(choices().find((item) => item.plugin.id === script.id)?.components[0].available, false)
  const writer = session(catalog)
  await assert.rejects(writer.parse({ reason, pluginIds: [choice.id] }), /插件版本/)
  await assert.rejects(writer.parse({ reason, catalogIds: [method.id] }), /目录/)
  const entry = rows.find((item) => item.purpose === 'target')!
  assert.equal(entry.select, 'catalogIds')
  assert.equal(entry.components[0].id, standalone.origin.id)
  const selected = await writer.parse({ reason, catalogIds: [entry.id] })
  assert.deepEqual(selected.skills.map((skill) => skill.name), [standalone.name])
  store.control(run, method.id, method.version, 'review', false)
  assert.ok(!choices().some((item) => item.plugin.id === method.id))
  assert.deepEqual(pluginInventory([], store.catalog(run).map((item) => ({ ...item, effectiveness: undefined })), 'pi'), [])
})

test('a group token binds its reviewed members even across incremental imports of one upstream version', async () => {
  const catalog = new RunCatalog([], 'project', 'codex')
  const writer = session(catalog)
  const table = remote('table')
  const rule = remote('rule')
  catalog.add([table])
  const [before] = pluginInventory(catalog.entries(), [], catalog.harness)
  assert.equal(before.select, 'pluginIds')
  catalog.add([rule])
  const [after] = pluginInventory(catalog.entries(), [], catalog.harness)
  assert.notEqual(before.id, after.id)
  await assert.rejects(writer.parse({ reason, pluginIds: [before.id] }), /成员已变化/)
  assert.deepEqual((await writer.parse({ reason, pluginIds: [after.id] })).skills, [table, rule])
  assert.deepEqual((await writer.parse({ reason, catalogIds: [table.origin.id] })).skills, [table])
  const other = new RunCatalog([], 'project', 'codex')
  other.add([table, { ...rule, markdown: rule.markdown + 'Different.' }])
  await assert.rejects(session(other).parse({ reason, pluginIds: [after.id] }), /成员已变化/)
})

test('a transitive dependency from a different archive cannot silently join a selected package', async () => {
  const catalog = new RunCatalog([], 'project', 'pi')
  const external = remote('data', 'another')
  const helper = { ...remote('helper'), requires: [{ name: external.name }] }
  const report = { ...remote('report'), requires: [{ name: helper.name }] }
  catalog.add([report, helper, external])
  const writer = session(catalog)
  await assert.rejects(writer.parse({ reason, catalogIds: [report.origin.id] }), /helper.*catalogIds.*remote-another/)
  const selected = await writer.parse({ reason, catalogIds: [report.origin.id, external.origin.id] })
  assert.deepEqual(selected.skills[2].requires, [{ name: external.name, sha256: componentDigest(external) }])
  assert.deepEqual(selected.skills[0].requires, [{ name: helper.name, sha256: componentDigest(selected.skills[2]) }])
  writer.input.previous = [external]
  await assert.rejects(writer.parse({ reason, catalogIds: [report.origin.id] }), /helper.*retain.*data/)
  const kept = await writer.parse({ reason, catalogIds: [report.origin.id], retain: [external.name] })
  assert.deepEqual(kept.skills[0], external)
})

test('harness restrictions prevent direct installation but allow an explicitly adapted derivative', async () => {
  const run = new RunCatalog([], 'project', 'pi')
  const writer = session(run)
  const restricted = { ...remote('restricted'), runtime: { harness: 'codex' as const } }
  run.add([remote('common'), restricted])
  const [choice] = pluginInventory(run.entries(), [], run.harness)
  assert.equal(choice.select, 'catalogIds')
  assert.deepEqual(choice.components.map((item) => item.available), [true, false])
  assert.deepEqual((await writer.parse({ reason, catalogIds: [choice.components[0].id] })).skills, [remote('common')])
  const id = restricted.origin.id
  const [key] = packageChoices(run.entries()).keys()
  assert.throws(() => run.read(id), /Codex/)
  await assert.rejects(writer.parse({ reason, pluginIds: [key] }), /不兼容/)
  await assert.rejects(writer.parse({ reason, catalogIds: [id] }), /Codex/)
  await assert.rejects(writer.parse({ reason, author: [{ ...draft, deriveFrom: id }] }), /codex/i)
  const [adapted] = (await writer.parse({ reason, author: [{ ...draft, deriveFrom: id, runtime: { harness: 'pi' } }] })).skills
  assert.equal(adapted.runtime?.harness, 'pi')
  assert.deepEqual(adapted.derivedFrom, restricted.origin)
  await assert.rejects(
    writer.parse({ reason, author: [{ ...draft, requires: [{ name: restricted.name }] }] }),
    /restricted.*Codex/,
  )
})

test('a proposal can combine original files, revise the manifest and drop a feature with its requirements',
  { skip: !(process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN) && 'Requires Bubblewrap' },
  async () => {
    const run = new RunCatalog([], 'project', 'pi')
    const read = new Set<string>()
    const writer = session(run, skill => { if (skill.origin) read.add(skill.origin.id) })
    const main = { ...remote('reader'), files: {
      'scripts/main.py': 'print(42)',
      'scripts/export.py': '# /// script\n# dependencies = ["push"]\n# ///\npass',
      'requirements.txt': 'format == 1\nsettings>=3',
      'requirements-dev.txt': 'format == 9',
    } }
    const data = { ...remote('tables', 'two'), runtime: { harness: 'codex' as const }, files: { 'data/lookup.csv': 'code,rank\nA,1\n' } }
    const source = { ...main, dependencies: detectDependencies(main) }
    run.add([source, data])
    const [direct] = (await writer.parse({ reason, catalogIds: [source.origin.id] })).skills
    assert.deepEqual(direct.dependencies?.packages, ['format==1', 'push', 'settings>=3'])
    const proposal = {
      name: 'offline-reader', summary: 'Retain the local formatter and add the rank table.',
      deriveFrom: source.origin.id,
      remove: ['scripts/export.py'],
      files: { 'lib/lookup.py': 'def match(): return True' },
      copy: [{ catalogId: data.origin.id, path: 'data/lookup.csv', target: 'scripts/assets/lookup.csv' }],
      changes: [
        { path: 'requirements.txt', before: 'settings>=3', after: 'table == 1' },
        { path: 'scripts/assets/lookup.csv', before: 'A,1', after: 'A,2' },
      ],
      runtime: { packages: ['local == 2'] },
    }
    const [edited] = (await writer.parse({ reason, author: [proposal] })).skills
    assert.deepEqual(read, new Set([source.origin.id, data.origin.id]))
    assert.deepEqual(edited.dependencies?.packages, ['format==1', 'table==1'])
    assert.deepEqual(edited.runtime?.packages, ['local==2'])
    assert.equal(edited.files?.['scripts/assets/lookup.csv'], 'code,rank\nA,2\n')
    assert.equal(edited.files?.['lib/lookup.py'], proposal.files['lib/lookup.py'])
    assert.equal(edited.files?.['scripts/export.py'], undefined)
    assert.equal(run.readSource(data.origin.id).files?.['data/lookup.csv'], 'code,rank\nA,1\n')
    const copied = edited.reuse?.find(row => row.origin.id === data.origin.id)?.files[0]
    assert.equal(copied?.path, 'data/lookup.csv')
    assert.equal(copied?.target, 'scripts/assets/lookup.csv')
    assert.equal(copied?.adapted, true)
    writer.input.previous = [edited]
    const [revised] = (await writer.parse({ reason, author: [{
      name: edited.name, summary: 'Use only standard library.', runtime: {}, remove: ['requirements.txt'],
    }] })).skills
    assert.deepEqual(revised.dependencies?.packages ?? [], [])
    assert.equal(revised.runtime?.packages, undefined)
    assert.deepEqual(edited.dependencies?.packages, ['format==1', 'table==1'])
    await assert.rejects(writer.parse({ reason, author: [{
      name: edited.name, summary: 'Missing source', copy: [{ ...proposal.copy[0], path: 'not-available.csv' }],
    }] }), /原件/)
  },
)

test('OpenCode selections allow portable MCP and OpenCode components while rejecting Pi members', async () => {
  const run = new RunCatalog([], 'project', 'opencode')
  const writer = session(run)
  const common = remote('common')
  const open = { ...remote('specific'), runtime: { harness: 'opencode' as const } }
  const pi = { ...remote('pi-only'), runtime: { harness: 'pi' as const } }
  const mcp = {
    ...remote('service'), kind: 'mcp' as const,
    entry: 'scripts/service.py', files: { 'scripts/service.py': 'pass' },
  }
  run.add([common, open, pi, mcp])
  const [choice] = pluginInventory(run.entries(), [], run.harness)
  assert.equal(choice.select, 'catalogIds')
  assert.deepEqual(choice.components.map((item) => item.available), [true, true, false, true])
  const pair = await writer.parse({ reason, catalogIds: [common.origin.id, open.origin.id] })
  assert.deepEqual(pair.skills, [common, open])
  await assert.rejects(writer.parse({ reason, pluginIds: [choice.id] }), /不兼容/)
  await assert.rejects(writer.parse({ reason, catalogIds: [pi.origin.id] }), /需要 Pi/)
  assert.deepEqual(run.read(mcp.origin.id), mcp)
  writer.input.previous = [pi]
  await assert.rejects(writer.parse({ reason, retain: [pi.name] }), /保留/)
  await assert.rejects(writer.parse({ reason, author: [{ ...draft, deriveFrom: pi.name, runtime: {} }] }), /目录/)
})

test(
  'an origin never skips compilation of imported Python, while dependency declarations remain data',
  { skip: !(process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN) && 'Requires Bubblewrap' },
  async () => {
    const files = {
      'scripts/requirements.txt': 'example==1.2.3',
      'scripts/format.py': 'raise RuntimeError("do not execute")',
      'lib/nested/format.py': 'def format(record): return record',
    }
    const incomplete = { ...remote('incomplete'), files }
    const dependencies = detectDependencies(incomplete)
    const good = { ...remote('good'), files, dependencies }
    const bad = { ...remote('bad'), files: { ...files, 'helpers/extra.py': 'if broken' }, dependencies }
    await assert.rejects(checkScripts([bad]), /bad\/helpers\/extra.py 第 1 行/)
    const run = new RunCatalog([], 'project', 'codex')
    const writer = session(run)
    run.add([bad, good, incomplete])
    await assert.rejects(writer.parse({ reason, catalogIds: [incomplete.origin.id] }), /未纳入清单/)
    await assert.rejects(writer.parse({ reason, catalogIds: [bad.origin.id] }), /语法检查/)
    const derived = await writer.parse({ reason, author: [{ ...draft, deriveFrom: good.origin.id }] })
    assert.deepEqual(derived.skills[0].files, files)
    assert.deepEqual(derived.skills[0].dependencies?.packages, ['example==1.2.3'])
    const { 'scripts/requirements.txt': _requirements, ...stdlib } = files
    const service = { ...remote('server'), kind: 'mcp' as const, entry: 'scripts/format.py', files: stdlib }
    const invalid = { ...remote('external'), kind: 'mcp' as const, entry: service.entry, files, dependencies }
    run.add([service, invalid])
    await assert.rejects(writer.parse({ reason, author: [{ ...draft, deriveFrom: invalid.origin.id }] }), /标准库/)
    const inherited = { ...draft, deriveFrom: service.origin.id }
    const copy = await writer.parse({ reason, author: [inherited] })
    assert.deepEqual(copy.skills[0].files, stdlib)
    await assert.rejects(
      writer.parse({ reason, author: [{ ...inherited, entry: 'lib/nested/format.py' }] }),
      /入口/,
    )
    const next = session(new RunCatalog([], 'project', 'codex'))
    next.input.previous = [bad]
    await assert.rejects(next.parse({ reason, retain: [bad.name] }), /语法检查/)
  },
)
