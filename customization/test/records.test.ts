import { packageFixture } from './native-fixture.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { zipSync } from 'fflate'
import type { Comparison, FileTask, Run } from '../contract.ts'
import { inputMaterials } from '../src/field/input-history.ts'
import { caseKey, Records } from '../src/records.ts'

function file(name: string, value: string): FileTask {
  return { inputs: { [name]: value }, outputs: { 'out.txt': 'SECRET' } }
}

test('input identity keeps exact text and file bytes separate from output grading rules', () => {
  for (const [left, right] of [['Ａ', 'A'], ['1', '-1'], ['a b', 'a  b'], ['a', 'a\n']])
    assert.notEqual(caseKey(left), caseKey(right))
  const key = (path: string, value: string) => caseKey(' 处理 ', file(path, value))
  assert.notEqual(key('x.csv', 'id,x\n"001","a,b"\n'), key('x.csv', '\ufeff"id",x\r\n001,"a,b"'))
  assert.notEqual(key('x.csv', 'id\n001'), key('x.csv', 'id\n1'))
  assert.notEqual(key('x.csv', 'a\nb'), key('x.csv', 'b\na'))
  assert.notEqual(key('z.JSON', '{"id":1.20e2,"a":[0,true]}'), key('z.JSON', '{"a":[-0,true],"id":120}'))
  assert.notEqual(key('x.json', '9007199254740992'), key('x.json', '9007199254740993'))
  assert.notEqual(key('x.json', '1'), key('x.json', '"1"'))
  assert.notEqual(key('x.json', '{"a":1,"a":2}'), key('x.json', '{"a":2}'))
  assert.notEqual(key('x.json', '["a","b"]'), key('x.json', '["b","a"]'))
  assert.notEqual(key('x.txt', 'abc'), key('x.txt', 'abc\n'))
  assert.notEqual(key('x.csv', '"malformed'), key('x.csv', 'malformed'))
  assert.doesNotMatch(key('x.txt', 'PRIVATE'), /PRIVATE|SECRET/)
})

function row(kind: Comparison['kind'], raw: string): Comparison {
  return {
    kind,
    source: 'user',
    check: {
      prompt: '汇总',
      expected: '',
      purpose: '示例',
      label: '汇总',
      match: 'exact',
      fileTask: file('in.csv', raw),
    },
    original: { output: '', durationMs: 1, skillRead: null },
  }
}
function run(id: string): Run {
  return {
    id,
    title: '示例',
    goal: '汇总',
    mode: 'offline',
    createdAt: 1,
    updatedAt: 2,
    stage: 'unchanged',
    planner: 'fixture',
    actor: 'fixture',
    harness: 'pi',
    harnessVersion: '1.10.0',
    activities: [],
  }
}

test('supplemental inputs delivered before early stop count as development exposure', t => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const sent = { id: 'sent', groupId: 'g', case: { prompt: 'input', fileTask: file('in.csv', 'id\n1') } }
  const withheld = { id: 'withheld', groupId: 'g', case: { prompt: 'other' } }
  db.put({ ...run('project'), developmentCases: [sent, withheld], developmentInputIds: [sent.id] })
  assert.equal(db.usedForDevelopment('project', 'input', sent.case.fileTask), true)
  assert.equal(db.usedForDevelopment('project', 'input'), false)
  assert.equal(db.usedForDevelopment('project', 'other'), false)
  assert.equal(db.usedForDevelopment('other', 'input', sent.case.fileTask), false)
})

test('continuations distinguish earlier development inputs from independently checked inputs', (t) => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const held = row('validation', 'id\n001')
  db.put({
    ...run('project'),
    comparisons: [held, { ...row('validation', 'id\n002'), original: undefined }],
  })
  assert.equal(db.priorMaterials('project', 'project').size, 0)
  db.put({
    ...run('child'), projectId: 'project', parentId: 'project',
    comparisons: [row('development', 'id\n003'), row('validation', 'id\n004')],
  })
  const checked = (id: string) =>
    db.previouslyChecked('project', '汇总', file('in.csv', 'id\n' + id))
  assert.equal(checked('001'), true)
  assert.equal(checked('002'), false)
  assert.equal(checked('003'), false)
  assert.equal(checked('004'), true)
  assert.equal(db.usedForDevelopment('project', '汇总', file('in.csv', 'id\n003')), true)
  assert.equal(db.usedForDevelopment('project', ' 汇总 ', file('in.csv', 'id\n003')), false)
  assert.equal(db.usedForDevelopment('project', '汇总', file('in.csv', 'id\r\n"003"')), false)
  assert.equal(db.priorMaterials('other', 'child').size, 0)
  const input = (n: number) => inputMaterials(file('renamed.csv', 'id\n00' + n))!
  const earlier = db.priorMaterials('project', 'child')
  assert.equal(earlier.get(input(1)), 'review')
  assert.equal(earlier.get(input(4)), undefined)
  const history = db.priorMaterials('project', 'next')
  const prior = (n: number) => history.get(input(n))
  assert.deepEqual([1, 2, 3, 4].map(prior),
    ['review', undefined, 'development', 'review'])
  assert.equal(db.previouslyChecked('other', '汇总', held.check.fileTask), false)
  assert.equal(db.usedForDevelopment('other', '汇总', file('in.csv', 'id\n003')), false)
})

