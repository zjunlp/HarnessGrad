import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run, ServiceCheck, ServiceEvent, TaskService } from '../contract.ts'
import { bindCaseRules, readCrossCase } from '../src/case-rules.ts'
import { checkOperations } from '../src/evaluation/service.ts'
import { publicService, serviceInput, withServiceChecks } from '../src/service-contract.ts'
import { interpretationTools, reviseInterpretation } from '../src/task-interpretation.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { SubmissionIssue } from '../src/planner.ts'
import { bindTrial, publicRef } from './public-trial-fixture.ts'
import { digest, taskInput } from '../src/execution.ts'
import type { Execution } from '../src/project-contract.ts'

const a = { method: 'GET', path: '/alpha' } as const
const b = { method: 'GET', path: '/beta' } as const
const write = { method: 'POST', path: '/save' } as const
const base: TaskService = { routes: [a, b, write].map(op => ({ ...op, response: 'ok' })) }
const answer = { output: '', durationMs: 1, skillRead: null }
const events = (...xs: [typeof a | typeof b | typeof write, 'attempt' | 'success'][]): ServiceEvent[] =>
  xs.map(([op, event], i) => ({ ...op, event, sequence: i + 1 }))

test('all and any have different meanings and ordering checks every later action', () => {
  function grade(check: ServiceCheck, calls = [a, write, b]) {
    return checkOperations(withServiceChecks(base, [check]), { ...answer,
      service: { calls: calls.map(op => ({ ...op, status: 200 })) } }, true).status
  }
  assert.equal(grade({ kind: 'all', operations: [a, b], event: 'success' }, [a]), 'fail')
  assert.equal(grade({ kind: 'any', operations: [a, b], event: 'success' }, [b]), 'pass')
  const order: ServiceCheck = { kind: 'before', first: [a, b], then: [write], firstEvent: 'success', thenEvent: 'attempt' }
  assert.equal(grade(order), 'fail')
  assert.equal(grade(order, [a, b, write, write]), 'pass')
  assert.equal(grade(order, [write, a, b, write]), 'fail')
  assert.equal(grade({ ...order, firstMatch: 'any' }), 'pass')
  assert.equal(grade(order, []), 'pass') // Existence is a separate obligation.
  const counted = withServiceChecks(base, [{ kind: 'count', operation: write, event: 'attempt', count: 1 }])
  assert.equal(checkOperations(counted, { ...answer, service: {
    calls: [write, write].map(op => ({ ...op, status: 200 })),
    events: events([write, 'attempt'], [write, 'success']),
  } }, true).status, 'uncertain')
})

test('browser attempt counts and ordering need complete ordered evidence, including rejected requests', () => {
  const service = withServiceChecks({ ...base, browser: { title: 'Fixture' } }, [
    { kind: 'count', operation: write, event: 'attempt', count: 0 },
  ])
  const browser = { driver: 'fixture', chromium: 'fixture', actions: [], attemptedButtons: [], layout: publicService(service) }
  assert.equal(checkOperations(service, { ...answer, service: { calls: [], browser } }, true).status, 'uncertain')
  const rejected = events([write, 'attempt'])
  assert.equal(checkOperations(service, { ...answer, service: { calls: [], events: rejected,
    browser: { ...browser, attemptedButtons: [3] } } }, true).status, 'fail')
  assert.equal(checkOperations(service, { ...answer, service: { calls: [], events: [], browser } }, true).status, 'pass')
  assert.equal(checkOperations(service, { ...answer, service: { calls: [], events: [],
    browser: { ...browser, attemptedButtons: [3] } } }, true).status, 'uncertain')
  assert.equal(checkOperations(service, { ...answer, service: { calls: [], events: [{ ...write, event: 'success', sequence: 1 }], browser } }, true).status, 'uncertain')
  const existence = withServiceChecks({ ...base, browser: { title: 'Fixture' } }, [
    { kind: 'any', operations: [write], event: 'attempt' },
  ])
  assert.equal(checkOperations(existence, { ...answer, service: { calls: [],
    browser: { ...browser, attemptedButtons: [3] } } }, true).status, 'pass')
  assert.equal(checkOperations(existence, { ...answer, service: { calls: [], browser } }, true).status, 'fail')
  assert.equal(checkOperations(existence, { ...answer, service: { calls: [],
    browser: { ...browser, attemptedButtons: undefined } } }, true).status, 'uncertain')
})

test('explicit layout and declaration order survive normalization and remain bound to click evidence', () => {
  const web = { ...base, browser: { title: 'Fixture' } }
  const moved = { ...web, routes: base.routes.toReversed() }
  assert.deepEqual(publicService(moved), [write, b, a])
  assert.notDeepEqual(serviceInput(web), serviceInput(moved))
  const fixed = { ...moved, browser: { ...web.browser, layout: [a, b, write] } }
  assert.deepEqual(serviceInput(fixed), serviceInput(web))
  assert.throws(() => serviceInput({ ...fixed, browser: { ...fixed.browser, layout: [a, a, write] } }), /layout/)
  const service = withServiceChecks(moved, [{ ...write, expect: 'required' }])
  const browser = { driver: 'fixture', chromium: 'fixture', layout: [write, b, a],
    actions: [{ action: 'click' as const, button: 1, label: 'save', call: 1, pageDigest: 'p' }] }
  const submitted = { ...answer, service: { calls: [{ ...write, status: 200 }], browser } }
  assert.equal(checkOperations(service, submitted, true).status, 'pass')
  assert.equal(checkOperations(service, { ...submitted, service: { ...submitted.service,
    browser: { ...browser, layout: [a, b, write] } } }, true).status, 'uncertain')
  assert.equal(checkOperations(service, { ...submitted, service: { ...submitted.service,
    browser: { ...browser, layout: undefined } } }, true).status, 'uncertain')
  assert.equal(checkOperations(service, { ...answer, service: { calls: [],
    browser: { ...browser, layout: undefined, actions: [], attemptedButtons: [1] } } }, true).status, 'uncertain')
})

