import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run, Skill } from '../contract.ts'
import { contrastReport } from '../src/contrast.ts'
import { publicRepetitions, replayReport } from '../src/contrast-repeats.ts'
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

test('only completed replays of the same parent, environment, bytes, provenance and full case can repeat', () => {
  const current = trial('now')
  const altered = trial('altered')
  altered.comparisons![0].check.expected = 'revised rule'
  const validation = trial('hidden')
  validation.comparisons![0].kind = 'validation'
  const changes: Partial<Run>[] = [
    { projectId: 'foreign' },
    { parentId: 'different' },
    { stage: 'failed' },
    { reuseSkill: false },
    { variant: undefined },
    { actor: 'different' },
    { planner: 'different' },
    { modelRoute: 'different' },
    { harness: 'pi' },
    { harnessVersion: 'different' },
    { policy: 'trial' },
    { skills: [{ ...full[1], markdown: 'different' }] },
    { skills: [{ ...full[1], origin: { id: 'other/rules', version: '2' } }] },
  ]
  const history = changes.map((change, i) => ({ ...trial(String(i)), ...change }))
  history.push(altered, validation, structuredClone(current))
  assert.equal(replayReport(current, full, history).checks[0].repeats, undefined)
  const older = trial('old', 'A', 'A')
  const uncertain = trial('incomplete')
  delete uncertain.comparisons![0].candidate
  history.push(older, structuredClone(older), uncertain)
  assert.deepEqual(replayReport(current, full, history).checks[0].repeats, {
    gain: 0,
    loss: 1,
    bothPass: 1,
    bothFail: 0,
    unresolved: 1,
    scoringConflict: false,
    varied: true,
  })
})

test('inconsistent grades invalidate only affected text pairs and do not turn into apparent fluctuations', () => {
  const current = trial('current', 'A', 'C')
  current.comparisons![0].originalVerdict!.status = 'fail'
  const prior = trial('prior')
  const other = trial('other', 'B', 'C')
  const snapshot = structuredClone([current, prior, other])
  const check = replayReport(current, full, [prior, other]).checks[0]
  assert.equal(check.outcome, 'bothFail')
  assert.deepEqual(check.repeats, {
    gain: 0,
    loss: 0,
    bothPass: 0,
    bothFail: 1,
    unresolved: 2,
    scoringConflict: true,
    varied: false,
  })
  assert.deepEqual([current, prior, other], snapshot)
  for (const run of [current, prior]) {
    const row = run.comparisons![0]
    row.kind = 'validation'
    row.check.fileTask = { inputs: {}, outputs: { 'grade.txt': 'PRIVATE' } }
  }
  const file = replayReport(current, full, [prior])
  assert.equal(file.checks[0].repeats?.scoringConflict, false)
  assert.equal(file.checks[0].repeats?.varied, true)
  assert.doesNotMatch(JSON.stringify(file), /PRIVATE/)
  assert.equal(publicRepetitions([current, prior]).size, 0)
  for (const run of [current, prior]) {
    const row = run.comparisons![0]
    row.original!.artifacts = { 'grade.txt': 'same output' }
    row.candidate!.artifacts = { 'grade.txt': 'different output' }
  }
  const files = replayReport(current, full, [prior]).checks[0]
  assert.equal(files.repeats?.scoringConflict, true)
  assert.equal(files.repeats?.unresolved, 2)
  assert.doesNotMatch(JSON.stringify(files), /same output|different output/)
  prior.comparisons![0].original!.extraArtifactCount = 1
  assert.equal(replayReport(current, full, [prior]).checks[0].repeats?.scoringConflict, false)
})

test('offline replays retain raw snapshots and count each paired trial once, excluding reinstall checks', async (t) => {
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
  const runOnce = async (id: string, pass: boolean) => {
    const run = { ...trial(id), comparisons: undefined, attempts: [], stage: 'planning' as const }
    const engines: Engines = {
      session: unexpected,
      designChecks: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      designTool: () => assert.fail('unexpected proposal'),
      answer: async ({ skills }) => ({ output: pass || skills?.length === 2 ? 'A' : 'B', skillRead: true }),
      grade: async ({ outputs }) =>
        outputs.map((o) => ({ status: o === 'A' ? 'pass' : 'fail', reason: 'test' })),
      verify: async () => {},
    }
    await runExperiment(
      run,
      parent,
      { planner: model, actor: model, status },
      engines,
      records,
      new AbortController().signal,
    )
    const saved = records.get(id)!
    assert.equal(saved.stage, 'ready', saved.error)
    return saved.contrasts![0].report.checks[0]
  }
  assert.equal((await runOnce('first', false)).repeats, undefined)
  const first = records.get('first')
  assert.equal((await runOnce('second', true)).repeats?.varied, true)
  const third = await runOnce('third', false)
  assert.deepEqual(third.repeats, {
    gain: 0,
    loss: 2,
    bothPass: 1,
    bothFail: 0,
    unresolved: 0,
    scoringConflict: false,
    varied: true,
  })
  assert.deepEqual(records.get('first'), first)
})