test('lost historical files only constrain the matching inputs, across encodings', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hg-usage-'))
  const path = join(dir, 'tmp.sqlite')
  const records = new Records(path)
  const storage = new DatabaseSync(path)
  t.after(() => {
    storage.close()
    records.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const body = '订单数据'.repeat(3000)
  const development = row('development', body)
  development.check.fileTask!.inputs['guide'] = 'small'
  records.put({ ...run('project'), comparisons: [development] })
  assert.equal(storage.prepare('delete from run_files where run_id=?').run('project').changes, 1)
  const history = records.priorMaterials('project', 'child')
  assert.deepEqual(history.priorInputs(file('new', 'unrelated')), [])
  assert.deepEqual(history.priorInputs(file('guide', 'small')), [['guide', 'development']])
  const renamed = file('binary', Buffer.from(body).toString('base64'))
  renamed.encodings = { binary: 'base64' }
  assert.deepEqual(history.priorInputs(renamed), [['binary', 'development']])
  assert.throws(() => records.get('project')!.comparisons![0].check.fileTask!.inputs['in.csv'], /文件缺失/)
})

test('run lists resolve the same harness identity as individual records', (t) => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  db.put({ ...run('codex'), harness: 'codex', harnessVersion: '0.177.3' })
  db.put(run('new'))
  const rows = db.list()
  assert.deepEqual(
    rows.map((r) => [r.harness, r.harnessVersion]),
    [
      ['pi', '1.10.0'],
      ['codex', '0.177.3'],
    ],
  )
  for (const record of rows) {
    const current = db.get(record.id)!
    assert.equal(record.harness, current.harness)
    assert.equal(record.harnessVersion, current.harnessVersion)
  }
})

function bareCandidate(id: string, projectId: string): Run {
  return {
    ...run(id), projectId, versionKind: 'bare', skills: [], selectedAttempt: 1,
    attempts: [{ versionKind: 'bare', skills: [], reason: 'test removal', changes: [],
      lineage: { base: 0, components: [], removed: ['example'] } }],
  }
}

test('selection rechecks current limitations but ignores progress and export-only changes', (t) => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const archive = Uint8Array.of(11)
  const version: Run = { ...run('base'), stage: 'ready', restored: true, delivery: packageFixture(archive) }
  db.put(version, archive)
  const old = db.selectionReview(version)!
  assert.ok(old.fingerprint)
  assert.equal('conflict' in db.selectChecked(version, { expectedSelection: null })!, true)
  version.limitations = ['Special orders untested']
  db.put(version, archive)
  assert.equal('conflict' in db.selectChecked(version, { expectedSelection: null, expectedReview: old.fingerprint })!, true)
  assert.deepEqual(db.selectionReceipts(version.id), [])
  const current = db.selectionReview(version)!
  assert.ok(current.limitations.includes('Special orders untested'))
  assert.notEqual(current.fingerprint, old.fingerprint)
  version.updatedAt++
  version.publicationBlocked = { at: version.updatedAt, by: 'user', reason: 'Do not publish' }
  db.put(version, archive)
  assert.equal(db.selectionReview(version)?.fingerprint, current.fingerprint)
  const activated = db.selectChecked(version, { expectedSelection: null, expectedReview: current.fingerprint })
  assert.ok(activated && !('conflict' in activated) && activated.active)
  assert.equal(db.selectionReceipts(version.id)[0].archiveSha256, current.archiveSha256)
  const replay = db.selectChecked(version, { expectedSelection: null, expectedReview: current.fingerprint })
  assert.ok(replay && !('conflict' in replay) && replay.active)
  assert.equal(db.selectionReceipts(version.id).length, 1)
  version.limitations.push('New risk')
  db.put(version, archive)
  assert.equal('conflict' in db.selectChecked(version, { expectedSelection: null, expectedReview: current.fingerprint })!, true)
  assert.equal(db.selectionReceipts(version.id).length, 1)
})