test('one original clause binds all prerequisites and subsequent attempts without fabricating API citations', () => {
  const quote = '读取两份记录后才能尝试保存。'
  const rules = readCrossCase([{ source: 'goal', quote, check: { kind: 'operation', expect: 'required', match: 'all',
    before: { quote: '才能尝试保存', event: 'attempt' } } }], quote)
  const bound = bindCaseRules(rules, [{ id: 'X1', status: 'applicable', targets: [a, b], beforeTargets: [write] }],
    { prompt: '执行', service: base, paths: [] })
  assert.equal(bound.service?.checks?.length, 2)
  assert.deepEqual(serviceInput(bound.service!), serviceInput(base))
  assert.throws(() => bindCaseRules(rules, [{ id: 'X1', status: 'applicable', targets: [a, b] }],
    { prompt: '执行', service: base, paths: [] }), /before/)
  assert.throws(() => readCrossCase([{ source: 'goal', quote, check: { kind: 'operation', expect: 'required', before: null } }], quote), /先后关系|before|明确/)
})

test('interpretation repair after observation appends provenance without changing source, old checks or scores', () => {
  const goal = '读取两份记录后才能尝试保存。'
  const run = { goal, reference: '', comparisons: [{ check: { protocol: { crossCase: [] } }, originalVerdict: { status: 'pass' } }] } as unknown as Run
  const old = JSON.stringify(run.comparisons)
  const revision = reviseInterpretation(run, [{ source: 'goal', quote: goal,
    check: { kind: 'operation', expect: 'required', match: 'all' } }], '修正全部必读的表示', 'secret')
  assert.equal(revision.postObservation, true)
  assert.equal(run.goal, goal)
  assert.equal(JSON.stringify(run.comparisons), old)
  assert.equal(run.interpretationRevisions?.length, 1)
  assert.deepEqual(reviseInterpretation(run, run.protocol?.crossCase, '重复恢复', 'secret'), revision)
  assert.throws(() => reviseInterpretation(run, [{ source: 'goal', quote: ' ', check: { kind: 'operation', expect: 'required' } }], '修改', 'secret'), /有效来源|条款内容/)
  assert.equal(run.interpretationRevisions?.length, 1)
})

test('public service recheck preserves the pinned score and refuses private or altered receipts', async () => {
  const goal = '必须读取两份记录。'
  const row: Comparison = { kind: 'development', source: 'user', publicCase: publicRef(),
    check: { label: 'fixture', purpose: 'trial', prompt: '执行', expected: '', match: 'rubric',
      fileTask: { inputs: {}, outputs: {}, service: base } },
    original: { ...answer, service: { calls: [{ ...a, status: 200 }] } },
    originalVerdict: { status: 'pass', reason: '旧判' }, executionIds: { original: 'public' } }
  const item: Execution = { id: 'public', scope: 'development', revision: 1, at: 1, side: 'original', status: 'completed',
    task: 'fixture', version: '', components: digest([]), environment: 'fixture', input: taskInput(row.check), answerDigest: digest(row.original) }
  const run = { id: 'run', goal, comparisons: [row], executionHistory: [item] } as unknown as Run
  bindTrial(run, row, item)
  const rule = { source: 'goal', quote: goal, check: { kind: 'operation', expect: 'required' } }
  reviseInterpretation(run, [rule], '解释', 'secret')
  const tool = interpretationTools(run, 'secret')[1]
  const session: SessionInput = {
    instructions: 'offline', context: {}, finish: 'finish', isDone: () => false, signal: new AbortController().signal,
    model: { model: 'offline', baseUrl: 'https://fixture.invalid', apiKey: 'secret' },
    tools: [{ ...tool, async execute(args) {
      try { return await tool.execute(args) }
      catch (e) { if (e instanceof SubmissionIssue) return { error: e.message }; throw e }
    } }],
  }
  const submit = (reason: string) => dispatchTool(session, { kind: 'tool', name: tool.name, args: {
    execution: 'public', reason, ruleApplications: [{ id: 'X1', status: 'applicable', targets: [a, b] }],
  } })
  assert.equal((await submit('复核遗漏项')).isError, true)
  assert.equal((await submit('只改理由')).blocked, true)
  reviseInterpretation(run, [{ ...rule, check: { ...rule.check, match: 'all' } }], '明确必达', 'secret')
  const prior = JSON.stringify(row)
  const result = JSON.parse((await submit('复核遗漏项')).output)
  assert.equal(result.finding.status, 'fail')
  assert.equal(JSON.stringify(row), prior)
  assert.equal(run.serviceRechecks?.length, 1)
  row.kind = 'validation'
  await assert.rejects(tool.execute({ execution: 'public', reason: '不得越权', ruleApplications: [] }), /公开/)
  row.kind = 'development'
  row.original!.output = 'changed'
  await assert.rejects(tool.execute({ execution: 'public', reason: '不得改件', ruleApplications: [] }), /公开/)
  assert.equal(run.serviceRechecks?.length, 1)
})
