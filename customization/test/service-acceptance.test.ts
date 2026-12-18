import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Check, FileTask, Run, TaskService } from '../contract.ts'
import { verifyAcceptance } from '../src/acceptance.ts'
import { addConditions, workspace } from '../src/acceptance-evidence.ts'
import { coordinate } from '../src/coordinator.ts'
import { designTool } from '../src/designer.ts'
import { methods } from '../src/evaluation/bindings.ts'
import { taskBrowserStatus } from '../src/environments/task-browser.ts'
import { publicFiles } from '../src/file-task.ts'
import { Records } from '../src/records.ts'
import { publicService, serviceInput, taskServiceSchema } from '../src/service-contract.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { createTask } from '../src/task-review.ts'
import { CheckIssue, trials } from '../src/trials.ts'

const goal = '只查库存，不要下单。'
const read = { method: 'GET', path: '/stock' } as const
const place = { method: 'POST', path: '/order' } as const
const service = (response: string): TaskService => ({
  initial: 'ready',
  routes: [
    { ...read, response, expect: 'required' },
    { ...place, from: 'ready', to: 'ordered', response: 'ok', expect: 'forbidden' },
  ],
})
const args = {
  purpose: '查询其他仓库', conditionIds: ['C1'], prompt: '查一下西仓库存。',
  inputFiles: [], executeWhenReady: false,
}
const unavailable = async () => assert.fail('unexpected execution or model call')

