import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https, { type RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import type { AgentStep, Run } from '../contract.ts'
import { example } from '../src/config.ts'
import { designTool } from '../src/designer.ts'
import { runExperiment, type Engines } from '../src/experiment.ts'
import { Records } from '../src/records.ts'
import { recordStep, stepInput } from '../src/step-observation.ts'

const key = 'offline-model-key'
function fixture(): Run {
  return {
    id: 'fixture',
    mode: 'offline',
    stage: 'planning',
    harnessVersion: 'fixture',
    planner: 'fixture',
    actor: 'fixture',
    title: 'Order IDs',
    goal: 'Keep leading zeros', goalAllowOutboundSearch: true,
    trial: 'Sort this list',
    policy: 'trial',
    createdAt: 0,
    updatedAt: 0,
    activities: [],
  }
}

function step(tool: string): AgentStep {
  return { tool, summary: tool, startedAt: 1 }
}

test('author explanations are optional, filtered, and stripped before performing the task', () => {
  const run = fixture()
  run.validation = { prompt: 'held-out case', expected: 'private value' }
  const plan = stepInput(run, key, 'prepare_trial', {
    understanding: 'Keep leading zeros',
    next: 'Compare the original and the corrected version',
  })
  assert.deepEqual(plan.args, {})
  assert.equal(plan.notes.understanding, run.goal)
  assert.equal(plan.notes.next, 'Compare the original and the corrected version')
  const edit = stepInput(run, key, 'propose_candidate', { reason: 'Fix formatting', next: 'Retest' })
  assert.deepEqual(edit.args, { reason: 'Fix formatting' })
  assert.equal(edit.notes.detail, 'Fix formatting')
  for (const value of [
    key,
    'Bearer sk-1234567890abcdef',
    'sk-1234567890abcdef',
    '-----BEGIN PRIVATE KEY-----',
    '/home/private/data',
  ]) {
    const { notes } = stepInput(run, key, 'prepare_trial', { understanding: value, next: value })
    assert.equal(notes.next, undefined)
    assert.equal(notes.understanding, undefined)
  }
  // Ordinary technical prose and sandbox paths are preserved without word-form censorship.
  for (const safe of ['<think>hidden</think>', 'token: 512', 'password: required', '/tmp/out.csv']) {
    const { notes } = stepInput(run, key, 'prepare_trial', { understanding: safe, next: safe })
    assert.equal(notes.understanding, safe)
    assert.equal(notes.next, safe)
  }
  // Author explanations are not censored by incidental word overlap with held-out materials (Plan Section 4.2).
  assert.equal(stepInput(run, key, 'prepare_trial', { understanding: 'held-out case' }).notes.understanding, 'held-out case')
})

test('public search projections keep every safe candidate and a plain summary without raw responses', () => {
  const run = fixture()
  const search = step('search_public_web')
  const snippet = 'Long published abstract. '.repeat(40).trim()
  const results = Array.from({ length: 12 }, (_, index) => ({
    title: 'Article ' + index,
    url: 'https://example.org/' + index,
    snippet,
    debug: 'not-for-console',
  }))
  recordStep(
    search,
    run,
    key,
    { query: 'ocean wave' },
    {
      provider: 'Example',
      results: [
        ...results,
        { url: 'https://user:pass@example.org', title: 'private' },
        { url: 'https://example.org?api_key=abc', title: 'private' },
        { url: 'https://example.org/', title: key },
      ],
    },
  )
  assert.equal(search.query, 'ocean wave')
  assert.equal(search.total, 15)
  assert.equal(search.items?.length, results.length)
  assert.equal(search.items?.at(-1)?.summary, snippet)
  assert.doesNotMatch(JSON.stringify(search), /private|not-for-console|offline-model-key/)
})

test('links point only to recorded evidence, including mounted sources and research findings', () => {
  const run = fixture()
  run.sources = [{ id: 'S', title: 'research', url: 'https://example.org', excerpt: 'excerpt' }]
  run.evidence = [
    { id: 'E', at: 3, kind: 'analysis', title: 'calculation', excerpt: '42', sourceIds: ['S', 'missing'] },
  ]
  run.findings = [
    { id: 'F', at: 4, claim: 'claim', rationale: 'review', relation: 'supports', evidenceId: 'E' },
  ]
  const calculation = step('analyze_python')
  run.researchJobs = [{ id: 'J', tool: calculation.tool, startedAt: 1, status: 'running' }]
  recordStep(calculation, run, key, { code: 'private code' }, { job: run.researchJobs[0] })
  assert.equal(calculation.jobId, 'J')
  assert.match(calculation.result!, /后台/)
  assert.doesNotMatch(calculation.result!, /打印|已完成/)
  const read = step('wait_research_job')
  const job = run.researchJobs[0]
  job.status = 'done'
  recordStep(read, run, key, { id: 'J' }, { job, result: { evidenceId: 'E', stdout: 'private stdout' } })
  assert.deepEqual(read.evidenceIds, ['E'])
  assert.deepEqual(read.sourceIds, ['S'])
  const finding = step('record_finding')
  recordStep(finding, run, key, {}, { finding: run.findings[0] })
  assert.equal(finding.findingId, 'F')
  assert.deepEqual(finding.evidenceIds, ['E'])
  assert.doesNotMatch(JSON.stringify([calculation, read, finding]), /private|missing/)
})

test('a late research completion updates the originating step, never the currently executing tool', async (t) => {
  const previous = process.env.HG_CUSTOMIZATION_RESEARCH
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  const records = new Records(':memory:')
  t.after(() => {
    records.close()
    if (previous === undefined) delete process.env.HG_CUSTOMIZATION_RESEARCH
    else process.env.HG_CUSTOMIZATION_RESEARCH = previous
  })
  const run = fixture()
  const model = { model: 'fixture', apiKey: key, baseUrl: 'https://example.invalid' }
  const status = {
    mode: run.mode,
    actor: model.model,
    planner: model.model,
    example,
    available: true,
    harnesses: [],
  }
  const replies: (() => void)[] = []
  t.mock.method(https, 'get', (_: RequestOptions, receive: Function) => {
    const n = replies.length
    const items = [{ DOI: '10.1234/study.' + n, title: ['Study ' + n] }]
    replies.push(() =>
      receive(
        Object.assign(Readable.from([JSON.stringify({ status: 'ok', message: { items } })]), {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    )
    return new EventEmitter()
  })
  const unexpected = async () => assert.fail('unexpected model call')
  const engines: Engines = {
    actors: { codex: { answer: async () => ({ output: 'observed', skillRead: null }), verify: unexpected } },
    createTask: unexpected,
    reviewTask: unexpected,
    grade: unexpected,
    designChecks: unexpected,
    designTool,
    session: async (session) => {
      const call = (name: string, args: Record<string, unknown>) =>
        session.tools.find((tool) => tool.name === name)!.execute(args)
      const [a, b] = await Promise.all(
        ['rivers', 'lakes'].map((query) => call('search_web', { query, background: true })),
      )
      const first = (a as { job: { id: string } }).job.id
      const second = (b as { job: { id: string } }).job.id
      replies[1]()
      await call('wait_research_job', { id: second })
      replies[0]()
      await call('wait_research_job', { id: first })
      await call('search_web', { query: 'Bearer offline-model-key', background: true })
      assert.equal(replies.length, 2)
      await call('prepare_trial', { understanding: run.goal, next: 'Check leading zeros' })
      await call('finish', { candidate: 0, reason: 'Retain baseline' })
    },
  }
  await runExperiment(run, undefined, { status, actor: model, planner: model }, engines, records, t.signal)
  assert.equal(run.stage, 'unchanged', run.error)
  const saved = records.get(run.id)!
  const [a, b, waitB, waitA, blocked, prepare, finish] = saved.steps!
  assert.equal(a.items?.[0].title, 'Study 0')
  assert.equal(b.items?.[0].title, 'Study 1')
  assert.equal(a.query, 'rivers')
  assert.equal(b.query, 'lakes')
  assert.equal(a.jobId, waitA.jobId)
  assert.equal(b.jobId, waitB.jobId)
  assert.equal(blocked.query, undefined)
  assert.equal(prepare.understanding, run.goal)
  assert.equal(prepare.next, 'Check leading zeros')
  assert.equal(prepare.caseNo, 1)
  assert.equal(finish.candidate, 0)
  assert.equal(new Set(saved.steps?.map(({ id }) => id)).size, 7)
  for (const item of saved.steps!) {
    assert.ok(item.id)
    assert.ok(
      saved.activities.some((event) => event.trace?.stepId === item.id && event.text === item.summary),
    )
  }
  assert.doesNotMatch(JSON.stringify([saved.steps, saved.activities]), /内部资料|offline-model-key/)
})
