import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAnswers, prepareSeal } from '../src/acceptance-seal.ts'
import { caseTools } from '../src/acceptance-cases.ts'
import { digest } from '../src/execution.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'
import type { Execution } from '../src/project-contract.ts'
import type { Comparison, Run } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition, type AcceptanceSpace } from '../src/acceptance-contract.ts'
import { registerRisks, riskPreflight, riskState } from '../src/acceptance-risks.ts'
import { reviewFileProbe } from '../src/file-probes.ts'
import { CheckIssue } from '../src/trials.ts'
import { ReviewIssue } from '../src/review-session.ts'
import { blindControls } from '../src/evaluation/blind-controls.ts'
import { currentGrading, evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { reviewedRiskBinding } from '../src/evaluation/risk-binding.ts'

const ctx = {
  model: { apiKey: 'synthetic', baseUrl: '', model: 'offline' },
  signal: new AbortController().signal,
  grade: async () => assert.fail('unexpected model call'),
}
const conditions: AcceptanceCondition[] = ['alphabetical', 'first name'].map((requirement, i) => ({
  id: 'C' + (i + 1), kind: 'behavior', requirement, description: 'list', method: 'check', status: 'missing',
}))
const base = { purpose: 'required', conditionId: 'C1', scope: 'joint', hypothesis: 'keep input order' }
const names = 'names.csv'
const first = 'first.csv'
const changes = [
  { path: names, replace: 'name\nB\nA\n' },
  { path: first, replace: 'name\nB\n' },
]
const wrong = { changes, riskId: 'H1', derivation: 'Keeping input order puts B first.' }
const plan = { items: [{ conditionIds: ['C1', 'C2'] }, { conditionIds: ['C1'] }] }
function fixture(raw: unknown = [base]) {
  const space = { conditions } as AcceptanceSpace
  space.risks = registerRisks(space, raw, plan)
  return space
}

async function prepare(
  space: AcceptanceSpace, contrasts: unknown[], sequence = 'B\nA', planId = 'V1', pending: string[] = [],
) {
  const requirements = conditions.map(conditionTitle)
  const sorted = sequence.split('\n').sort()
  const row: Comparison = {
    planId, planSample: 1, kind: 'validation', source: 'user',
    check: {
      label: 'names', purpose: 'sort', prompt: 'Report sorted names and first name.', expected: '', match: 'exact',
      fileTask: {
        inputs: { 'raw.csv': 'name\n' + sequence + '\n' },
        outputs: { [names]: 'name\n' + sorted.join('\n') + '\n', [first]: 'name\n' + sorted[0] + '\n' },
      },
    },
  }
  row.review = await reviewFileProbe({
    ...ctx, check: row.check, goal: 'sort', previous: [], requirements,
    risks: space.risks?.map(risk => ({ ...risk, requirement: 1 })),
  }, async () => ({
    evidence: 'accept', information: 'accept', independence: 'accept', answer: 'accept', format: 'accept',
    origins: [1, 2].map(requirement => ({
      requirement, method: 'original', records: [{ source: 'inputs/raw.csv', lines: [2, 3] }],
    })),
    contrasts,
  }))
  if (pending.length) row.review.pendingEvidence = pending.map(riskId => ({ code: 'file', path: 'contrasts.0', riskId }))
  const record = await prepareGrading(row, ctx)
  assert.equal(record.status, 'validated', record.reason)
  return row
}

async function answer(row: Comparison) {
  row.original = { output: '', artifacts: row.check.fileTask!.outputs, durationMs: 1, skillRead: null }
  ;[row.originalVerdict] = await evaluateAnswers(row, ['original'], ctx)
  assert.equal(row.originalVerdict.status, 'pass')
  return row
}

test('each independent hypothesis is locked and must have its own evidence', async () => {
  const { hypothesis, ...rest } = base
  const raw = [{ ...rest, hypotheses: [hypothesis, 'descending order'], targetFiles: [names, first] }]
  const space = fixture(raw)
  assert.deepEqual(space.risks!.map(r => [r.id, r.hypothesis]), [['H1', hypothesis], ['H2', 'descending order']])
  assert.deepEqual(registerRisks(space, raw, plan), space.risks)
  for (const item of [
    { ...base, hypotheses: ['two'] }, { ...rest, hypotheses: [] }, { ...rest, hypotheses: ['dup', ' dup '] },
    { ...base, planIds: ['V3'] }, { ...base, conditionId: 'C2', planIds: ['V2'] },
    { ...base, targetFiles: [names], criterion: '@file:' + first },
  ]) assert.throws(() => fixture([item]), CheckIssue)
  const state = (row: Comparison) => riskState([row], 'original', space)
  const single = await answer(await prepare(space, [wrong]))
  assert.deepEqual(state(single).map(r => r.status), ['joint', 'unverified'])
  const joint = await prepare(space, [wrong, {
    ...wrong, riskId: 'H2', derivation: 'Descending order also yields B then A.',
  }, { ...wrong, changes: [changes[0]] }])
  assert.equal(joint.review!.controls!.length, 3)
  assert.deepEqual(riskPreflight(joint, space), { conflicts: [], missing: [] })
  assert.ok(state(joint).every(r => r.open))
  await answer(joint)
  assert.deepEqual(state(joint).map(r => r.status), ['verified', 'joint'])
  assert.deepEqual(state(joint).map(r => r.checks.map(c => c.negative)), [[2, 3], [2]])
  assert.deepEqual(state(joint)[1].checks[0].targets, ['@file:' + names, '@file:' + first])
  assert.equal(state(joint).some(r => r.open), false)
})

test('a whole-answer rejection needs the original specific file checks and cannot isolate the cause', async () => {
  const space = fixture()
  const row = await answer(await prepare(space, [wrong]))
  const state = (r: Comparison, s = space) => riskState([r], 'original', s)[0]
  assert.equal(state(row).status, 'joint')
  assert.equal(state(row, fixture([{ ...base, scope: 'isolated' }])).open, true)
  for (const change of [
    (r: Comparison) => { delete r.grading!.riskBinding },
    (r: Comparison) => { r.grading!.checks[1].actual['@file:' + names] = 'pass' },
    (r: Comparison) => { delete r.grading!.checks[1].expected['@file:' + names] },
    (r: Comparison) => { r.grading!.checks[1].source = 'author' },
    (r: Comparison) => { r.grading!.checks[1].actual['@delivery'] = 'fail' },
    (r: Comparison) => { r.review!.origins![0].contrast!.criterion = '@file:' + first },
    (r: Comparison) => { r.review!.origins![0].contrast!.targets = ['@file:' + names] },
    (r: Comparison) => { r.review!.controls![1].artifacts![first] = 'different' },
  ]) {
    const updated = structuredClone(row)
    change(updated)
    assert.equal(state(updated).open, true)
  }
  for (const edits of [
    [changes[1]], [{ path: names, replace: 'wrong-heading\nA\nB\n' }, changes[1]],
    [{ path: names, replace: 'name\nextra,column\n' }, changes[1]],
  ]) await assert.rejects(prepare(space, [{ ...wrong, criterion: 'Q1', changes: edits }]), ReviewIssue)
  const pinned = fixture([{ ...base, targetFiles: [names] }])
  await assert.rejects(prepare(pinned, [{ ...wrong, changes: [changes[1]] }]), ReviewIssue)
  await assert.rejects(prepare(pinned, [{ ...wrong, changes: [changes[0]], criterion: '@file:' + first }]), ReviewIssue)
})

test('routine inputs never renew a witnessed risk, explicitly named groups each need a witness', async () => {
  for (const grouped of [true, false]) {
    const space = fixture([grouped ? { ...base, planIds: ['V1', 'V2'] } : base])
    const first = await answer(await prepare(space, [wrong]))
    const routine = await answer(await prepare(space, [], 'C\nD', 'V2'))
    const same = await answer(await prepare(space, [{ ...wrong, changes: [] }], 'E\nF', 'V2'))
    const state = (...rows: Comparison[]) => riskState(rows, 'original', space)[0]
    assert.deepEqual(riskPreflight(routine, space), { conflicts: [], missing: [] })
    assert.deepEqual(riskPreflight(same, space), { conflicts: [], missing: [] })
    assert.equal(state(first, routine, same).open, grouped)
    assert.equal(state(first, routine, same).checks.at(-1)?.status, 'indistinguishable')
    const next = await answer(await prepare(space, [{ ...wrong, changes: [
      { path: names, replace: 'name\nH\nG\n' }, { path: 'first.csv', replace: 'name\nH\n' },
    ] }], 'H\nG', 'V2'))
    assert.equal(state(first, routine, next, same).open, false)
    next.usedInReview = [1]
    assert.equal(state(first, routine, next, same).open, grouped)
  }
})

test('blind controls only add private evidence on the original locked version', async () => {
  const space = fixture([{ ...base, targetFiles: [names, first] }])
  const row = await prepare(space, [], 'B\nA', 'V1', ['H1'])
  assert.deepEqual(riskPreflight(row, space, ['H1']), { conflicts: [], missing: ['H1'] })
  const snapshot = structuredClone(row)
  for (const invalid of [
    { riskId: 'H99' }, { changes: [] }, { changes: [{ path: names, find: 'unknown', replace: 'x' }] },
    { criterion: '@file:missing' }, { derivation: '' }, { positive: 1 }, { version: 'stale' },
  ]) await assert.rejects(blindControls(row, space, { ...wrong, ...invalid }, ctx), CheckIssue)
  const result = await blindControls(row, space, wrong, ctx)
  assert.deepEqual(row, snapshot)
  const ready = { ...row, ...result }
  assert.equal(currentGrading(ready, ctx), true)
  assert.equal(reviewedRiskBinding(ready), true)
  assert.equal(ready.grading.version, row.grading!.version)
  assert.deepEqual(ready.grading.methods, row.grading!.methods)
  assert.deepEqual(ready.grading.checks, row.grading!.checks)
  assert.deepEqual(ready.review.controls, row.review!.controls)
  assert.deepEqual(riskPreflight(ready, space, ['H1']), { conflicts: [], missing: [] })
  assert.equal(riskState([ready], 'original', space)[0].open, true)
  await assert.rejects(blindControls(ready, space, wrong, ctx), CheckIssue)
  await answer(ready)
  assert.equal(riskState([ready], 'original', space)[0].status, 'joint')
  await assert.rejects(blindControls(ready, space, wrong, ctx), CheckIssue)
  ready.review.origins![0].supplements![0].checks[0].passed = false
  assert.equal(riskState([ready], 'original', space)[0].open, true)
})

test('supplemental checks cannot recover a missing or reused input witness', async () => {
  const space = fixture()
  const row = await prepare(space, [], 'B\nA', 'V1', ['H1'])
  for (const missing of ['records', 'origin', 'independent'] as const) {
    const copy = structuredClone(row)
    if (missing === 'records') copy.review!.origins![0].records = []
    if (missing === 'origin') copy.review!.origins!.shift()
    if (missing === 'independent') copy.review!.independentCoverage = []
    delete copy.grading
    await prepareGrading(copy, ctx)
    assert.deepEqual(riskPreflight(copy, space, ['H1']), { conflicts: [], missing: [] })
    await assert.rejects(blindControls(copy, space, wrong, ctx), CheckIssue)
    assert.equal(riskState([await answer(copy)], 'original', space)[0].open, true)
  }
  await assert.rejects(blindControls(row, space, { ...wrong, criterion: 'Q1', changes: [changes[1]] }, ctx), CheckIssue)
  await assert.rejects(blindControls(row, space, { ...wrong, criterion: '@delivery' }, ctx), CheckIssue)
})

test('isolated checks stay pending after a joint rejection and accept a targeted correction', async () => {
  const space = fixture([{ ...base, scope: 'isolated', criterion: '@file:' + names }])
  const row = await prepare(space, [], 'B\nA', 'V1', ['H1'])
  await assert.rejects(blindControls(row, space, wrong, ctx), CheckIssue)
  const result = await blindControls(row, space, { ...wrong, changes: [changes[0]] }, ctx)
  const ready = await answer({ ...row, ...result })
  assert.equal(riskState([ready], 'original', space)[0].status, 'verified')
})

test('only the original sealed submission can be graded after a blind supplemental control', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hg-private-control-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const space: AcceptanceSpace = {
    ...fixture(), id: 'private', candidate: 0, cases: [], proofs: [], notes: [], status: 'running',
  }
  const row = await prepare(space, [], 'B\nA', 'V1', ['H1'])
  const run: Run = {
    id: 'one', mode: 'offline', stage: 'validating', planner: 'local', actor: 'local',
    title: 'offline', goal: 'sort', harnessVersion: '1', activities: [], createdAt: 1, updatedAt: 1,
    comparisons: [row], acceptance: space, reservedDrafts: [{ issue: 'private-repair-text' }],
  }
  const seal = prepareSeal(run, row)!
  assert.deepEqual(seal.risks, ['H1'])
  const altered = structuredClone(row)
  delete altered.review!.pendingEvidence
  assert.throws(() => prepareSeal(run, altered))
  const operationId = crypto.randomUUID()
  const { answer: body, receipt } = await runWorkspace({
    root, projectId: run.id, operationId, attemptId: operationId,
    version: digest('machine'), prompt: row.check.prompt,
  }, async () => ({ output: 'sealed-output', artifacts: row.check.fileTask!.outputs, skillRead: null }))
  const expected = { ...body, durationMs: 12 }
  const ticket = {
    id: 'recovered', scope: 'validation', side: 'original', status: 'reused',
    reusedFrom: { runId: run.id, id: operationId }, retryOf: operationId,
    receipt, version: receipt.version, answerDigest: digest(expected), grading: row.grading!.version,
  } as Execution
  row.executionIds = { original: ticket.id }
  seal.durations.original = 12
  run.executionHistory = [ticket]
  const receipts = new Map([[ticket.id, ticket]])
  assert.throws(() => openAnswers(run, row, root, receipts))
  const snap = consoleSnapshot(run, { planner: ctx.model, actor: ctx.model } as Runtime)
  assert.equal(snap.acceptance!.progress?.sealedCases, 1)
  assert.equal(snap.comparisons![0].sealed, true)
  assert.doesNotMatch(JSON.stringify(snap), /sealed-output|private-repair-text|recovered/)
  let opened = 0
  const tools = caseTools(run, space, {
    grading: ctx, checkIndependent: async () => assert.fail(),
    execute: async c => {
      const tampered = structuredClone(c)
      tampered.seal!.durations.original = 0
      assert.throws(() => openAnswers(run, tampered, root, receipts))
      openAnswers(run, c, root, receipts)
      assert.deepEqual(c.original, expected)
      ;[c.originalVerdict] = await evaluateAnswers(c, ['original'], { ...ctx, receipts: run.executionHistory })
      opened++
    },
  }, t.signal, () => {}, 'synthetic-secret')
  const call = (name: string, args: object) =>
    tools.find(t => t.name === name)!.execute({ comparison: 1, ...args })
  const version = row.grading!.version
  assert.doesNotMatch(JSON.stringify(await call('inspect_sealed', {})), /sealed-output|recovered/)
  await assert.rejects(async () => call('complete_controls', { ...wrong, version: 'changed' }), CheckIssue)
  await call('complete_controls', { ...wrong, version })
  assert.equal(opened, 1)
  assert.equal(row.grading!.version, version)
  assert.equal(row.seal, undefined)
  assert.equal(row.originalVerdict?.status, 'pass')
  await assert.rejects(async () => call('complete_controls', { ...wrong, version }), CheckIssue)
})

