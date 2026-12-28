import { publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Answer, Check, Comparison, Run } from '../contract.ts'
import { type AcceptanceCondition, conditionTitle } from '../src/acceptance-contract.ts'
import { workspace, addConditions } from '../src/acceptance-evidence.ts'
import { effectiveStatus } from '../src/assessment-score.ts'
import { designChecks, readCheck } from '../src/checks.ts'
import { coordinate } from '../src/coordinator.ts'
import { designTool } from '../src/designer.ts'
import { diagnose } from '../src/diagnosis.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { reviewedCheck } from '../src/protocol.ts'
import { coverageFields, reviewedCoverage } from '../src/evidence.ts'
import { independentRequirements } from '../src/evidence-overlap.ts'
import { digest, taskInput } from '../src/execution.ts'
import type { Engines } from '../src/experiment.ts'
import { observedEnvironment } from '../src/field/observed-environment.ts'
import { fieldSession } from '../src/field/session.ts'
import { checkFileContract, fileExamples } from '../src/file-probes.ts'
import type { Execution } from '../src/project-contract.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import type { IndependentDraft } from '../src/task-draft.ts'
import { publicTrialAnswer } from '../src/task-environment-context.ts'
import { createTask, reviewTask } from '../src/task-review.ts'
import { CheckIssue, trials } from '../src/trials.ts'

const profile = {
  id: 'inventory', title: '库存', description: '查库存并保留指定数量。',
  components: [{ id: 'store', type: 'web' }, { id: 'receipt', type: 'runtime' }],
}
const fileTask = { environment: profile.id, inputs: {}, outputs: {} }
const goal = '保留指定数量。'
const prompt = '保留三件。'
const first: Check = {
  label: '首例', purpose: goal, prompt: '保留两件。', fileTask,
  inputSource: 'user', expected: '', match: 'rubric',
}
const request = {
  goal, purpose: '另一数量', signal: new AbortController().signal,
  model: { model: 'fixture', apiKey: 'offline-fixture-key', baseUrl: '' },
}
const files = fileExamples([first])
const input = { ...request, previous: [first.prompt], files, taskEnvironment: { environment: profile.id } }
const forbidden = /other-profile|provider-config|private-call|private-details|private-check/
const unavailable = async () => assert.fail('unexpected actor or model call')