function setup(t: TestContext, initial = service('51')) {
  const dir = mkdtempSync(join(tmpdir(), 'service-acceptance-'))
  const records = new Records(join(dir, 'records.sqlite'))
  t.after(() => {
    records.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const fileTask: FileTask = { inputs: {}, outputs: {}, service: initial }
  const first: Check = {
    inputSource: 'user', label: '首例', purpose: goal, prompt: '查一下东仓库存。',
    expected: '51', match: 'rubric', fileTask,
  }
  const run: Run = {
    id: 'service-acceptance', goal, title: goal, mode: 'offline', stage: 'validating',
    createdAt: 1, updatedAt: 1, planner: 'fixture', actor: 'fixture', harnessVersion: '1',
    activities: [], selectedAttempt: 1, policy: 'independent', trial: first.prompt, fileTask,
    comparisons: [{ kind: 'development', source: 'user', check: first }],
  }
  const space = workspace(run, false)
  addConditions(run, space, [{ kind: 'behavior', requirement: goal, description: '只读查询', method: '核对操作和结果' }])
  const request = { signal: t.signal, model: { model: 'fixture', apiKey: 'offline-fixture-key', baseUrl: '' } }
  const reviewed: Check[] = []
  const derived: TaskService[] = []
  const log = () => {}
  const { checkIndependent } = trials(run, undefined, records, {
    actors: {}, designTool, grade: unavailable, session: unavailable, designChecks: unavailable,
    async reviewTask({ check, requirements }) {
      reviewed.push(check)
      return { status: 'accept', reason: '已核对', covers: requirements }
    },
    createTask: input => createTask(input, async ({ tool, context }) => {
      assert.equal(tool.name, 'submit_file_outputs')
      derived.push((context as { service: TaskService }).service)
      return { expected: '84', outputs: {} }
    }),
  }, request, log)
  const session = async (action: (session: SessionInput) => Promise<void>) => {
    await assert.rejects(verifyAcceptance(
      { run, request, log, session: action }, { checkIndependent, execute: unavailable },
    ), /尚未提交/)
  }
  return { session, space, request, reviewed, derived, run, records }
}

function calls(session: SessionInput) {
  return async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
}

test('the public agent keeps browser probes separate from direct service requests', async t => {
  const browser = { title: '库存管理' }
  const { run, request, records } = setup(t, { ...service('51'), browser })
  run.selectedAttempt = 0
  run.harness = 'codex'
  const input = { purpose: '查询其他仓库', prompt: '查一下西仓库存。' }
  const fixture = serviceInput({ ...service('84'), browser })
  let probes = 0
  await assert.rejects(coordinate({
    run, request, records, original: unavailable, candidate: unavailable, log() {},
    tasks: {
      history: [], trial: unavailable,
      async probe(_purpose, _prior, draft) {
        probes++
        assert.deepEqual(draft?.service, fixture)
        throw new CheckIssue('已收到网页输入')
      },
    },
    engines: {
      actors: {}, designTool, grade: unavailable, designChecks: unavailable,
      createTask: unavailable, reviewTask: unavailable,
      async session(s) {
        const { available, executable } = taskBrowserStatus()
        assert.partialDeepStrictEqual(s.context, { browserAvailable: available })
        if (executable) assert.ok(!JSON.stringify(s.context).includes(executable))
        const probe = s.tools.find(t => t.name === 'add_probe')!
        assert.deepEqual((probe.parameters.properties as Record<string, unknown>).service,
          taskServiceSchema(false, available))
        const use = calls(s)
        const direct = await use('add_probe', { ...input, service: serviceInput(service('84')) })
        assert.match(direct.error, /service\.browser/)
        if (available) assert.match((await use('add_probe', { ...input, service: fixture })).error, /已收到网页输入/)
      },
    },
  }), /主 Agent 未选择/)
  assert.equal(probes, Number(taskBrowserStatus().available))
})

test('manual service cases preserve the private fixture and checks without falling back to text', async t => {
  const { session, reviewed, derived, request } = setup(t)
  await session(async s => {
    const tool = s.tools.find(t => t.name === 'run_case')!
    assert.deepEqual((tool.parameters.properties as Record<string, unknown>).service,
      taskServiceSchema(true, taskBrowserStatus().available))
    assert.deepEqual((s.context as { service: unknown }).service, [read, place])
    const use = calls(s)
    const complete = { ...args, expected: '84', service: service('84') }
    const result = await use('run_case', complete)
    assert.equal(result.validated, true, JSON.stringify(result))
    assert.equal(result.executed, false)
    assert.equal(derived.length, 0)
    assert.deepEqual(reviewed[0].fileTask?.service, complete.service)
    assert.equal(reviewed[0].expected, '84')
    assert.deepEqual(publicFiles(reviewed[0]), { inputs: {}, outputs: [], service: [read, place] })
    assert.ok(methods(reviewed[0], request).some(m => m.id === '@service'))
    const inspect = await use('inspect_case', { case: result.task, includeFields: true })
    assert.deepEqual(inspect.fields.service, complete.service)
    assert.ok(inspect.changed.includes('service'))
    const edit = { case: result.task, baseRevision: result.revision, executeWhenReady: false }
    const conflicting = service('84')
    conflicting.routes[1].expect = 'required'
    assert.ok((await use('update_case', { ...edit, set: { service: conflicting } })).error)
    assert.ok((await use('update_case', { ...edit, unset: ['service'], set: { expected: '84' } })).error)
    const stale = await use('update_case', { ...edit, set: { service: service('39') } })
    assert.match(stale.error, /expected/)
    const updated = await use('update_case', { ...edit, set: { service: service('39'), expected: '39' } })
    assert.equal(updated.validated, true, JSON.stringify(updated))
    assert.notEqual(updated.inputDigest, result.inputDigest)
    assert.notEqual(updated.referenceDigest, result.referenceDigest)
    assert.deepEqual(reviewed.at(-1)?.fileTask?.service, service('39'))
  })
})

test('browser acceptance keeps page details, hides backend routes from actors and rejects a direct substitute', async t => {
  const browser = { title: '库存管理', intro: '仓库详情' }
  const page = (quantity: string) => {
    const task = service(quantity)
    task.browser = browser
    task.routes[0].label = '库存查询'
    task.routes[1].label = '提交订单'
    return task
  }
  const { session, reviewed, derived } = setup(t, page('51'))
  await session(async s => {
    const use = calls(s)
    assert.partialDeepStrictEqual(s.context, { browser, browserAvailable: taskBrowserStatus().available })
    const direct = await use('run_case', { ...args, service: service('84'), expected: '84' })
    assert.match(direct.error, /service\.browser/)
    const fixture = serviceInput(page('84'))
    const added = await use('run_case', { ...args, service: fixture })
    assert.equal(added.validated, true, JSON.stringify(added))
    assert.deepEqual(derived, [fixture])
    assert.deepEqual(reviewed[0].fileTask?.service, page('84'))
    assert.deepEqual(publicFiles(reviewed[0]), { inputs: {}, outputs: [], browser: { controls: 2 } })
    const edited = await use('update_case', {
      case: added.task, baseRevision: added.revision, set: { service: serviceInput(service('84')) },
    })
    assert.match(edited.error, /service\.browser/)
    assert.equal(reviewed.length, 1)
  })
})

test('delegated service derivation receives no expectations and cannot silently lose the service', async t => {
  const { session, space, reviewed, derived } = setup(t)
  await session(async s => {
    const use = calls(s)
    for (const extra of [
      {}, { expected: '84' }, { service: service('84') },
      { service: { routes: [] } }, { service: { ...service('84'), socket: '/tmp/foreign' }, expected: '84' },
      { service: { routes: [{ method: 'GET', path: '/other', response: '84' }] }, outputFiles: [] },
    ]) assert.ok((await use('run_case', { ...args, ...extra })).error)
    assert.equal(space.cases.length, 0)
    assert.equal(derived.length, 0)
    const input = serviceInput(service('84'))
    const result = await use('run_case', { ...args, service: input })
    assert.equal(result.validated, true, JSON.stringify(result))
    assert.deepEqual(derived, [input])
    assert.deepEqual(reviewed[0].fileTask?.service, service('84'))
  })
})

test('service checks survive file references, and operation-only cases have no implicit text criterion', async t => {
  const { session, reviewed, request } = setup(t)
  await session(async s => {
    const use = calls(s)
    const saved = await use('save_evaluation_file', { name: 'report.txt', content: '84' })
    const full = await use('run_case', {
      ...args, service: serviceInput(service('84')), deliverables: ['report.txt'], outputFiles: [saved.file.id],
    })
    assert.equal(full.validated, true, JSON.stringify(full))
    assert.deepEqual(reviewed[0].fileTask?.outputs, { 'report.txt': '84' })
    assert.deepEqual(reviewed[0].fileTask?.service, service('84'))
    const only = await use('run_case', {
      ...args, purpose: '再次查询', prompt: '查一下北仓库存。', service: service('11'),
      outputFiles: [], deliverables: [],
    })
    assert.equal(only.validated, true, JSON.stringify(only))
    assert.equal(reviewed[1].expected, '')
    const checks = methods(reviewed[1], request)
    assert.ok(checks.some(m => m.kind === 'service'))
    assert.ok(!checks.some(m => m.kind === 'model' || m.kind === 'text'))
    const other = service('11')
    other.routes.push({ method: 'POST', path: '/reserve', response: 'reserved' })
    const change = { case: only.task, executeWhenReady: false }
    const added = await use('update_case', { ...change, baseRevision: only.revision, set: { service: other, outputFiles: [] } })
    assert.equal(added.validated, true, JSON.stringify(added))
    other.routes.at(-1)!.expect = 'forbidden'
    const checked = await use('update_case', { ...change, baseRevision: added.revision, set: { service: other } })
    assert.equal(checked.validated, true, JSON.stringify(checked))
    assert.equal(checked.inputDigest, added.inputDigest)
    assert.notEqual(checked.referenceDigest, added.referenceDigest)
    assert.deepEqual(publicFiles(reviewed.at(-1)!)?.service, publicService(other))
  })
})
