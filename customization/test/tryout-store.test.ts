import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { sha256 } from '../src/environments/store.ts'
import { runWorkspace } from '../src/environments/workspace.ts'
import { TryoutStore, pairVersion } from '../src/tryout-store.ts'
import { RequestError } from '../src/workflow.ts'

const project = sha256('first delivery')
const other = sha256('second delivery')
const prompt = '请处理这份数据。'
const response = { output: '已完成。', skillRead: null }

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hg-tryout-'))
  let store = new TryoutStore(home)
  function restart() {
    store.close()
    store = new TryoutStore(home)
    return store
  }
  t.after(() => {
    store.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, store, restart }
}

function run(store: TryoutStore, id: string, projectId = project) {
  return { root: store.root, projectId, operationId: id, attemptId: id, version: 'fixture', prompt }
}

function rejects(action: () => unknown, code: number) {
  assert.throws(action, error => error instanceof RequestError && error.statusCode === code)
}

test('looking up missing tryouts never creates a database or an environment', t => {
  const { home, store } = fixture(t)
  const id = randomUUID()
  assert.deepEqual(store.state(project), { attempts: [] })
  rejects(() => store.state(project, id), 404)
  rejects(() => store.download(project, id, 'report.csv'), 404)
  rejects(() => store.fail(project, id, 'failed', 'error'), 404)
  assert.deepEqual(readdirSync(home), [])
  const dir = join(home, 'tryouts')
  mkdirSync(dir, { mode: 0o700 })
  assert.deepEqual(store.state(project), { attempts: [] })
  assert.deepEqual(readdirSync(dir), [])
})

test('newest requests come first even in the same millisecond and only unfinished ones are interrupted on restart', t => {
  const { store, restart } = fixture(t)
  const startedAt = Date.now()
  t.mock.method(Date, 'now', () => startedAt)
  const a = randomUUID(), b = randomUUID(), c = randomUUID()
  store.begin(project, a, 'first', false, [])
  store.fail(project, a, 'failed', '未完成')
  store.begin(project, b, 'second', false, [])
  store.fail(project, b, 'interrupted', '已停止')
  store.begin(project, c, 'third', true, [])
  rejects(() => store.begin(project, a, 'replacement', false, []), 409)
  rejects(() => store.fail(project, b, 'failed', 'replacement'), 409)
  rejects(() => store.download(project, c, 'file'), 404)
  const history = store.state(project)
  assert.deepEqual(history.attempts, [
    { id: c, prompt: 'third', state: 'running', startedAt },
    { id: b, prompt: 'second', state: 'interrupted', startedAt },
    { id: a, prompt: 'first', state: 'failed', startedAt },
  ])
  assert.deepEqual(history.selected, { ...history.attempts[0], browser: true, files: [], operations: [] })
  assert.deepEqual(store.state(other), { attempts: [] })
  rejects(() => store.state(other, c), 404)
  const reopened = restart()
  const selected = reopened.state(project).selected!
  assert.equal(selected.id, c)
  assert.equal(selected.state, 'interrupted')
  assert.equal(selected.browser, true)
  assert.equal(reopened.state(project, b).selected?.message, '已停止')
  assert.equal(reopened.state(project, a).selected?.message, '未完成')
  assert.deepEqual(readdirSync(reopened.root), [])
})

test('a sealed but unpublished answer stays interrupted after a service restart', async t => {
  const { store, restart } = fixture(t)
  const id = randomUUID()
  store.begin(project, id, prompt, false, ['out'])
  const { receipt } = await runWorkspace({ ...run(store, id), files: { inputs: {}, outputs: ['out'] } },
    () => ({ ...response, artifacts: { out: 'unpublished' } }))
  const reopened = restart()
  const selected = reopened.state(project).selected!
  assert.equal(selected.state, 'interrupted')
  assert.deepEqual(selected.files, [])
  assert.equal(selected.output, undefined)
  rejects(() => reopened.download(project, id, 'out'), 404)
  rejects(() => reopened.complete(project, id, receipt), 409)
  assert.equal(reopened.state(project).selected?.state, 'interrupted')
})

