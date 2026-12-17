import { sha256 } from '../src/environments/store.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Comparison, Run } from '../contract.ts'
import { api } from '../src/api.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { grade } from '../src/checks.ts'
import { example, type Runtime } from '../src/config.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { digest, execution } from '../src/execution.ts'
import { runExperiment, type Engines } from '../src/experiment.ts'
import { Records } from '../src/records.ts'
import { Workflow } from '../src/workflow.ts'
import { UnconfirmedArtifacts } from '../src/unconfirmed-artifacts.ts'

const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'offline-fixture' }
const runtime: Runtime = {
  actor: model, planner: model,
  status: {
    actor: model.model, planner: model.model, mode: 'offline', available: true,
    example, harnesses: [{ id: 'codex', versions: ['fixture'] }],
  },
}

async function sample(prompt: string, signal: AbortSignal): Promise<Comparison> {
  const row: Comparison = {
    kind: 'development', source: 'user',
    check: { label: prompt, prompt, purpose: 'test', match: 'exact', expected: 'A' },
    original: { output: '?', durationMs: 1, skillRead: null },
    candidate: { output: 'A', durationMs: 1, skillRead: true },
  }
  const ctx = { model, signal }
  row.grading = await prepareGrading(row, ctx)
  return row
}

async function fixture(t: TestContext, path = ':memory:') {
  const db = new Records(path)
  t.after(() => db.close())
  const pending: Run = {
    id: 'delivery', goal: 'test', title: 'test', createdAt: 1, updatedAt: 2, activities: [],
    stage: 'paused', phase: 'packaging', policy: 'specified', mode: 'offline',
    harness: 'codex', harnessVersion: 'fixture', actor: model.model, planner: model.model,
    comparisons: [
      await sample('first', t.signal),
      await sample('second', t.signal),
      { ...await sample('private', t.signal), kind: 'validation' },
    ],
    skills: [{
      name: 'demo', summary: 'demo',
      markdown: '---\nname: demo\ndescription: demo\n---\nUse A.\n',
    }],
  }
  pending.skill = pending.skills![0]
  pending.executionHistory = []
  for (const row of pending.comparisons!) {
    row.executionIds = {}
    for (const side of ['original', 'candidate'] as const) {
      const ticket = execution({ ...pending, phase: 'evaluation' }, runtime, row, side,
        side === 'original' ? [] : pending.skills!)
      row.executionIds[side] = ticket.id
      const { durationMs: _elapsed, ...body } = row[side]!
      const { receipt } = await runWorkspace({
        root: db.environmentRoot, projectId: pending.id, operationId: ticket.id,
        attemptId: ticket.id, version: ticket.version, prompt: row.check.prompt,
      }, () => body)
      pending.executionHistory.push({
        ...ticket, receipt, status: 'completed', endedAt: ticket.at + 1, answerDigest: digest(row[side]),
      })
    }
    ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(
      row, ['original', 'candidate'], { model, signal: t.signal, receipts: pending.executionHistory },
    )
  }
  db.put(pending)
  const answers: string[] = []
  const calls = { installs: 0, removes: 0 }
  async function attempt(options: { fail?: string; interrupt?: string; remove?: boolean } = {}) {
    const run = db.get(pending.id)!
    delete run.error
    const unexpected = (): never => assert.fail('unexpected model or agent call')
    const engines: Engines = {
      designTool: unexpected, designChecks: unexpected, session: unexpected,
      reviewTask: unexpected, createTask: unexpected, grade,
      actors: { codex: {
        answer: async ({ prompt }) => {
          assert.notEqual(prompt, 'private')
          answers.push(prompt)
          if (options.interrupt === prompt)
            throw new UnconfirmedArtifacts('中断', { artifacts: { 'report.txt': 'unconfirmed-file' } })
          return { output: prompt === options.fail ? 'B' : 'A', skillRead: true }
        },
        verify: Object.assign(async () => { calls.installs++ }, {
          verifyRemoved: async () => {
            calls.removes++
            if (options.remove) throw new Error('卸载失败')
          },
        }),
      } },
    }
    await runExperiment(run, undefined, runtime, engines, db, t.signal)
    return db.get(pending.id)!
  }
  return { db, attempt, answers, calls }
}

