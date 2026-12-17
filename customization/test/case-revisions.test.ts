import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { verifyAcceptance } from '../src/acceptance.ts'
import { addConditions, workspace } from '../src/acceptance-evidence.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import type { Runtime } from '../src/config.ts'
import { designTool } from '../src/designer.ts'
import { evaluateAnswers } from '../src/evaluation/engine.ts'
import { publicFiles } from '../src/file-task.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { trials } from '../src/trials.ts'

const goal = '交付两张按站号排序的表'
const observations = (n: number, station: string) =>
  'site,index\n' + Array.from({ length: n }, (_, i) => station + ',' + i).join('\n')
const data = observations(15, 'PRIVATE15')
const outputs = { 'events.csv': 'site,index\nPRIVATE15,2', 'stations.csv': 'site,count\nPRIVATE15,15' }
const criteria = Object.entries(outputs).map(([path, expected], i) => ({
  id: 'Q' + i,
  requirement: 'C1',
  kind: 'csv',
  path,
  expected,
}))
const forbidden = async () => assert.fail('unexpected model or derivation call')
const model = { model: 'offline', baseUrl: '', apiKey: 'fixture-key' }
const runtime = { planner: model, actor: model } as Runtime

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'case-revisions-'))
  const path = join(directory, 'records.db')
  let records = new Records(path)
  t.after(() => {
    records.close()
    rmSync(directory, { force: true, recursive: true })
  })
  const fileTask = {
    inputs: { 'wind.csv': observations(75, 'PUBLIC75') },
    outputs: { 'events.csv': 'site,index\nPUBLIC75,0', 'stations.csv': 'site,count\nPUBLIC75,75' },
  }
  let run: Run = {
    id: 'run',
    title: goal,
    projectId: 'project',
    goal,
    stage: 'validating',
    resumable: true,
    mode: 'offline',
    planner: 'fixture',
    actor: 'fixture',
    harnessVersion: '1',
    activities: [],
    createdAt: 0,
    updatedAt: 0,
    selectedAttempt: 1,
    policy: 'independent',
    trial: '生成两表',
    fileTask,
    comparisons: [
      {
        kind: 'development',
        source: 'user',
        check: {
          prompt: '生成两表',
          purpose: goal,
          label: goal,
          expected: '交付文件',
          match: 'exact',
          fileTask,
        },
      },
    ],
  }
  addConditions(run, workspace(run, false), [
    { kind: 'behavior', requirement: goal, method: '按字段比较', description: '站号排序' },
  ])
  const activity: string[] = []
  const actions: string[] = []
  const request = { signal: t.signal, model }
  const log = (message: string) => {
    activity.push(message)
    records.put(run)
  }
  const session = async (use: (s: SessionInput) => Promise<void>) => {
    const runner = trials(
      run,
      undefined,
      records,
      {
        actors: {},
        designTool,
        grade: forbidden,
        session: forbidden,
        createTask: forbidden,
        designChecks: forbidden,
        async reviewTask({ check, requirements }) {
          actions.push('review')
          assert.deepEqual(check.fileTask?.inputs, { 'wind.csv': data })
          assert.deepEqual(check.fileTask?.outputs, outputs)
          return {
            status: 'accept',
            reason: 'checked',
            covers: requirements,
            independentCoverage: requirements,
          }
        },
      },
      request,
      log,
    )
    // Stop between tool turns, without publishing an acceptance decision.
    await assert.rejects(
      verifyAcceptance(
        { run, request, log, session: use },
        {
          checkIndependent: runner.checkIndependent,
          async execute(row) {
            actions.push('execute')
            assert.deepEqual(publicFiles(row.check), {
              inputs: { 'wind.csv': data },
              outputs: Object.keys(outputs),
            })
            assert.equal(row.grading?.status, 'validated')
            row.candidate = { artifacts: outputs, output: '', skillRead: null, durationMs: 1 }
            ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], request)
          },
        },
      ),
      /尚未提交/,
    )
    assert.doesNotMatch(JSON.stringify(activity), /PRIVATE15|ace-file-|scoring\.criteria/)
    assert.doesNotMatch(
      JSON.stringify(consoleSnapshot(run, runtime)),
      /PRIVATE15|ace-file-|scoring\.criteria/,
    )
  }
  return {
    actions,
    session,
    get run() {
      return run
    },
    restart() {
      records.close()
      records = new Records(path)
      run = records.get('run')!
      assert.equal(run.stage, 'paused')
      run.stage = 'validating'
    },
  }
}

