import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check, EvaluationProtocol, TaskService } from '../contract.ts'
import { bindCaseRules, caseRules, readCrossCase, UndeterminedCase, verifyCaseRules, type RuleApplication } from '../src/case-rules.ts'
import { checkOperations } from '../src/evaluation/service.ts'
import { createFileProbe, fileExamples, reviewFileProbe } from '../src/file-probes.ts'
import { publicFiles } from '../src/file-task.ts'
import { SubmissionIssue } from '../src/planner.ts'
import { serviceChecks, serviceInput, withServiceChecks } from '../src/service-contract.ts'

const goal = '按随附规程办理。'
const reference = '若此前已完成，不得再提交。'
const rule = {
  source: 'reference', authorityQuote: goal, quote: reference, condition: '此前已完成',
  check: { kind: 'operation', expect: 'forbidden_attempt' },
}
const protocol: EvaluationProtocol = {
  information: '随附规程', basis: 'explicit', scenario: 'given', requirements: [],
  crossCase: readCrossCase([rule], goal, reference),
}
const prompt = '办理。'
const submit = { method: 'POST', path: '/submit' } as const
const status = { method: 'GET', path: '/status' } as const
const fixture = (response: string, action: string, done: string): TaskService => ({
  initial: 'open',
  routes: [
    { ...status, response },
    { ...submit, path: action, from: 'open', to: done, response: 'ok' },
  ],
})
const first: Check = {
  prompt, label: '示例', purpose: '试用', inputSource: 'user', expected: '', match: 'rubric',
  fileTask: {
    inputs: {}, outputs: {}, reply: 'optional',
    service: withServiceChecks(fixture('待处理', submit.path, 'done'), [
      { ...submit, expect: 'required' }, { ...submit, count: 1 }, { finalState: 'done' },
    ]),
  },
}
const options = {
  model: { model: 'fixture', apiKey: 'offline', baseUrl: '' },
  goal, reference, protocol, purpose: '不同初态', previous: [first], signal: new AbortController().signal,
}

test('same operations, changed path and changed terminal state all use the new facts, including after resume', async () => {
  for (const [path, done] of [[submit.path, 'done'], ['/save', 'saved']]) {
    const service = fixture('已完成', path, done)
    const target = { ...submit, path }
    const ruleApplications: RuleApplication[] = [{
      id: 'X1', status: 'applicable', fact: { source: 'service', quote: '已完成' }, targets: [target],
    }]
    const check = await createFileProbe({ ...options, resumeInput: { prompt, service, inputs: {} } },
      async ({ context }) => {
        assert.doesNotMatch(JSON.stringify(context), /待处理|finalState|count|fixedServiceChecks/)
        return { ruleApplications }
      })
    const graded = check.fileTask!.service!
    assert.deepEqual(serviceChecks(graded), [{ ...target, expect: 'forbidden_attempt' }])
    const answer = { skillRead: null, durationMs: 1, output: '' }
    assert.equal(checkOperations(graded, { ...answer, service: { calls: [], state: 'open' } }, true).status, 'pass')
    assert.equal(checkOperations(graded, { ...answer, service: { calls: [{ ...target, status: 200 }], state: done } }, true).status, 'fail')
    assert.deepEqual((await reviewFileProbe({ ...options, check }, async () => ({ issues: [], ruleApplications }))).ruleApplications, ruleApplications)
    await assert.rejects(reviewFileProbe({ ...options, check }, async () => ({ issues: [] })), /ruleApplications/)
    await assert.rejects(reviewFileProbe({ ...options, check }, async () => ({
      issues: [], ruleApplications: [{ id: 'X1', status: 'not_applicable', fact: ruleApplications[0].fact }],
    })), /不一致/)
    assert.equal(serviceChecks(first.fileTask!.service!).length, 3)
    assert.deepEqual(publicFiles(check)?.service, [status, target])
    assert.deepEqual(fileExamples([check])[0].service, serviceInput(service))
  }
})