test('open tryouts recover arbitrary text, empty and binary originals after restart', async t => {
  const { store, restart } = fixture(t)
  const id = randomUUID()
  const text = '上海,2\r\n'
  const binary = Buffer.of(255, 0, 124)
  store.begin(project, id, prompt, false, [])
  const { receipt } = await runWorkspace({
    ...run(store, id), files: { inputs: {}, outputs: [], outputMode: 'open' },
  }, () => ({
    ...response,
    artifacts: { '报表/不定名.csv': text, 'figure.dat': binary.toString('base64'), empty: '' },
    artifactEncodings: { 'figure.dat': 'base64' }, extraArtifactCount: 2, artifactOmissions: { private: 2 },
  }))
  store.complete(project, id, receipt)
  const reopened = restart()
  const { selected } = reopened.state(project)
  assert.equal(selected?.open, true)
  assert.equal(selected.extraFiles, 2)
  assert.deepEqual(selected.artifactOmissions, { private: 2 })
  assert.deepEqual(selected.missing, [])
  assert.deepEqual(selected.files, [
    { path: 'empty', size: 0 }, { path: 'figure.dat', size: binary.length },
    { path: '报表/不定名.csv', size: Buffer.byteLength(text) },
  ])
  assert.deepEqual(reopened.download(project, id, '报表/不定名.csv'), Buffer.from(text))
  assert.deepEqual(reopened.download(project, id, 'figure.dat'), binary)
  assert.deepEqual(reopened.download(project, id, 'empty'), Buffer.alloc(0))
  rejects(() => reopened.download(project, id, '../history.sqlite'), 404)
})

test('the sealed answer exposes declared file sizes, missing paths and a count of extras without their names', async t => {
  const { store, restart } = fixture(t)
  const id = randomUUID()
  const outputs = ['结果/表格.csv', 'image.bin', 'empty', 'missing', 'toString']
  const text = '名字,份数\r\n甲,1\r\n'
  const bytes = Buffer.of(0, 255, 127, 0)
  store.begin(project, id, prompt, false, outputs)
  const { receipt } = await runWorkspace({
    ...run(store, id),
    files: { inputs: { 'private-input': 'private contents' }, outputs, encodings: { 'image.bin': 'base64' } },
  }, () => ({
    ...response,
    artifacts: { '结果/表格.csv': text, 'image.bin': bytes.toString('base64'), empty: '', 'private-extra': 'not for export' },
    artifactEncodings: { 'image.bin': 'base64' },
    commands: [{ command: 'private command', exitCode: 0 }],
    extraArtifactCount: 3,
  }))
  outputs.push('private-extra')
  store.complete(project, id, receipt)
  rejects(() => store.fail(project, id, 'failed', 'late failure'), 409)
  const reopened = restart()
  const { attempts, selected } = reopened.state(project)
  assert.deepEqual(attempts, [{ id, prompt, state: 'completed', startedAt: attempts[0].startedAt }])
  assert.deepEqual(selected, {
    ...attempts[0], output: response.output, operations: [], browser: false, missing: ['missing', 'toString'], extraFiles: 3,
    files: [
      { path: '结果/表格.csv', size: Buffer.byteLength(text) },
      { path: 'image.bin', size: bytes.length }, { path: 'empty', size: 0 },
    ],
  })
  assert.deepEqual(reopened.download(project, id, '结果/表格.csv'), Buffer.from(text))
  assert.deepEqual(reopened.download(project, id, 'image.bin'), bytes)
  assert.deepEqual(reopened.download(project, id, 'empty'), Buffer.alloc(0))
  for (const file of ['private-input', 'private-extra', 'missing', 'toString', '__proto__', '../history.sqlite'])
    rejects(() => reopened.download(project, id, file), 404)
  rejects(() => reopened.download(other, id, 'image.bin'), 404)
})

