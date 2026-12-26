import { readCrossCase, type RuleApplication } from '../src/case-rules.ts'
import { publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Check, FileTask, Run, TaskService } from '../contract.ts'
import { addConditions, workspace } from '../src/acceptance-evidence.ts'
import { acceptanceResources } from '../src/acceptance-resources.ts'
import { coordinate } from '../src/coordinator.ts'
import { designTool } from '../src/designer.ts'
import { methods } from '../src/evaluation/bindings.ts'
import { taskBrowserStatus } from '../src/environments/task-browser.ts'
import { probes } from '../src/field/probes.ts'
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
const ruleApplications: RuleApplication[] = [{ id: 'X1', status: 'applicable', targets: [place] }]
const args = {
  purpose: '查询其他仓库', conditionIds: ['C1'], prompt: '查一下西仓库存。',
  inputs: {},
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
    activities: [], selectedAttempt: 1, policy: 'independent', deliveryReview: true, trial: first.prompt, fileTask,
    protocol: {
      scenario: 'given', basis: 'explicit', information: '查库存', requirements: [],
      crossCase: readCrossCase([{ source: 'goal', quote: goal, check: { kind: 'operation', expect: 'forbidden' } }], goal),
    },
    comparisons: [{ kind: 'development', publicCase: publicRef(), source: 'user', check: first }],
  }
  const space = workspace(run)
  addConditions(run, space, [{ scope: 'required', kind: 'behavior', requirement: goal, description: '只读查询', method: '核对操作和结果' }])
  const request = { signal: t.signal, model: { model: 'fixture', apiKey: 'offline-fixture-key', baseUrl: '' } }
  const reviewed: Check[] = []
  const derived: TaskService[] = []
  const log = () => {}
  const baseRunner = trials(run, undefined, records, {
    actors: {}, designTool, grade: unavailable, session: unavailable, designChecks: unavailable,
    async reviewTask({ requirements }) {
      return { status: 'accept', reason: '已核对', covers: requirements, ruleApplications }
    },
    createTask: input => createTask(input, async ({ tool, context }) => {
      assert.equal(tool.name, 'submit_file_outputs')
      derived.push((context as { service: TaskService }).service)
      return { expected: '84', outputs: {}, serviceChecks: [{ ...read, expect: 'required' }], ruleApplications }
    }),
  }, request, log)
  const checkIndependent: typeof baseRunner.checkIndependent = async (input) => {
    const row = await baseRunner.checkIndependent(input)
    reviewed.push(row.check)
    return row
  }
  const session = async (action: (session: SessionInput) => Promise<void>) => {
    const resources = acceptanceResources({ run, space, request, log })
    const tools = [
      ...probes(
        run,
        {
          checkIndependent,
          grading: request,
          async execute(row) {
            row.candidate = { output: row.check.expected, durationMs: 1, skillRead: null }
            row.candidateVerdict = { status: 'pass', reason: '已核对' }
          },
        },
        log,
        t.signal,
      ),
      ...resources.tools,
    ]
    const context = {
      ...(run.fileTask?.service && {
        service: publicService(run.fileTask.service),
        ...(run.fileTask.service.browser && { browser: run.fileTask.service.browser }),
      }),
      browserAvailable: taskBrowserStatus().available,
    }
    try {
      await action({
        ...request,
        instructions: 'test',
        context,
        tools,
        finish: 'submit_assessment',
        isDone: () => false,
      })
    } finally {
      await resources.close()
    }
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
          taskServiceSchema(true, available))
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
    const tool = s.tools.find(t => t.name === 'run_probe')!
    assert.deepEqual((tool.parameters.properties as Record<string, unknown>).service,
      taskServiceSchema(true, taskBrowserStatus().available))
    assert.deepEqual((s.context as { service: unknown }).service, [read, place])
    const use = calls(s)
    const complete = { ...args, ruleApplications, expected: '84', service: service('84') }
    assert.match((await use('run_probe', { ...complete, ruleApplications: [] })).error, /ruleApplications/)
    const conflicting = service('84')
    conflicting.routes[1].expect = 'required'
    assert.ok((await use('run_probe', { ...complete, service: conflicting })).error)
    assert.ok((await use('run_probe', { ...complete, service: undefined })).error)
    const result = await use('run_probe', complete)
    assert.equal(result.comparison, 2, JSON.stringify(result))
    assert.equal(result.candidate, 'pass')
    assert.equal(derived.length, 0)
    assert.deepEqual(reviewed[0].fileTask?.service, complete.service)
    assert.equal(reviewed[0].expected, '84')
    assert.deepEqual(publicFiles(reviewed[0]), { inputs: {}, outputs: [], service: [read, place] })
    assert.ok(methods(reviewed[0], request).some(m => m.id === '@service'))
    // Resubmitting the same input with a conflicting expectation or service check is rejected.
    const conflictExpected = await use('run_probe', { ...complete, expected: '39' })
    assert.match(conflictExpected.error, /expected/)
    const updated = await use('run_probe', { ...complete, service: service('39'), expected: '39', ruleApplications })
    assert.equal(updated.comparison, 3, JSON.stringify(updated))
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
    const direct = await use('run_probe', { ...args, service: service('84'), expected: '84' })
    assert.match(direct.error, /service\.browser/)
    const fixture = serviceInput(page('84'))
    const added = await use('run_probe', { ...args, service: fixture })
    assert.equal(added.comparison, 2, JSON.stringify(added))
    assert.deepEqual(derived, [fixture])
    assert.deepEqual(reviewed[0].fileTask?.service, { ...page('84'), browser: { ...browser, layout: [read, place] } })
    assert.deepEqual(publicFiles(reviewed[0]), { inputs: {}, outputs: [], browser: { controls: 2 } })
    const substitute = await use('run_probe', {
      ...args,
      prompt: '查一下南仓库存。',
      service: serviceInput(service('84')),
    })
    assert.match(substitute.error, /service\.browser/)
    assert.equal(reviewed.length, 1)
  })
})

