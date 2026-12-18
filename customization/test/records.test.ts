import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { zipSync } from 'fflate'
import type { Comparison, FileTask, Run } from '../contract.ts'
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

test('a completed round remains visible to independence checks after a later selection', (t) => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const held = row('validation', 'id\n001')
  db.put({
    ...run('project'),
    comparisons: [row('development', 'id\n003'), row('validation', 'id\n004')],
    rounds: [
      {
        candidate: 1,
        feedback: '待复核',
        at: 1,
        comparisons: [
          held, { ...row('validation', 'id\n002'), original: undefined },
          { ...row('validation', 'id\n005'), original: undefined, seal: { binding: 'a', risks: ['H1'], durations: {} } },
          { ...row('validation', 'id\n006'), original: undefined, seal: { binding: 'b', risks: ['H1'], durations: { candidate: 0 } } },
          { ...row('validation', 'id\n007'), original: undefined, seal: { binding: 'c', risks: ['H1'], durations: { original: 1 } } },
        ],
      },
    ],
  })
  const checked = (id: string) =>
    db.previouslyChecked('project', '汇总', file('in.csv', 'id\n' + id))
  assert.equal(checked('001'), true)
  assert.equal(checked('002'), false)
  assert.equal(checked('003'), false)
  assert.equal(checked('004'), true)
  assert.equal(checked('005'), false)
  assert.equal(checked('006'), true)
  assert.equal(checked('007'), true)
  assert.equal(db.usedForDevelopment('project', '汇总', file('in.csv', 'id\n003')), true)
  assert.equal(db.usedForDevelopment('project', ' 汇总 ', file('in.csv', 'id\n003')), false)
  assert.equal(db.usedForDevelopment('project', '汇总', file('in.csv', 'id\r\n"003"')), false)
  assert.equal(db.previouslyChecked('other', '汇总', held.check.fileTask), false)
  assert.equal(db.usedForDevelopment('other', '汇总', file('in.csv', 'id\n003')), false)
})

test('run lists resolve the same harness identity as individual records, including legacy Codex runs', (t) => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const { harness, harnessVersion, ...legacy } = run('legacy')
  db.put({ ...legacy, codexVersion: '0.177.3' } as unknown as Run)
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

test('retaining an installed baseline selects that same verified project version', (t) => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const baseline: Run = { ...run('base'), stage: 'ready', restored: true }
  const other: Run = { ...run('other'), stage: 'ready', restored: true }
  const keep: Run = { ...run('keep'), projectId: 'base', baselineId: 'base' }
  const blank: Run = { ...run('blank'), projectId: 'base' }
  db.put(baseline, Uint8Array.of(1))
  db.put(other, Uint8Array.of(2))
  db.put(keep)
  db.put(blank)
  assert.equal(db.select(blank)?.active, true)
  assert.equal(db.select(keep)?.id, baseline.id)
  assert.equal(db.get(keep.id)?.active, false)
  assert.equal(db.get(blank.id)?.active, false)
  for (const baselineId of ['invalid', 'other', 'blank', 'keep']) {
    assert.equal(db.select({ ...keep, baselineId }), undefined)
  }
  assert.equal(db.get(baseline.id)?.active, true)
  assert.equal(db.select(blank)?.id, blank.id)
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
  const selected = { ...run('blank'), projectId: published.id }
  const original = zipSync({ 'README.md': Uint8Array.of(1) })
  const replacement = zipSync({ 'README.md': Uint8Array.of(2) })
  db.put(keep)
  db.put(selected)
  assert.throws(() => db.put({ ...published, delivery: { archiveSha256: 'wrong' } }, original), /交付包/)
  assert.equal(db.get(published.id), undefined)
  db.put(published, original)
  assert.throws(() => db.put(published, replacement), /交付包/)
  assert.deepEqual(db.archive(published.id), Buffer.from(original))
  assert.ok(db.select(selected)?.active)
  for (const corrupt of [Buffer.from('broken'), replacement, null]) {
    faults.prepare('UPDATE runs SET archive=? WHERE id=?').run(corrupt, published.id)
    assert.equal(db.archive(published.id), undefined)
    assert.equal(db.select(published), undefined)
    assert.equal(db.select(keep), undefined)
    assert.equal(db.get(selected.id)?.active, true)
  }
  faults.prepare('UPDATE runs SET archive=? WHERE id=?').run(original, published.id)
  assert.equal(db.select(keep)?.id, published.id)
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

test('replay history loads only finished sibling replays from this project', (t) => {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const current: Run = {
    ...run('current'),
    projectId: 'here',
    stage: 'ready',
    parentId: 'p',
    reuseSkill: true,
  }
  db.put(current, Uint8Array.of(1))
  db.put({ ...current, id: 'matched' }, Uint8Array.of(1))
  db.put({ ...current, id: 'other', parentId: 'q' }, Uint8Array.of(1))
  db.put({ ...current, id: 'aborted', stage: 'paused' })
  db.put({ ...current, id: 'new', reuseSkill: false }, Uint8Array.of(1))
  db.put({ ...current, id: 'reused-id', projectId: 'elsewhere' }, Uint8Array.of(1))
  assert.deepEqual(
    db.replayHistory(current).map((r) => r.id),
    ['matched'],
  )
  assert.deepEqual(db.replayHistory(run('new')), [])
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