const supplemental = {
  comparison: 1, riskId: 'H1', criterion: 'order', positive: 1, negative: 2, derivation: wrong.derivation,
  tests: [
    { name: 'sorted', output: 'private-good', expected: { order: 'pass', count: 'pass' } },
    { name: 'unsorted', output: 'private-bad', expected: { order: 'fail' } },
  ],
}

async function modelCase() {
  const space: AcceptanceSpace = {
    ...fixture(), id: 'private', candidate: 0, cases: [], proofs: [], notes: [], status: 'running',
  }
  const requirement = conditionTitle(conditions[0])
  const row: Comparison = {
    planId: 'V1', planSample: 1, kind: 'validation', source: 'user',
    check: {
      label: 'names', purpose: 'sort', prompt: 'Sort B and A', expected: 'A B', match: 'rubric',
      scoring: { criteria: ['order', 'count'].map(id => ({ id, requirement, kind: 'model', expected: id })) },
    },
    review: {
      status: 'accept', reason: 'reviewed', covers: [requirement], independentCoverage: [requirement],
      origins: [{ requirement, method: 'original', records: [{ source: 'prompt', lines: [1], digest: digest('B A') }] }],
      pendingEvidence: [{ code: 'missing', path: 'contrasts.0', riskId: 'H1' }],
    },
  }
  const run: Run = {
    id: 'one', mode: 'offline', stage: 'validating', planner: 'local', actor: 'local',
    title: 'offline', goal: 'sort', harnessVersion: '1', activities: [], createdAt: 1, updatedAt: 1,
    comparisons: [row], acceptance: space,
  }
  assert.equal((await prepareGrading(row, ctx)).status, 'validated')
  assert.deepEqual(prepareSeal(run, row)!.risks, ['H1'])
  return run
}