test('receipts cannot be exchanged across projects or attempts, even after a stored reference is replaced', async t => {
  const { home, store, restart } = fixture(t)
  const a = randomUUID(), b = randomUUID()
  store.begin(project, a, prompt, false, [])
  store.begin(project, b, prompt, false, [])
  store.begin(other, a, prompt, false, [])
  const first = await runWorkspace(run(store, a), () => response)
  const second = await runWorkspace(run(store, b), () => ({ ...response, output: 'different' }))
  const foreign = await runWorkspace(run(store, a, other), () => ({ ...response, output: 'another project' }))
  rejects(() => store.complete(project, b, first.receipt), 409)
  rejects(() => store.complete(other, a, first.receipt), 409)
  rejects(() => store.complete(project, a, { ...first.receipt, attemptId: b }), 409)
  rejects(() => store.complete(project, a, { ...first.receipt, operationId: b }), 409)
  store.complete(project, a, first.receipt)
  store.complete(project, b, second.receipt)
  store.complete(other, a, foreign.receipt)
  assert.equal(store.state(project, a).selected?.output, response.output)
  assert.equal(store.state(other, a).selected?.output, 'another project')
  store.close()
  const db = new DatabaseSync(join(home, 'tryouts/history.sqlite'))
  try {
    db.prepare('UPDATE attempts SET receipt=? WHERE project=? AND id=?').run(JSON.stringify(first.receipt), project, b)
  } finally {
    db.close()
  }
  const reopened = restart()
  rejects(() => reopened.state(project, b), 409)
  assert.equal(reopened.state(project, a).selected?.output, response.output)
})

test('every selected result and file download rechecks the immutable object', async t => {
  const { store } = fixture(t)
  const id = randomUUID()
  store.begin(project, id, prompt, false, ['out'])
  const { receipt } = await runWorkspace({ ...run(store, id), files: { inputs: {}, outputs: ['out'] } },
    () => ({ ...response, artifacts: { out: 'result' } }))
  store.complete(project, id, receipt)
  assert.equal(store.state(project).selected?.output, response.output)
  assert.equal(store.download(project, id, 'out').toString(), 'result')
  writeFileSync(join(store.root, sha256(project), 'objects', receipt.evidenceDigest), '{}')
  rejects(() => store.download(project, id, 'out'), 409)
  rejects(() => store.state(project), 409)
})

test('invalid encoded artifacts and inconsistent browser mode cannot become completed results', async t => {
  const { store } = fixture(t)
  for (const browser of [false, true]) {
    const id = randomUUID()
    const files = { inputs: {}, outputs: ['file'], encodings: { file: 'base64' as const } }
    store.begin(project, id, prompt, browser, files.outputs)
    const { receipt } = await runWorkspace({ ...run(store, id), files }, () => ({
      ...response, artifacts: { file: browser ? 'AA==' : 'not canonical base64!' }, artifactEncodings: files.encodings,
    }))
    rejects(() => store.complete(project, id, receipt), 409)
    store.fail(project, id, 'failed', '未确认的结果')
    rejects(() => store.download(project, id, 'file'), 404)
  }
})

test('the private index rejects redirected directories, exposed files, aliases and unsafe SQLite sidecars', t => {
  const { home, store } = fixture(t)
  const dir = join(home, 'tryouts')
  const db = join(dir, 'history.sqlite')
  const outside = join(home, 'outside')
  mkdirSync(outside, { mode: 0o700 })
  symlinkSync(outside, dir)
  const begin = () => store.begin(project, randomUUID(), prompt, false, [])
  rejects(begin, 409)
  assert.deepEqual(readdirSync(outside), [])
  rmSync(dir)
  begin()
  for (const path of [dir, store.root, db]) assert.equal(statSync(path).mode & 0o077, 0)
  chmodSync(db, 0o644)
  rejects(() => store.state(project), 409)
  store.close()
  const reopen = () => new TryoutStore(home).state(project)
  rejects(reopen, 409)
  chmodSync(db, 0o600)
  linkSync(db, join(outside, 'alias'))
  rejects(reopen, 409)
  rmSync(join(outside, 'alias'))
  symlinkSync(outside, db + '-wal')
  rejects(reopen, 409)
})

function call(socketPath: string, method: string, path: string) {
  return new Promise<number>((resolve, reject) => {
    request({ socketPath, method, path, agent: false }, res => {
      res.once('end', () => resolve(res.statusCode!)).once('error', reject).resume()
    }).once('error', reject).end()
  })
}