test('selection binds required outcomes, failed optional checks and the tested environment, ignoring unrelated logs', t => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const archive = Uint8Array.of(17)
  const version: Run = { ...run('tested'), stage: 'ready', restored: true, delivery: packageFixture(archive) }
  const report = version.delivery!.report!
  db.put(version, archive)
  const initial = db.selectionReview(version)!
  const check = { status: 'pass' as const, detail: 'Optional logs' }
  report.entries.push({ kind: 'python', component: 'component', entry: 'format.py',
    permissions: check, invocation: check, tool: check })
  report.install.detail = 'Different log'
  db.put(version, archive)
  assert.equal(db.selectionReview(version)!.fingerprint, initial.fingerprint)
  report.entries[0].tool = { status: 'fail', detail: 'Private check output' }
  db.put(version, archive)
  const optional = db.selectionReview(version)!
  assert.notEqual(optional.fingerprint, initial.fingerprint)
  assert.equal(optional.technical?.entries[0].required, false)
  assert.equal(optional.technical?.entries[0].tool, 'fail')
  assert.match(optional.limitations.join(' '), /format\.py/)
  assert.doesNotMatch(JSON.stringify(optional), /Private check output/)
  assert.equal('conflict' in db.selectChecked(version, { expectedReview: initial.fingerprint })!, true)
  report.usageUnknown = ['component']
  db.put(version, archive)
  const unclear = db.selectionReview(version)!
  assert.notEqual(unclear.fingerprint, optional.fingerprint)
  assert.deepEqual(unclear.technical?.usageUnknown, ['component'])
  assert.match(unclear.limitations.join(' '), /用途尚未说明/)
  assert.equal('conflict' in db.selectChecked(version, { expectedReview: optional.fingerprint })!, true)
  delete report.usageUnknown
  report.entries[0].required = true
  db.put(version, archive)
  assert.equal(db.selectionReview(version), undefined)
  report.entries[0].tool = check
  db.put(version, archive)
  const required = db.selectionReview(version)!
  assert.notEqual(required.fingerprint, initial.fingerprint)
  assert.equal(required.technical?.entries[0].entry, 'format.py')
  assert.doesNotMatch(JSON.stringify(required), /Optional logs|Different log/)
  report.entries[0].replay = { succeeded: 1, failed: 1, unknown: 0, unrecovered: 1 }
  db.put(version, archive)
  const counterexample = db.selectionReview(version)!
  assert.notEqual(counterexample.fingerprint, required.fingerprint)
  assert.equal(counterexample.technical?.entries[0].replay?.unrecovered, 1)
  assert.match(counterexample.limitations.join(' '), /未见同次作答恢复/)
  delete report.entries[0].replay
  report.target.dependencySha256 = 'b'.repeat(64)
  db.put(version, archive)
  assert.notEqual(db.selectionReview(version)!.fingerprint, required.fingerprint)
})

test('retaining an installed baseline selects that same verified project version', (t) => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const baseline: Run = { ...run('base'), stage: 'ready', restored: true }
  const other: Run = { ...run('other'), stage: 'ready', restored: true }
  const keep: Run = { ...run('keep'), projectId: 'base', baselineId: 'base' }
  const blank = bareCandidate('blank', 'base')
  baseline.delivery = packageFixture(Uint8Array.of(1))
  db.put(baseline, Uint8Array.of(1))
  db.put(other, Uint8Array.of(2))
  db.put(keep)
  db.put(blank)
  assert.equal(db.select({ ...blank, selectionReview: db.selectionReview(blank) })?.active, true)
  // Overwriting an existing different selection without expectedSelection returns a conflict.
  assert.equal('conflict' in (db.selectChecked(keep) ?? {}), true)
  const selectedBase = db.selectChecked(keep, { expectedReview: db.selectionReview(keep)?.fingerprint, expectedSelection: blank.id })
  assert.ok(selectedBase && !('conflict' in selectedBase))
  assert.equal(selectedBase.id, baseline.id)
  assert.equal(db.get(keep.id)?.active, false)
  assert.equal(db.get(blank.id)?.active, false)
  for (const baselineId of ['invalid', 'other', 'blank', 'keep']) {
    assert.equal(db.select({ ...keep, baselineId }), undefined)
  }
  assert.equal(db.get(baseline.id)?.active, true)
  const reselectedBlank = db.selectChecked(blank, { expectedReview: db.selectionReview(blank)?.fingerprint, expectedSelection: baseline.id })
  assert.ok(reselectedBlank && !('conflict' in reselectedBlank))
  assert.equal(reselectedBlank.id, blank.id)
  assert.equal(db.get(baseline.id)?.active, false)
})