function catalog(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'environment-authoring-'))
  const path = join(dir, 'catalog.json')
  const previous = process.env.HG_CUSTOMIZATION_ENVIRONMENTS
  t.after(() => {
    if (previous === undefined) delete process.env.HG_CUSTOMIZATION_ENVIRONMENTS
    else process.env.HG_CUSTOMIZATION_ENVIRONMENTS = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const components = profile.components.map(c => ({ ...c, config: { path: 'provider-config' } }))
  writeFileSync(path, JSON.stringify({ environments: [
    { ...profile, components }, { ...profile, id: 'other-profile', components },
  ] }))
  process.env.HG_CUSTOMIZATION_ENVIRONMENTS = path
  return dir
}

function visible(context: unknown) {
  assert.partialDeepStrictEqual(context, { environment: profile })
  assert.doesNotMatch(JSON.stringify(context), forbidden)
}

test('generated tasks preserve the selected environment across input, derivation, retries and review', async t => {
  catalog(t)
  let saved: IndependentDraft['input']
  const check = await createTask({ ...input, onInput: draft => { saved = structuredClone(draft) } },
    async ({ tool, context }) => {
      visible(context)
      assert.ok(!Object.hasOwn(tool.parameters.properties!, 'environment'))
      if (tool.name === 'submit_file_inputs') return { prompt }
      assert.equal(tool.name, 'submit_file_outputs')
      return {}
    })
  assert.deepEqual(saved, { prompt, inputs: {}, environment: profile.id })
  assert.deepEqual(check.fileTask, fileTask)
  assert.equal(check.expected, '')
  const retry = await createTask({ ...input, resumeInput: saved }, async ({ tool, context }) => {
    visible(context)
    assert.equal(tool.name, 'submit_file_outputs')
    return { expected: '三件' }
  })
  assert.deepEqual(retry.fileTask, fileTask)
  assert.equal(retry.expected, '三件')
  const review = await reviewTask({ ...input, check, userProvided: false }, async ({ context }) => {
    visible(context)
    return { issues: [] }
  })
  assert.equal(review.status, 'accept')
})

test('file and service contracts can accompany an inherited environment without sharing operation checks', async t => {
  catalog(t)
  const route = { method: 'GET', path: '/stock', response: '3' } as const
  const service = { routes: [{ ...route, expect: 'required' as const }] }
  const previous = { ...first, fileTask: { ...fileTask, service, outputs: { 'out.txt': 'private-check' } } }
  const check = await createTask({ ...input, files: fileExamples([previous]) }, async ({ context, tool }) => {
    visible(context)
    if (tool.name === 'submit_file_inputs') {
      assert.doesNotMatch(JSON.stringify(context), /"expect"/)
      return { prompt, deliverables: ['out.txt'], service: { routes: [route] } }
    }
    return { outputs: { 'out.txt': '3' } }
  })
  assert.deepEqual(check.fileTask, { ...fileTask, deliverables: ['out.txt'], service: { routes: [route] }, outputs: { 'out.txt': '3' } })
  assert.equal(previous.fileTask.service.routes[0].expect, 'required')
})

test('designers and saved drafts cannot grant, substitute or drop a task environment', async t => {
  catalog(t)
  assert.throws(() => readCheck(first), /任务环境/)
  await assert.rejects(designChecks(request, async () => ({ criteria: [goal], development: first })), /任务环境/)
  await assert.rejects(createTask({ ...input, files: undefined }, async () => ({ prompt, environment: profile.id })), /任务环境/)
  await assert.rejects(createTask(input, async () => ({ prompt, environment: 'other-profile' })), /任务环境/)
  await assert.rejects(createTask({ ...input, resumeInput: { prompt, environment: 'other-profile' } }, unavailable), /任务环境/)
  await assert.rejects(createTask({ ...input, resumeInput: { prompt, environment: profile.id } },
    async () => ({ environment: 'other-profile' })), /任务环境/)
  assert.throws(() => checkFileContract({ ...first, prompt, fileTask: { ...fileTask, environment: 'other-profile' } }, files, false, fileTask), /任务环境/)
  await assert.rejects(reviewTask({ ...input, userProvided: false, check: { ...first, prompt, fileTask: undefined } },
    unavailable), /任务环境/)
})

const answer: Answer = {
  output: 'done', skillRead: null, durationMs: 1,
  environment: {
    id: profile.id, digest: 'deployment',
    components: [{ id: 'store', type: 'web', verifies: 'state', status: 'pass', reason: 'confirmed',
      calls: [{ tool: 'read', ok: true, digest: 'private-call' }], details: { data: 'private-details' } }],
  },
}

function setup(t: TestContext) {
  const dir = catalog(t)
  const records = new Records(join(dir, 'records.sqlite'))
  t.after(() => records.close())
  const run: Run = {
    id: 'synthetic', goal, title: goal, mode: 'offline', stage: 'validating', createdAt: 1, updatedAt: 1,
    planner: 'fixture', actor: 'fixture', activities: [], policy: 'independent', deliveryReview: true, selectedAttempt: 0,
    trial: first.prompt, fileTask, harness: 'codex', harnessVersion: '1',
    comparisons: [
      { kind: 'development', publicCase: publicRef(), source: 'user', check: first, original: answer, originalVerdict: { status: 'pass', reason: 'ok' } },
      { kind: 'validation', source: 'user', check: { ...first, prompt: 'private-check' }, original: answer },
    ],
  }
  const reviewed: Check[] = []
  const engines: Engines = {
    actors: {}, designTool, grade: unavailable, session: unavailable, designChecks: unavailable,
    async reviewTask({ check, requirements }) {
      reviewed.push(check)
      return { status: 'accept', reason: 'ok', covers: requirements }
    },
    createTask: args => createTask(args, async ({ context, tool }) => {
      assert.equal(tool.name, 'submit_file_outputs')
      visible(context)
      return {}
    }),
  }
  const log = () => {}
  const tasks = trials(run, undefined, records, engines, request, log)
  return { dir, records, run, reviewed, engines, tasks, log }
}

function calls(session: SessionInput) {
  return async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
}

test('public tools expose only development summaries and bind a probe to the existing environment', async t => {
  const { records, run, engines, tasks, log } = setup(t)
  assert.equal(publicTrialAnswer(run.comparisons![1], 'original'), undefined)
  let probes = 0
  engines.session = async session => {
    visible(session.context)
    const use = calls(session)
    const result = await use('check_candidate', { candidate: 0 })
    assert.doesNotMatch(JSON.stringify(result), forbidden)
    assert.deepEqual(result.cases[0].original.environment.components[0].calls, [{ tool: 'read', ok: true }])
    const probe = { purpose: request.purpose, prompt }
    assert.ok((await use('add_probe', { ...probe, environment: 'other-profile' })).error)
    assert.match((await use('add_probe', probe)).error, /已收到/)
  }
  await assert.rejects(coordinate({
    run, records, request, engines, log, original: unavailable, candidate: unavailable,
    tasks: { ...tasks, async directProbe(spec) {
      probes++
      const row = await tasks.directProbe(spec)
      assert.deepEqual(row.check.fileTask, fileTask)
      throw new CheckIssue('已收到')
    } },
  }), /主 Agent 未选择/)
  assert.equal(probes, 1)
})

test('independent probes keep the locked environment across empty references and explicit observations', async t => {
  const { dir, run, tasks, reviewed, log } = setup(t)
  const space = workspace(run)
  addConditions(run, space, [{ scope: 'required', kind: 'behavior', requirement: goal, description: goal, method: '核对数量' }])
  const checkIndependent: typeof tasks.checkIndependent = async (args) => {
    const row = await tasks.checkIndependent(args)
    if (args.check) reviewed.push(row.check)
    return row
  }
  let executed = 0
  await assert.rejects(
    fieldSession(
      {
        run,
        request: { ...request, signal: t.signal },
        environmentRoot: dir,
        log,
        async session(s) {
          visible({ environment: (s.context as { environment?: unknown }).environment })
          assert.doesNotMatch(JSON.stringify(s.context), /other-profile|provider-config|private-call|private-details/)
          const use = calls(s)
          const trial = await use('inspect_records', { comparison: 1, conditionIds: ['C1'] })
          // The hand-written environment report has no matching execution receipt.
          assert.match(trial.error, /可核实/)
          assert.equal(trial.proof, undefined)
          assert.doesNotMatch(JSON.stringify(trial), forbidden)
          const envView = observedEnvironment(answer.environment!)
          assert.equal(envView[0].status, 'pass')
          assert.doesNotMatch(JSON.stringify(envView), forbidden)
          const held = await use('inspect_records', { comparison: 2 })
          assert.match(held.error, /可核实/)
          assert.ok(!Object.hasOwn(held, 'environment'))
          assert.doesNotMatch(JSON.stringify(held), forbidden)
          const args = { prompt, purpose: request.purpose, conditionIds: ['C1'] }
          assert.ok((await use('run_probe', { ...args, environment: 'other-profile' })).error)
          const observed = await use('run_probe', { ...args, prompt: '保留五件。', observeOnly: true, outputs: {} })
          assert.equal(observed.scope.mode, 'observe')
          assert.equal(run.comparisons![2].check.fileTask?.environment, profile.id)
          const implicit = await use('run_probe', args)
          assert.equal(implicit.comparison, 4, JSON.stringify(implicit))
          assert.equal(implicit.scope.mode, 'direct')
          assert.deepEqual(await use('run_probe', { ...args, outputs: {} }), implicit)
          const direct = await use('run_probe', {
            prompt: '保留四件。',
            purpose: '另一数量二',
            conditionIds: ['C1'],
            outputs: {},
            deliverables: [],
          })
          assert.equal(direct.comparison, 5, JSON.stringify(direct))
          assert.equal(direct.original, 'pass')
        },
      },
      {
        checkIndependent,
        grading: { ...request, signal: t.signal },
        async execute(row) {
          executed++
          row.original = answer
          if (!row.observeOnly) row.originalVerdict = { status: 'pass', reason: 'ok' }
        },
      },
    ),
    /尚未完成/,
  )
  assert.equal(executed, 3)
  assert.deepEqual(reviewed.map(c => c.fileTask?.environment), [profile.id, profile.id])
  assert.deepEqual(reviewed.map(c => c.expected), ['', ''])
})

test('a saved check and a custom task generator cannot bypass the selected profile', async t => {
  const { tasks, engines, reviewed } = setup(t)
  const args = { purpose: request.purpose, prior: [first], requirements: [] }
  for (const environment of ['other-profile', undefined]) {
    const check = { ...first, prompt, fileTask: { ...fileTask, environment } }
    await assert.rejects(tasks.checkIndependent({ ...args, draft: { check } }), /任务环境/)
    engines.createTask = async () => check
    await assert.rejects(tasks.checkIndependent({ ...args, draft: {} }), /任务环境/)
  }
  assert.deepEqual(reviewed, [])
})

test('a different private profile cannot become the authoring template in a mixed task history', async t => {
  const { tasks, reviewed } = setup(t)
  const held = { ...first, prompt: 'private-check', fileTask: { ...fileTask, environment: 'other-profile' } }
  await tasks.checkIndependent({
    reviewDraft: true, purpose: request.purpose, prior: [held, first], requirements: [], draft: {}, input: { prompt, inputs: {} },
  })
  assert.equal(reviewed[0].fileTask?.environment, profile.id)
})

const condition: AcceptanceCondition = {
  id: 'C1', kind: 'behavior', verification: 'fixed', status: 'missing', requirement: goal,
  description: '通过库存环境的整体验收', method: '核对系统执行记录',
}
const title = conditionTitle(condition)
const accepted = { issues: [] }
const origin = { requirement: 1, method: 'original', delivery: '@environment', records: [{ source: 'prompt', lines: [1] }] }

test('environment origin delivery binding validates environment presence, sources and component IDs', async t => {
  catalog(t)
  const review = (prompt: string, lines?: number[]) => reviewTask({
    ...input, userProvided: false, requirements: [title], fixedRequirements: [1],
    check: { ...first, prompt, fileTask: { ...fileTask, inputs: { 'other.txt': 'extra' }, deliverables: [] } },
  }, async ({ tool, context }) => {
    visible(context)
    assert.match(JSON.stringify(tool.parameters), /@environment/)
    return { ...accepted, origins: [{ ...origin, records: lines ? [{ source: 'prompt', lines }] : [] }] }
  })
  const fields = coverageFields([title], { ...first, fileTask: undefined }, { fixedRequirements: [1] })
  assert.doesNotMatch(JSON.stringify(fields), /@environment/)
  assert.throws(
    () => reviewedCoverage({ origins: [origin] }, [title], { goal, fixedRequirements: [1] }, { ...first, fileTask: undefined }),
    /没有可核对的任务环境/,
  )
  assert.throws(
    () => reviewedCoverage(
      { origins: [{ ...origin, records: [{ source: 'environment', lines: [1] }] }] },
      [title],
      { goal, fixedRequirements: [1] },
      first,
    ),
    /来源/,
  )
  assert.deepEqual((await review(prompt, [1])).independentCoverage, [title])
})

function receipt(answer: Answer, check: Check): Execution {
  return {
    id: 'attempt', side: 'original', task: 'test', version: 'v1', at: 1, status: 'completed', scope: 'validation',
    revision: 1, input: taskInput(check), environment: 'host', components: 'bundle', taskEnvironment: answer.environment!.digest,
    answerDigest: digest(answer), receipt: { operationId: 'op', attemptId: 'attempt', sessionId: 's', version: 'v1',
      requestDigest: 'request', evidenceDigest: 'evidence', complete: true, cleanupPending: false },
  }
}

test('a fixed environment check needs the reviewed input, a matching execution and the exact finding', async t => {
  const { run } = setup(t)
  workspace(run).conditions = [condition]
  const check: Check = { ...first, prompt, fileTask: { ...fileTask, reply: 'optional' } }
  const review = await reviewTask({
    ...input, check, userProvided: false, requirements: [title], fixedRequirements: [1],
  }, async () => ({ ...accepted, origins: [origin] }))
  const row: Comparison = { kind: 'validation', source: 'agent', check, review }
  await prepareGrading(row, request)
  const eligible = (current: Comparison, side: 'original' | 'preflight' = 'original') =>
    independentRequirements(current, [condition], side)
  assert.equal(row.grading?.status, 'validated')
  assert.deepEqual(eligible(row, 'preflight'), [title])
  assert.deepEqual(eligible(row), [])
  row.original = { ...answer, output: '' }
  row.executionIds = { original: 'attempt' }
  const ctx = { ...request, receipts: [receipt(row.original, check)] }
  ;[row.originalVerdict] = await evaluateAnswers(row, ['original'], ctx)
  assert.equal(effectiveStatus(row, 'original', title), 'pass')
  assert.deepEqual(eligible(row), [title])
  const tampered = structuredClone(row)
  tampered.original!.environment!.id = 'other-profile'
  assert.deepEqual(eligible(tampered), [])
  assert.equal(effectiveStatus(tampered, 'original', title), 'uncertain')
  const missing = structuredClone(row)
  missing.originalVerdict!.findings = missing.originalVerdict!.findings!.filter(f => f.id !== '@environment')
  assert.deepEqual(eligible(missing), [])
  const stale = structuredClone(row)
  stale.review!.origins![0].method = 'reused'
  assert.deepEqual(eligible(stale, 'preflight'), [])
  assert.deepEqual(eligible(stale), [])
  const unverified = structuredClone(row)
  unverified.originalVerdict!.binding!.integrity = 'unverified'
  assert.deepEqual(eligible(unverified), [])
  assert.deepEqual(independentRequirements(unverified), [])
})

test('a user scoring plan can bind the reply while the reviewed host method covers the environment', async t => {
  const { run } = setup(t)
  const reply = { ...condition, id: 'C2', description: '核对正文', verification: undefined }
  workspace(run).conditions = [condition, reply]
  const scoring = { criteria: [{ id: 'text', requirement: '逐字提交结果', kind: 'text' as const, expected: 'done' }] }
  const check: Check = { ...first, prompt, expected: 'done', fileTask, scoring }
  const review = await reviewTask({
    ...input, check, userProvided: true, requirements: [title, conditionTitle(reply)], fixedRequirements: [1],
  }, async () => ({
    ...accepted,
    origins: [origin, { requirement: 2, method: 'original', records: origin.records }],
    criterionBindings: [{ id: 'text', requirement: 2 }],
  }))
  const row: Comparison = { kind: 'validation', source: 'user', check: reviewedCheck(check, review, true), review }
  assert.deepEqual(row.check.originalRequirements, { text: '逐字提交结果' })
  await prepareGrading(row, request)
  assert.equal(row.grading?.status, 'validated')
  assert.deepEqual(row.review?.covers, [title, conditionTitle(reply)])
  assert.deepEqual(review.criterionBindings, [{ id: 'text', requirement: conditionTitle(reply) }])
})

test('environment outcomes are separate from other failed checks and diagnostic views omit provider data', async t => {
  catalog(t)
  const check: Check = { ...first, prompt, fileTask: { ...fileTask, outputs: { 'total.txt': '3' }, deliverables: ['total.txt'] } }
  for (const explicit of [false, true]) {
    const review = await reviewTask({
      ...input, check, userProvided: false, requirements: explicit ? [title, '核对正文'] : [title], fixedRequirements: [1],
    }, async () => ({
      ...accepted,
      origins: explicit ? [origin, { requirement: 2, method: 'original', independent: false, records: origin.records }] : [origin],
    }))
    const original = { ...answer, artifacts: { 'total.txt': '4' } }
    const row: Comparison = {
      kind: 'validation', source: 'agent', review, check: structuredClone(check), original, executionIds: { original: 'attempt' },
    }
    if (explicit) row.check.scoring = {
      criteria: [{ id: 'text', requirement: '核对正文', kind: 'text', expected: 'done' }],
    }
    const ctx = { ...request, receipts: [receipt(original, row.check)] }
    if (explicit) {
      const unbound = structuredClone(row)
      delete unbound.review!.origins![0].delivery
      assert.equal((await prepareGrading(unbound, ctx)).status, 'invalid')
      const unapproved = structuredClone(row)
      unapproved.review!.status = 'revise'
      assert.equal((await prepareGrading(unapproved, ctx)).status, 'invalid')
      const missing = structuredClone(row)
      delete missing.check.fileTask!.environment
      assert.equal((await prepareGrading(missing, ctx)).status, 'invalid')
      const extra = structuredClone(row)
      extra.check.scoring!.criteria.push({ id: 'also', requirement: title, kind: 'text', expected: 'wrong' })
      assert.equal((await prepareGrading(extra, ctx)).status, 'validated')
      ;[extra.originalVerdict] = await evaluateAnswers(extra, ['original'], ctx)
      assert.equal(effectiveStatus(extra, 'original', title), 'fail')
    }
    const grade = await prepareGrading(row, ctx)
    assert.equal(grade.status, 'validated', grade.reason)
    ;[row.originalVerdict] = await evaluateAnswers(row, ['original'], ctx)
    assert.equal(effectiveStatus(row, 'original'), 'fail')
    assert.equal(effectiveStatus(row, 'original', title), 'pass')
    assert.deepEqual(independentRequirements(row, [condition]), [title])
    assert.deepEqual(diagnose([row]), [])
    const diagnostic = diagnose([{ ...row, kind: 'development', publicCase: publicRef() }])[0]
    assert.match(diagnostic.observations.join(' '), /store.*web.*pass.*confirmed/)
    assert.doesNotMatch(JSON.stringify(diagnostic), forbidden)
  }
})

test('two fixed requirements are graded from their own environment components only', async t => {
  const { run } = setup(t)
  const conditions = [
    { ...condition, description: '通过库存检查' },
    { ...condition, id: 'C2', description: '通过回执检查' },
  ]
  workspace(run).conditions = conditions
  const requirements = conditions.map(conditionTitle)
  const check: Check = { ...first, prompt, fileTask: { ...fileTask, reply: 'optional' } }
  const review = await reviewTask({
    ...input, check, userProvided: false, requirements, fixedRequirements: [1, 2],
  }, async () => ({
    ...accepted,
    origins: [
      { ...origin, delivery: '@environment:store' },
      { ...origin, requirement: 2, delivery: '@environment:receipt' },
    ],
  }))
  const row: Comparison = { kind: 'validation', source: 'agent', check, review }
  await prepareGrading(row, request)
  assert.equal(row.grading?.status, 'validated')
  row.original = structuredClone(answer)
  row.original.environment!.components.push({
    id: 'receipt', type: 'runtime', status: 'fail', reason: 'hidden', calls: [],
  })
  row.executionIds = { original: 'attempt' }
  const ctx = { ...request, receipts: [receipt(row.original, check)] }
  ;[row.originalVerdict] = await evaluateAnswers(row, ['original'], ctx)
  assert.equal(row.originalVerdict.status, 'fail')
  assert.deepEqual(requirements.map(r => effectiveStatus(row, 'original', r)), ['pass', 'fail'])
  assert.deepEqual(independentRequirements(row, conditions, 'original'), requirements)
  const legacy = structuredClone(row)
  for (const o of legacy.review!.origins!) o.delivery = '@environment'
  assert.deepEqual(requirements.map(r => effectiveStatus(legacy, 'original', r)), ['uncertain', 'uncertain'])
  const missing = structuredClone(row)
  missing.original!.environment!.components.pop()
  assert.equal(effectiveStatus(missing, 'original', requirements[1]), 'uncertain')
  assert.throws(
    () => reviewedCoverage(
      { origins: [{ ...origin, delivery: '@environment:missing' }] },
      [title],
      { goal, fixedRequirements: [1] },
      first,
    ),
    /组件编号/,
  )
})
