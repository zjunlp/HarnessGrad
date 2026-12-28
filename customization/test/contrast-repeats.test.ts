import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run, Skill } from '../contract.ts'
import { deliverBundle } from '../src/delivery.ts'
import { contrastReport } from '../src/contrast.ts'
import { runExperiment, type Engines } from '../src/experiment.ts'
import { Records } from '../src/records.ts'

const part = (name: string): Skill => ({
  name,
  summary: name,
  markdown: '---\nname: ' + name + '\ndescription: Ticket routing\n---\nRoute tickets.\n',
})
const full = [part('table'), part('rules')]

function trial(id: string, before = 'A', after = 'B'): Run {
  const answer = (output: string) => ({ output, skillRead: true, skillReads: ['table'], durationMs: 1 })
  const grade = (output: string) => ({
    status: output === 'A' ? ('pass' as const) : ('fail' as const),
    reason: 'test',
  })
  const row: Comparison = {
    kind: 'ablation',
    source: 'history',
    check: { prompt: 'ticket', expected: 'A', purpose: 'route', label: 'test', match: 'exact' },
    original: answer(before),
    originalVerdict: grade(before),
    candidate: answer(after),
    candidateVerdict: grade(after),
  }
  return {
    id,
    parentId: 'parent',
    projectId: 'project',
    reuseSkill: true,
    variant: { remove: ['table'] },
    skills: full.slice(1),
    comparisons: [row],
    trial: row.check.prompt,
    policy: 'specified',
    title: 'route',
    goal: 'route tickets',
    mode: 'offline',
    executionEnvironment: 'fixture-environment',
    stage: 'ready',
    actor: 'fixture',
    planner: 'fixture',
    harnessVersion: 'test',
    activities: [],
    createdAt: 1,
    updatedAt: 1,
  }
}

test('reports distinguish a source change from a deployment change and ignore reads of removed components', () => {
  const rows = trial('one').comparisons!
  const removed = contrastReport(0, full, full.slice(1), rows)
  assert.equal(removed.scope, 'single')
  assert.deepEqual(removed.checks[0].before, ['table'])
  assert.deepEqual(removed.checks[0].after, [])
  const copy = full.map((s) => ({ ...s, origin: { id: 'other/' + s.name, version: '1' } }))
  assert.equal(contrastReport(0, full, copy, rows).scope, 'sourceOnly')
  assert.equal(contrastReport(0, full, full, rows).scope, 'unchanged')
  assert.equal(contrastReport(0, full, [part('other')], rows).scope, 'joint')
})

test('component comparisons report only the current run and keep previous results accessible', async (t) => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const parent = {
    ...trial('parent'),
    parentId: undefined,
    skills: full,
    reuseSkill: false,
    variant: undefined,
  }
  parent.comparisons![0].kind = 'development'
  const model = { model: 'fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fixture-key' }
  const status = {
    available: true,
    mode: 'offline' as const,
    actor: 'fixture',
    planner: 'fixture',
    harnesses: [],
    example: { goal: parent.goal, trial: 'ticket' },
  }
  const unexpected = async (): Promise<never> => assert.fail('unexpected engine call')
  let dispatches = 0
  const replay = async (id: string, pass: boolean) => {
    const run = { ...trial(id), executionEnvironment: undefined, comparisons: undefined, attempts: [], stage: 'planning' as const }
    const engines: Engines = {
      session: unexpected,
      designChecks: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      designTool: () => assert.fail('unexpected proposal'),
      actors: { codex: {
        answer: async ({ skills }) => {
          dispatches++
          return { output: pass || skills?.length === 2 ? 'A' : 'B', skillRead: true }
        },
        verify: async () => {},
      } },
      grade: async ({ outputs }) =>
        outputs.map((o) => ({ status: o === 'A' ? 'pass' : 'fail', reason: 'test' })),
    }
    await runExperiment(
      run,
      parent,
      { planner: model, actor: model, status },
      engines,
      records,
      new AbortController().signal,
    )
    return records.get(id)!
  }
  // An in-memory snapshot alone cannot authorize a historical replay.
  const missing = await replay('missing', true)
  assert.equal(missing.stage, 'failed')
  assert.equal(dispatches, 0)
  assert.ok(!missing.executionHistory?.some(e => e.status === 'completed'))
  records.put(parent, await deliverBundle(full, parent.harnessVersion, t.signal, async () => {}))
  const runOnce = async (id: string, pass: boolean) => {
    const saved = await replay(id, pass)
    assert.equal(saved.stage, 'ready', saved.error)
    return saved.contrasts![0].report.checks[0]
  }
  const initial = await runOnce('first', false)
  assert.equal(initial.outcome, 'loss')
  const first = records.get('first')
  assert.equal((await runOnce('second', true)).outcome, 'bothPass')
  const last = await runOnce('third', false)
  assert.equal(last.outcome, 'loss')
  assert.ok(!('repeats' in last))
  assert.deepEqual(records.get('first'), first)
})