test('delivery retains failed and interrupted public answers after retries and flags contradictory results', async (t) => {
  const { db, attempt, answers } = await fixture(t)
  const failed = await attempt({ fail: 'second' })
  assert.equal(failed.stage, 'failed', failed.error)
  assert.equal(failed.delivery?.smoke, 'fail')
  assert.equal(failed.delivery?.assessment?.decision, 'recommend')
  assert.equal(failed.decision, undefined)
  assert.equal(db.archive(failed.id), undefined)
  const interrupted = await attempt({ interrupt: 'second' })
  assert.equal(interrupted.stage, 'failed')
  assert.equal(interrupted.delivery?.smoke, 'uncertain')
  assert.equal(interrupted.delivery?.trials?.[1]?.candidate, undefined)
  assert.equal(interrupted.executionHistory?.at(-1)?.unconfirmed?.artifacts?.['report.txt'], 'unconfirmed-file')
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(interrupted, runtime)), /unconfirmed-file/)
  assert.equal(db.archive(interrupted.id), undefined)
  const done = await attempt()
  assert.equal(done.stage, 'ready', done.error)
  assert.deepEqual(answers, ['first', 'second', 'second', 'second'])
  assert.equal(done.delivery?.smoke, 'pass')
  assert.equal(done.delivery?.trials?.[1]?.candidate?.output, 'A')
  assert.equal(done.delivery?.history?.[0]?.trials?.[1]?.candidate?.output, 'B')
  assert.equal(done.delivery?.history?.[1]?.trials?.length, 1)
  assert.equal(done.delivery?.history?.[1]?.smoke, 'uncertain')
  assert.deepEqual(done.delivery?.reused, [{ sample: 1, from: 1 }])
  assert.equal(done.decision, 'review')
  assert.match(done.conclusion!, /重装复测曾/)
  const manifest = JSON.parse(strFromU8(unzipSync(db.archive(done.id)!)['manifest.json']))
  assert.equal(manifest.decision, done.decision)
  assert.deepEqual(manifest.limitations, done.limitations)
  const historical = done.delivery!.history![0].trials![0]
  historical.check.scoring = { criteria: [], scripts: { 'test.py': 'PRIVATE' } }
  historical.review = { status: 'accept', reason: 'ok', controls: [{ name: 'test', output: 'PRIVATE', expected: {} }] }
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(done, runtime)), /PRIVATE|test\.py/)
})

test('a removal retry checks the same package in a fresh installation without any new model call', async (t) => {
  const { attempt, answers, calls } = await fixture(t)
  const failed = await attempt({ remove: true })
  assert.equal(failed.delivery?.remove, 'fail')
  const done = await attempt()
  assert.equal(done.stage, 'ready', done.error)
  assert.equal(done.delivery?.archiveSha256, failed.delivery?.archiveSha256)
  assert.equal(done.delivery?.history?.[0]?.remove, 'fail')
  assert.deepEqual(answers, ['first', 'second'])
  assert.deepEqual(calls, { installs: 2, removes: 2 })
  assert.equal(done.decision, 'recommend')
})

test('a cached smoke verdict is scoped to the package, environment, check and grading version', async (t) => {
  for (const change of ['package', 'environment', 'case', 'grading', 'answer', 'missing receipt'] as const) {
    const { db, attempt, answers } = await fixture(t)
    const interrupted = await attempt({ remove: true })
    const delivery = interrupted.delivery!
    if (change === 'package') delivery.packageSha256 = 'earlier package'
    if (change === 'environment') delivery.environmentSha256 = 'different'
    if (change === 'case') delivery.trials![0].check.prompt = 'old input'
    if (change === 'grading') delivery.trials![0].grading!.version = 'old version'
    if (change === 'answer') delivery.trials![0].candidate!.output = 'not the observed answer'
    if (change === 'missing receipt') delete delivery.trials![0].executionIds
    db.put(interrupted)
    const done = await attempt()
    assert.equal(done.stage, 'ready', done.error)
    assert.deepEqual(answers.slice(2), ['package', 'environment'].includes(change) ? ['first', 'second'] : ['first'], change)
  }
})