test('published archives cannot be replaced or selected after corruption, including a retained baseline', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hg-archive-check-'))
  const path = join(dir, 'test.sqlite')
  const db = new Records(path)
  const faults = new DatabaseSync(path)
  t.after(() => {
    faults.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const published: Run = { ...run('base'), stage: 'ready', restored: true }
  const keep = { ...run('keep'), baselineId: published.id, projectId: published.id }
  const selected = bareCandidate('blank', published.id)
  const original = zipSync({ 'README.md': Uint8Array.of(1) })
  const replacement = zipSync({ 'README.md': Uint8Array.of(2) })
  db.put(keep)
  db.put(selected)
  assert.throws(() => db.put({ ...published, delivery: { archiveSha256: 'wrong' } }, original), /交付包/)
  assert.equal(db.get(published.id), undefined)
  published.delivery = packageFixture(original)
  db.put(published, original)
  assert.throws(() => db.put(published, replacement), /交付包/)
  assert.deepEqual(db.archive(published.id), Buffer.from(original))
  assert.ok(db.select({ ...selected, selectionReview: db.selectionReview(selected) })?.active)
  for (const corrupt of [Buffer.from('broken'), replacement, null]) {
    faults.prepare('UPDATE runs SET archive=? WHERE id=?').run(corrupt, published.id)
    assert.equal(db.archive(published.id), undefined)
    assert.equal(db.select(published), undefined)
    assert.equal(db.select(keep), undefined)
    assert.equal(db.get(selected.id)?.active, true)
  }
  faults.prepare('UPDATE runs SET archive=? WHERE id=?').run(original, published.id)
  const recovered = db.selectChecked(keep, { expectedReview: db.selectionReview(keep)?.fingerprint, expectedSelection: selected.id })
  assert.ok(recovered && !('conflict' in recovered))
  assert.equal(recovered.id, published.id)
})

test('the review archive stays local to one run and cannot install a viewed component on resume', (t) => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const current = run('view')
  db.put(current)
  db.put(run('other'))
  const item = {
    name: 'original',
    markdown: 'before',
    summary: 'instructions',
    origin: { id: 'local@1', version: '1' },
  }
  db.storeComponents(current.id, [item])
  const changed = { ...item, markdown: 'after' }
  assert.throws(() => db.storeComponents(current.id, [changed]))
  assert.deepEqual(db.savedComponent(current.id, item.origin.id), item)
  assert.equal(db.savedComponent('other', item.origin.id), undefined)
  assert.deepEqual(db.loadedComponents(current), [])
})

test('execution receipts survive a stale projection and an interrupted attempt retains a terminal record', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hg-execution-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'db')
  const before = new Records(path)
  const subject = run('run')
  subject.stage = 'comparing'
  subject.resumable = true
  subject.executionHistory = [
    {
      id: 'one',
      side: 'original',
      task: 'first',
      version: 'test',
      at: 1,
      status: 'running',
      scope: 'development',
      revision: 1,
      input: 'input',
      environment: 'env',
      components: 'none',
    },
  ]
  before.put(subject)
  before.close()
  const after = new Records(path)
  try {
    const paused = after.get(subject.id)!
    assert.equal(paused.stage, 'paused')
    assert.equal(paused.executionHistory![0].status, 'interrupted')
    after.put({ ...paused, executionHistory: undefined })
    assert.equal(after.get(subject.id)!.executionHistory![0].status, 'interrupted')
    after.put({ ...paused, executionHistory: subject.executionHistory })
    assert.equal(after.get(subject.id)!.executionHistory![0].status, 'interrupted')
  } finally {
    after.close()
  }
})

test('development observations are tracked within the same project', t => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  db.put({
    ...run('project'),
    comparisons: [row('validation', 'sample B')],
  })
  const observation = { ...row('development', 'preview'), kind: 'development' as const, source: 'agent' as const,
    candidateNo: 0, revision: 1, observeOnly: true as const, original: undefined }
  db.put({ ...run('child'), projectId: 'project', publicObservations: [observation] })
  assert.equal(db.usedForDevelopment('project', observation.check.prompt, observation.check.fileTask), true)
  assert.equal(db.usedForDevelopment('other', observation.check.prompt, observation.check.fileTask), false)
})