function blindAttempt(
  run: Run, grade: NonNullable<import('../src/evaluation/engine.ts').GradingContext['grade']>,
  signal = ctx.signal, log: (message: string) => void = () => {},
) {
  const tools = caseTools(run, run.acceptance!, {
    grading: { ...ctx, grade, signal }, checkIndependent: async () => assert.fail(), execute: async () => {},
  }, signal, log, 'synthetic-secret')
  return {
    inspect: () => tools.find(t => t.name === 'inspect_sealed')!.execute({ comparison: 1 }),
    submit: async (proposal = supplemental) => tools.find(t => t.name === 'complete_controls')!.execute({
      ...proposal, version: run.comparisons![0].grading!.version,
    }),
  }
}

test('a paused blind check keeps only valid model judgments and resumes across two restarts', async () => {
  const run = await modelCase()
  const calls: string[] = []
  const before = structuredClone(run.comparisons![0])
  const abort = new AbortController()
  let saved = ''
  const first = blindAttempt(run, async ({ check }) => {
    calls.push(check.expected)
    if (check.expected === 'count') abort.abort()
    return [{ status: 'pass', reason: 'private-judge-explanation' }]
  }, abort.signal, () => { saved = JSON.stringify(run) })
  await assert.rejects(first.submit(), { name: 'AbortError' })
  assert.deepEqual(calls, ['order', 'count'])
  assert.equal(saved, JSON.stringify(run))
  const row = run.comparisons![0]
  assert.deepEqual(row.review, before.review)
  assert.deepEqual(row.grading, before.grading)
  assert.ok(row.seal!.pendingControls)
  assert.doesNotMatch(JSON.stringify(row.seal), /private-|sorted|count|order/)
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(run, { actor: ctx.model, planner: ctx.model } as Runtime)),
    /pendingControls|private-|sorted/)
  const restored: Run = JSON.parse(saved)
  const second = blindAttempt(restored, async ({ check, outputs }) => {
    calls.push(check.expected)
    if (outputs[0] === 'private-bad') throw Error('offline interruption')
    return [{ status: 'pass', reason: 'correct' }]
  })
  assert.doesNotMatch(JSON.stringify(await second.inspect()), /pendingControls|private-/)
  await assert.rejects(second.submit(), /offline interruption/)
  assert.deepEqual(calls, ['order', 'count', 'count', 'order'])
  const resumed: Run = JSON.parse(JSON.stringify(restored))
  await blindAttempt(resumed, async ({ check, outputs }) => {
    calls.push(check.expected)
    assert.equal(outputs[0], 'private-bad')
    return [{ status: 'fail', reason: 'wrong order' }]
  }).submit()
  assert.deepEqual(calls, ['order', 'count', 'count', 'order', 'order'])
  const completed = resumed.comparisons![0]
  const checks = completed.review!.origins![0].supplements![0].checks
  assert.deepEqual(checks[0].retained, ['order', 'count'])
  assert.deepEqual(checks[1].triggered, ['order'])
  assert.equal(checks[0].reusedFrom, before.grading!.version)
  assert.equal(completed.seal!.pendingControls, undefined)
  assert.equal(reviewedRiskBinding(completed), true)
  assert.equal(completed.original, undefined)
})