test('resuming while awaiting a verdict reuses the completed answer without changing its history', async (t) => {
  const { db, attempt, answers } = await fixture(t)
  const interrupted = await attempt({ remove: true })
  const delivery = interrupted.delivery!
  delete delivery.trials![1].candidateVerdict
  delete delivery.smoke
  delete delivery.remove
  db.put(interrupted)
  const done = await attempt()
  assert.equal(done.stage, 'ready', done.error)
  assert.deepEqual(answers, ['first', 'second'])
  assert.equal(done.delivery?.history?.[0]?.trials?.[1]?.candidateVerdict, undefined)
  assert.equal(done.delivery?.trials?.[1]?.candidateVerdict?.status, 'pass')
})

test('HTTP download and selection refuse a damaged archive even after reopening the service', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hg-delivery-http-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'test.sqlite')
  const { db, attempt } = await fixture(t, path)
  const published = await attempt()
  const blob = db.archive(published.id)!
  const faults = new DatabaseSync(path)
  faults.prepare('UPDATE runs SET archive=? WHERE id=?').run(blob.subarray(0, blob.length - 1), published.id)
  faults.close()
  const reopened = new Records(path)
  const flow = new Workflow(runtime, reopened, {} as Engines, { deferDispatch: true })
  const app = api(flow)
  try {
    const route = '/api/customization/runs/' + published.id
    const download = await app.inject(route + '/download')
    assert.equal(download.statusCode, 409)
    assert.notEqual(download.headers['content-type'], 'application/zip')
    assert.equal((await app.inject({ method: 'POST', url: route + '/activate' })).statusCode, 409)
    assert.equal(reopened.get(published.id)?.active, false)
  } finally {
    await app.close()
    await flow.close()
    reopened.close()
  }
})

test('download selects a frozen delivery format explicitly, keeps the original ZIP and separates its report', async t => {
  const { db, attempt } = await fixture(t)
  const run = await attempt()
  const flow = new Workflow(runtime, db, {} as Engines, { deferDispatch: true })
  const app = api(flow)
  try {
    assert.equal(run.stage, 'ready', run.error)
    const route = run.downloadUrl!
    const original = db.archive(run.id)!
    for (const url of [route, route + '?format=lightweight']) {
      const response = await app.inject(url)
      assert.equal(response.statusCode, 200)
      assert.deepEqual(response.rawPayload, original)
      assert.equal(response.headers['x-harnessgrad-sha256'], run.delivery?.archiveSha256)
    }
    const report = await app.inject(route + '?format=report')
    assert.equal(report.json().archiveSha256, run.delivery?.archiveSha256)
    assert.equal(report.json().task.status, 'pass')
    assert.doesNotMatch(report.body, /private|offline-fixture|candidateVerdict|executionIds/)
    const env = await app.inject(route + '?format=environment')
    assert.equal(env.statusCode, 200)
    assert.notEqual(env.headers['x-harnessgrad-sha256'], run.delivery?.archiveSha256)
    const files = unzipSync(env.rawPayload)
    assert.equal(strFromU8(files['project/.agents/skills/demo/SKILL.md']), run.skill?.markdown)
    assert.deepEqual(Buffer.from(files['lightweight.zip']), original)
    assert.equal((await app.inject(route + '?format=standalone')).statusCode, 409)
    assert.equal((await app.inject(route + '?format=other')).statusCode, 400)
    assert.deepEqual(db.archive(run.id), original)
  } finally {
    await app.close()
    await flow.close()
  }
})

test('a lost installation seal prevents publishing a cached passing verdict on a removal retry', async t => {
  const { db, attempt, answers } = await fixture(t)
  const interrupted = await attempt({ remove: true })
  const trialId = interrupted.delivery!.trials![0].executionIds!.candidate
  const seal = interrupted.executionHistory!.find(ticket => ticket.id === trialId)!.receipt!
  rmSync(join(db.environmentRoot, sha256(interrupted.id), 'objects', seal.evidenceDigest))
  const resumed = await attempt()
  assert.equal(resumed.stage, 'failed')
  assert.match(resumed.error!, /证据/)
  assert.equal(resumed.downloadUrl, undefined)
  assert.deepEqual(answers, ['first', 'second'])
})
