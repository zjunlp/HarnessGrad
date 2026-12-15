import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run, Skill } from '../contract.ts'
import { catalog, readSkill } from '../src/catalog.ts'
import { componentDigest } from '../src/components.ts'
import { makeVariant } from '../src/contrast.ts'
import { designTool } from '../src/designer.ts'
import { checkScripts } from '../src/designer-scripts.ts'
import { packageChoices } from '../src/plugins.ts'
import { Records } from '../src/records.ts'
import { RunCatalog } from '../src/run-catalog.ts'

const reason = 'Use a reusable format.'
const plugin = { id: 'format', name: 'Format', version: '1.0.0', format: 'native' as const }
const model = { model: 'fixture', apiKey: 'offline-example', baseUrl: 'https://example.invalid' }
const draft = { name: 'format-rule', description: reason, body: 'Follow the format.', summary: reason }

function remote(name: string, source = 'one') {
  return {
    name,
    summary: 'Format a record.',
    markdown: '---\nname: ' + name + '\ndescription: Format a record.\n---\nKeep the record order.\n',
    files: { LICENSE: 'Example fixture' },
    plugin,
    origin: { id: 'remote-' + source + '/' + name + '@1.0.0', version: '1.0.0', license: 'MIT' },
  }
}

function session(runCatalog: RunCatalog) {
  const input = { model, runCatalog, previous: [] as Skill[], examples: [] }
  return { input, ...designTool(input) }
}

test('a run freezes the initial allowlist and atomically adds private copies of checked releases', (t) => {
  const previous = process.env.HG_CUSTOMIZATION_CATALOG_DIR
  delete process.env.HG_CUSTOMIZATION_CATALOG_DIR
  t.after(() => {
    if (previous !== undefined) process.env.HG_CUSTOMIZATION_CATALOG_DIR = previous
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

test('a stored ID is immutable within its run, including across a crash before recording its receipt', (t) => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const run: Run = {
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
  await assert.rejects(writer.parse({ reason, author: [{ ...draft, name: rule.name }] }), /不能覆盖/)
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

test('incompatible temporary components stay unavailable through every proposal path', async () => {
  const run = new RunCatalog([], 'project', 'pi')
  const writer = session(run)
  const restricted = { ...remote('restricted'), runtime: { harness: 'codex' as const } }
  run.add([remote('common'), restricted])
  const id = restricted.origin.id
  const [key] = packageChoices(run.entries()).keys()
  assert.throws(() => run.read(id), /Codex/)
  await assert.rejects(writer.parse({ reason, pluginIds: [key] }), /不兼容/)
  await assert.rejects(writer.parse({ reason, catalogIds: [id] }), /Codex/)
  await assert.rejects(writer.parse({ reason, author: [{ ...draft, deriveFrom: id }] }), /Codex/)
  await assert.rejects(
    writer.parse({ reason, author: [{ ...draft, requires: [{ name: restricted.name }] }] }),
    /restricted.*Codex/,
  )
})

test('authors cannot supply imported helper paths or scripts dependency manifests', async () => {
  const writer = session(new RunCatalog([], 'project', 'pi'))
  for (const path of [
    'lib/example.py',
    'src/example.py',
    'helpers/nested/example.py',
    'scripts/requirements.txt',
  ])
    await assert.rejects(writer.parse({ reason, author: [{ ...draft, files: { [path]: 'pass' } }] }), /附件/)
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
    const good = { ...remote('good'), files }
    const bad = { ...remote('bad'), files: { ...files, 'helpers/extra.py': 'if broken' } }
    await assert.rejects(checkScripts([bad]), /bad\/helpers\/extra.py 第 1 行/)
    const run = new RunCatalog([], 'project', 'codex')
    const writer = session(run)
    run.add([bad, good])
    await assert.rejects(writer.parse({ reason, catalogIds: [bad.origin.id] }), /语法检查/)
    const derived = await writer.parse({ reason, author: [{ ...draft, deriveFrom: good.origin.id }] })
    assert.deepEqual(derived.skills[0].files, files)
    const service = { ...remote('server'), kind: 'mcp' as const, entry: 'scripts/format.py', files }
    run.add([service])
    const inherited = { ...draft, deriveFrom: service.origin.id }
    const copy = await writer.parse({ reason, author: [inherited] })
    assert.deepEqual(copy.skills[0].files, files)
    await assert.rejects(
      writer.parse({ reason, author: [{ ...inherited, entry: 'lib/nested/format.py' }] }),
      /入口/,
    )
    const next = session(new RunCatalog([], 'project', 'codex'))
    next.input.previous = [bad]
    await assert.rejects(next.parse({ reason, retain: [bad.name] }), /语法检查/)
  },
)