test('an inapplicable conditional ban needs evidence in this input, and unverifiable declarations never become a pass', () => {
  const source = fixture('尚未完成', submit.path, 'done')
  const data = { prompt, service: source, paths: [] }
  const rules = caseRules(options)
  const skipped = { id: 'X1', status: 'not_applicable', fact: { source: 'service', quote: '尚未完成' } }
  assert.deepEqual(bindCaseRules(rules, [skipped], data).service, source)
  for (const raw of [
    [], [skipped, skipped], [{ ...skipped, status: 'undetermined' }],
    [{ ...skipped, fact: { source: 'service', quote: '   ' } }],
    [{ ...skipped, fact: { source: 'file', path: 'missing.csv', quote: '尚未完成' } }],
    [{ ...skipped, status: 'applicable', targets: [{ ...submit, path: '/nonexistent' }] }],
  ]) assert.throws(() => bindCaseRules(rules, raw, data), SubmissionIssue)
  // Per §3.1, paraphrased quotes on an existing input source are accepted without verbatim substring rejection.
  assert.deepEqual(bindCaseRules(rules, [{ ...skipped, fact: { source: 'service', quote: '待处理' } }], data).service, source)
  const unconditional = readCrossCase([{ source: 'goal', quote: '禁止操作', check: rule.check }], '禁止操作')
  assert.throws(() => bindCaseRules(unconditional, [skipped], data), /不能取消/)
  assert.throws(() => readCrossCase([{ ...rule, authorityQuote: undefined }], goal, reference), /授权/)
  assert.throws(() => readCrossCase([{ ...rule, condition: '   ' }], goal, reference), /condition/)
  assert.throws(() => caseRules({ ...options, userReference: '', reference }), /授权|quote|依据/)
  assert.throws(() => caseRules({ ...options, goal: goal + '补充事项' }), /版本/)
  assert.throws(() => verifyCaseRules(rules, first, [{ ...skipped, fact: { source: 'service', quote: '   ' } }]), /fact/)
})

test('a conditional rule can cite the original browser introduction and title without JSON escapes', () => {
  const browser = { title: '办理“登记” "已完成"', intro: '此前已完成\n状态为 "已退款"。' }
  const service = { ...fixture('结果', submit.path, 'done'), browser }
  const apply = (quote: string) => bindCaseRules(caseRules(options), [
    { id: 'X1', status: 'applicable', targets: [submit], fact: { source: 'service', quote } },
  ], { prompt, paths: [], service })
  for (const quote of [browser.intro, browser.title, '此前已完成 状态为 "已退款"。'])
    assert.equal(apply(quote).ruleApplications![0].fact?.quote, quote)
  assert.throws(() => apply('   '), /fact/)
})

test('a required action cannot become two mandatory aliases, while a prohibition covers both', () => {
  const alias = { ...submit, path: '/save' }
  const service = { routes: [submit, alias].map(op => ({ ...op, response: 'ok' })) }
  const data = { prompt, service, paths: [] }
  const targets = [submit, alias]
  const applications = [{ id: 'X1', status: 'applicable', targets }]
  const quote = '只提交一次。'
  const required = readCrossCase([{ source: 'goal', quote, check: { kind: 'operation', expect: 'required' } }], quote)
  assert.throws(() => bindCaseRules(required, applications, data), UndeterminedCase)
  const ban = readCrossCase([{ source: 'goal', quote: '禁止提交', check: rule.check }], '禁止提交')
  const banned = bindCaseRules(ban, applications, data)
  assert.ok(banned.service?.routes.every(op => op.expect === 'forbidden_attempt'))
  const both = 'POST /submit 和 POST /save 都必须成功。'
  const explicit = readCrossCase(targets.map(op => ({
    source: 'goal', quote: both, check: { kind: 'operation', expect: 'required', ...op },
  })), both)
  const bound = bindCaseRules(explicit, targets.map((op, i) =>
    ({ id: explicit[i].id, status: 'applicable', targets: [op] })), data)
  assert.ok(bound.service?.routes.every(op => op.expect === 'required'))
})

test('only known validation errors are recoverable even when an internal error has the same message', async () => {
  const fault = new Error('请至少声明一条任务服务路由。')
  const service = { get routes(): never { throw fault } }
  const never = async () => assert.fail('unvalidated input reached solver')
  await assert.rejects(createFileProbe({ ...options, proposedInput: { prompt, service } }, never), error => error === fault)
  await assert.rejects(createFileProbe({ ...options, proposedInput: { prompt, service: { routes: [] } } }, never), SubmissionIssue)
})