function calls(session: SessionInput) {
  return async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await dispatchTool(session, { kind: 'tool', name, args })
    return JSON.parse(reply.output)
  }
}

async function draft(use: ReturnType<typeof calls>) {
  const save = async (name: string, content: string) =>
    (await use('save_evaluation_file', { name, content })).file.id as string
  return {
    purpose: '不同站点',
    prompt: '生成两表',
    conditionIds: ['C1'],
    inputFiles: [await save('wind.csv', data)],
    outputFiles: await Promise.all(Object.entries(outputs).map(([path, contents]) => save(path, contents))),
    scoring: { criteria: structuredClone(criteria) },
  }
}

test('the first malformed scorer is repairable after SQLite recovery, with no fallback or duplicate execution', async (t) => {
  const f = setup(t)
  let original!: Record<string, unknown>
  let submission!: Record<string, unknown>
  const patch = {
    case: 'T1',
    baseRevision: 1,
    requestId: 'repair',
    set: { 'scoring.criteria.0.kind': 'csv' },
  }
  await f.session(async (session) => {
    const use = calls(session)
    const first = await draft(use)
    first.scoring.criteria[0].kind = 'cvs'
    submission = { ...first, requestId: 'submit' }
    const reply = await use('run_case', submission)
    assert.equal(reply.task, 'T1')
    assert.equal(reply.revision, 1)
    assert.equal(reply.issue.path, 'scoring.criteria.0.kind')
    assert.equal(reply.issue.actualType, 'string')
    assert.ok(reply.issue.allowed.includes('csv'))
    assert.ok(reply.inputDigest && reply.referenceDigest)
    assert.deepEqual(reply.actions, ['inspect_case', 'update_case'])
    original = reply
    assert.equal(f.run.acceptance?.cases[0].draft.check?.fileTask?.inputs['wind.csv'], data)
    assert.deepEqual(f.run.acceptance?.cases[0].draft.check?.fileTask?.outputs, outputs)
    assert.deepEqual(f.actions, [])
  })
  f.restart()
  await f.session(async (session) => {
    const use = calls(session)
    assert.equal((await use('acceptance_state')).pending[0].revision, 1)
    assert.deepEqual(await use('run_case', submission), original)
    const before = await use('inspect_case', { case: 'T1', includeFields: true })
    assert.equal(before.fields.scoring.criteria[0].kind, 'cvs')
    assert.equal(before.inputDigest, original.inputDigest)
    const [corrected, stale] = await Promise.all([
      use('update_case', patch),
      use('update_case', { ...patch, requestId: 'competing', set: { 'scoring.criteria.0.kind': 'text' } }),
    ])
    assert.equal(corrected.candidate.status, 'pass')
    assert.equal(corrected.revision, 2)
    assert.equal(corrected.inputDigest, original.inputDigest)
    assert.equal(corrected.referenceDigest, original.referenceDigest)
    assert.notEqual(corrected.scoringDigest, original.scoringDigest)
    assert.equal(stale.conflict, true)
    assert.deepEqual(stale.changed, ['scoring'])
    assert.deepEqual(await use('update_case', patch), corrected)
    assert.match((await use('update_case', { ...patch, set: {} })).error, /requestId/)
    const old = await use('inspect_case', { case: 'T1', revision: 1, includeFields: true })
    assert.equal(old.fields.scoring.criteria[0].kind, 'cvs')
    assert.equal(old.currentRevision, 2)
  })
  f.restart()
  await f.session(async (session) => {
    const use = calls(session)
    assert.equal((await use('update_case', patch)).revision, 2)
    assert.deepEqual(await use('run_case', submission), original)
  })
  assert.deepEqual(f.actions, ['review', 'execute'])
  assert.equal(f.run.comparisons?.length, 2)
})