test('a failed blind pair never credits a mismatch, a different sample or an altered receipt', async () => {
  const run = await modelCase()
  const row = run.comparisons![0]
  await assert.rejects(blindAttempt(run, async () => [{ status: 'pass', reason: 'wrong negative' }]).submit(), CheckIssue)
  assert.equal(row.review!.origins![0].supplements, undefined)
  const pending = row.seal!.pendingControls!
  const calls: string[] = []
  const resume = (r: Run) => blindAttempt(r, async ({ outputs, check }) => {
    calls.push(check.expected)
    return [{ status: outputs[0] === 'private-bad' ? 'fail' : 'pass', reason: 'offline' }]
  })
  const altered = structuredClone(supplemental)
  altered.tests[0].output = 'other-good'
  await resume(structuredClone(run)).submit(altered)
  assert.deepEqual(calls.splice(0), ['order', 'count', 'order'])
  await resume(structuredClone(run)).submit()
  assert.deepEqual(calls.splice(0), ['order'])
  const hashes = Object.values(pending)[0]
  const [one, two] = Object.keys(hashes)
  hashes[one] = hashes[two]
  await resume(run).submit()
  assert.deepEqual(calls, ['order', 'order'])
})

test('invalid, inconclusive and late model replies never become blind progress', async () => {
  for (const result of [
    { status: 'pass' as const, invalidCriterion: 'bad', reason: 'invalid' },
    { status: 'uncertain' as const, reason: 'unknown' },
    undefined,
  ]) {
    const run = await modelCase()
    const row = run.comparisons![0]
    const attempt = blindAttempt(run, async ({ check }) => {
      if (!result) run.acceptance!.status = 'preparing'
      if (check.expected === 'count') throw Error('pause')
      return [result ?? { status: 'pass', reason: 'late reply' }]
    })
    await assert.rejects(attempt.submit())
    assert.equal(row.seal!.pendingControls, undefined)
    assert.equal(row.review!.origins![0].supplements, undefined)
  }
})