test('delegated service derivation receives no expectations and cannot silently lose the service', async t => {
  const { session, run, reviewed, derived } = setup(t)
  await session(async s => {
    const use = calls(s)
    for (const extra of [
      { expected: '84' },
      { service: { routes: [] } }, { service: { ...service('84'), socket: '/tmp/foreign' }, expected: '84' },
      { service: { routes: [{ method: 'GET', path: '/other', response: '84' }] }, outputs: {} },
    ]) assert.ok((await use('run_probe', { ...args, ...extra })).error, JSON.stringify(extra))
    assert.equal(run.comparisons?.length, 1)
    assert.equal(reviewed.length, 0)
    assert.equal(derived.length, 0)
    const input = serviceInput(service('84'))
    const result = await use('run_probe', { ...args, service: input })
    assert.equal(result.comparison, 2, JSON.stringify(result))
    assert.deepEqual(derived, [input])
    assert.deepEqual(reviewed[0].fileTask?.service, service('84'))
  })
})

test('service checks survive file references, and operation-only cases have no implicit text criterion', async t => {
  const { session, reviewed, request } = setup(t)
  await session(async s => {
    const use = calls(s)
    const saved = await use('save_evaluation_file', { name: 'report.txt', content: '84' })
    const full = await use('run_probe', {
      ...args, ruleApplications, service: serviceInput(service('84')), deliverables: ['report.txt'], outputFileIds: [saved.file.id],
    })
    assert.equal(full.comparison, 2, JSON.stringify(full))
    assert.deepEqual(reviewed[0].fileTask?.outputs, { 'report.txt': '84' })
    // The original mandatory GET was a sample answer, outside the explicit cross-case ban.
    const expected = service('84')
    delete expected.routes[0].expect
    assert.deepEqual(reviewed[0].fileTask?.service, expected)
    const only = await use('run_probe', {
      ...args, ruleApplications, purpose: '再次查询', prompt: '查一下北仓库存。', service: service('11'),
      outputs: {}, deliverables: [],
    })
    assert.equal(only.comparison, 3, JSON.stringify(only))
    assert.equal(reviewed[1].expected, '')
    const checks = methods(reviewed[1], request)
    assert.ok(checks.some(m => m.kind === 'service'))
    assert.ok(!checks.some(m => m.kind === 'model' || m.kind === 'text'))
    // Resubmitting the same service input with changed checks is rejected instead of silently overwritten.
    const conflict = await use('run_probe', {
      ...args, ruleApplications, purpose: '再次查询', prompt: '查一下北仓库存。', service: serviceInput(service('11')),
      outputs: {}, deliverables: [],
    })
    assert.match(conflict.error, /serviceChecks/)
    assert.equal(reviewed.length, 2)
    const other = service('11')
    other.routes.push({ method: 'POST', path: '/reserve', response: 'reserved', expect: 'forbidden' })
    const added = await use('run_probe', {
      ...args, ruleApplications, purpose: '新增接口核对', prompt: '查一下南仓库存。',
      service: other, outputs: {}, deliverables: [],
    })
    assert.equal(added.comparison, 4, JSON.stringify(added))
    assert.deepEqual(publicFiles(reviewed.at(-1)!)?.service, publicService(other))
  })
})