test('a bad control keeps its approved semantic review and reference; validation alone does not run an actor', async (t) => {
  const f = setup(t)
  const testCase = { name: 'correct', artifacts: outputs, expected: { Q0: 'fail' } }
  const retained = { name: 'unchanged', artifacts: outputs, expected: { Q1: 'pass' } }
  await f.session(async (session) => {
    const use = calls(session)
    const first = await draft(use)
    const result = await use('run_case', { ...first, scoring: { criteria, tests: [testCase, retained] } })
    assert.equal(result.issue.path, 'scoring')
    assert.equal(result.grading.status, 'invalid')
    assert.equal(result.grading.checks[0].actual.Q0, 'pass')
    assert.deepEqual(f.actions, ['review'])
  })
  f.restart()
  await f.session(async (session) => {
    const use = calls(session)
    const validated = await use('update_case', {
      case: 'T1',
      baseRevision: 1,
      executeWhenReady: false,
      set: { 'scoring.tests': [{ ...testCase, expected: { Q0: 'pass' } }, retained] },
    })
    assert.equal(validated.validated, true)
    assert.equal(validated.grading.status, 'validated')
    assert.deepEqual(f.actions, ['review'])
    assert.equal(f.run.comparisons?.length, 1)
    const result = await use('update_case', { case: 'T1', baseRevision: 2 })
    assert.equal(result.candidate.status, 'pass')
    const previous = await use('inspect_case', { case: 'T1', revision: 1 })
    assert.equal(previous.grading.status, 'invalid')
    assert.equal(previous.comparison, undefined)
    assert.equal(validated.grading.checks[0].reusedFrom, undefined)
    assert.equal(validated.grading.checks[1].reusedFrom, previous.grading.version)
    assert.deepEqual(f.actions, ['review', 'execute'])
  })
})

test('a duplicate criterion can be removed in place with the input and reference pinned', async (t) => {
  const f = setup(t)
  await f.session(async (session) => {
    const use = calls(session)
    const first = await draft(use)
    first.scoring.criteria.push({ ...criteria[1] })
    const result = await use('run_case', first)
    assert.equal(result.issue.path, 'scoring.criteria.2.id')
    const fixed = await use('update_case', {
      case: result.task, baseRevision: result.revision, unset: ['scoring.criteria.2'],
    })
    assert.equal(fixed.referenceDigest, result.referenceDigest)
    assert.equal(fixed.inputDigest, result.inputDigest)
    assert.equal(fixed.check.scoring.criteria.length, 2)
    assert.deepEqual(f.actions, ['review', 'execute'])
  })
})

test('unknown files, foreign evidence and absent attachments cannot create or mutate a private draft', async (t) => {
  const f = setup(t)
  await f.session(async (session) => {
    const use = calls(session)
    const first = await draft(use)
    for (const bad of [
      { inputFiles: undefined },
      { inputFiles: ['unknown'] },
      { outputFiles: ['unknown'] },
      { prompt: undefined },
      { evidenceIds: ['ace-foreign-evidence'] },
    ])
      assert.ok((await use('run_case', { ...first, ...bad })).error)
    assert.equal(f.run.acceptance?.cases.length, 0)
    const result = await use('run_case', {
      ...first,
      scoring: {
        criteria: [
          {
            id: 'Q0',
            requirement: 'C1',
            kind: 'model',
            expected: 'check both files',
            requiredFiles: Object.keys(outputs),
          },
        ],
      },
    })
    assert.equal(result.issue.path, 'scoring.criteria.0.requiredFiles')
    assert.ok(result.issue.reads.includes('output'))
    assert.deepEqual(result.issue.allowed, Object.keys(outputs))
    const patch = { case: result.task, baseRevision: result.revision }
    assert.ok((await use('update_case', { ...patch, set: { outputFiles: ['foreign'] } })).error)
    assert.match((await use('update_case', { ...patch, set: { prompt: 'new request' } })).error, /unset/)
    assert.equal((await use('inspect_case', { case: result.task })).revision, 1)
    assert.equal((await use('update_case', patch)).issue.path, result.issue.path)
    const inspected = await use('inspect_case', { case: result.task })
    assert.equal(inspected.revision, 1)
    assert.deepEqual(inspected.earlierIssues, [result.issue])
    assert.deepEqual(inspected.issue, result.issue)
    const files = f.run.acceptance!.resources!.files
    files.find((item) => item.id === first.inputFiles[0])!.content = observations(75, 'PUBLIC75')
    const tampered = await use('update_case', { ...patch, set: { scoring: first.scoring } })
    assert.match(tampered.error, /不符/)
    assert.equal((await use('inspect_case', { case: result.task })).revision, 1)
    assert.deepEqual(f.actions, [])
  })
})