for (const browser of [false, true]) {
  test((browser ? 'browser' : 'direct service') + ' shows only actual operations and observed labels', {
    skip: browser && !process.env.HG_CUSTOMIZATION_PLAYWRIGHT && 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium',
  }, async t => {
    const { store } = fixture(t)
    const id = randomUUID()
    store.begin(project, id, prompt, browser, [])
    const { receipt } = await runWorkspace({
      ...run(store, id), signal: t.signal,
      service: {
        initial: 'private-initial',
        ...(browser && { browser: { title: 'private title', intro: 'private intro' } }),
        routes: [
          { method: 'POST', path: '/orders', from: 'private-initial', to: 'private-done',
            response: 'private first', ...(browser && { label: '提交' }) },
          { method: 'POST', path: '/orders', from: 'private-done', to: 'done',
            response: 'private second', ...(browser && { label: '再次提交' }) },
          { method: 'POST', path: '/unseen', response: 'private hidden' },
          { method: 'POST', path: '/unavailable', from: 'private-other', response: 'private blocked' },
        ],
      },
    }, async ({ files }) => {
      const socket = files!.serviceSocket!
      for (let i = 0; i < 2; i++) {
        if (browser) assert.equal(await call(socket, 'GET', '/browser'), 200)
        assert.equal(await call(socket, 'POST', browser ? '/browser/1' : '/orders'), 200)
      }
      if (!browser) assert.equal(await call(socket, 'POST', '/unavailable'), 409)
      return response
    })
    store.complete(project, id, receipt)
    const record = store.state(project)
    assert.equal(record.selected?.finalState, 'done')
    assert.equal(record.selected?.observations, browser ? 2 : undefined)
    assert.deepEqual(record.selected?.operations, [
      { method: 'POST', path: '/orders', status: 200, ...(browser && { label: '提交' }) },
      { method: 'POST', path: '/orders', status: 200, ...(browser && { label: '再次提交' }) },
      ...(browser ? [] : [{ method: 'POST', path: '/unavailable', status: 409 }]),
    ])
    assert.doesNotMatch(JSON.stringify(record), /private|unseen|requestDigest|pageDigest|chromium|driver|service|actions/)
  })
}

test('a paired tryout publishes both records together and requires identical initial conditions', async t => {
  const { store, restart } = fixture(t)
  const pair = { delivered: randomUUID(), bare: randomUUID(), condition: sha256('setup'), model: 'local', harnessVersion: '1' }
  const options = { pair, standalone: true, pathsShown: false }
  store.begin(project, pair.delivered, prompt, false, [], options)
  const duplicate = { ...pair, bare: randomUUID() }
  rejects(() => store.begin(project, duplicate.delivered, prompt, false, [], { ...options, pair: duplicate }), 409)
  assert.equal(store.state(project).attempts.length, 2)
  const { receipt } = await runWorkspace({ ...run(store, pair.delivered), version: pairVersion(pair, pair.delivered) }, () => response)
  store.complete(project, pair.delivered, receipt)
  const { receipt: wrong } = await runWorkspace({
    ...run(store, pair.bare), version: pairVersion(pair, pair.bare), prompt: 'A different question',
  }, () => response)
  store.complete(project, pair.bare, wrong)
  rejects(() => restart().state(project), 409)
})

test('a completed side outlives the interrupted peer and an unrelated receipt cannot populate the pair', async t => {
  const { store, restart } = fixture(t)
  const pair = { delivered: randomUUID(), bare: randomUUID(), condition: sha256('setup'), model: 'local', harnessVersion: '1' }
  store.begin(project, pair.delivered, prompt, false, [], { pair, standalone: true, pathsShown: false })
  const version = pairVersion(pair, pair.delivered)
  const { receipt } = await runWorkspace({ ...run(store, pair.delivered), version }, () => response)
  store.complete(project, pair.delivered, receipt)
  const second = await runWorkspace({ ...run(store, pair.bare), version }, () => response)
  rejects(() => store.complete(project, pair.bare, second.receipt), 409)
  const result = restart().state(project)
  assert.equal(result.selected?.state, 'completed')
  assert.equal(result.peer?.state, 'interrupted')
})
