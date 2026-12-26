import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run, Check, Comparison } from '../contract.ts'
import { declareScenarios, prepareScenario, scenarioCheck, scenarioProtocol } from '../src/usage-scenarios.ts'
import { submittedRequirements } from '../src/project-journal.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { addConditions, workspace } from '../src/acceptance-evidence.ts'
import { independentRequirements } from '../src/evidence-overlap.ts'
import { evidenceReport } from '../src/evidence-report.ts'
import { taskInput } from '../src/execution.ts'
import { publicFiles, visibleFiles, filePrompt } from '../src/file-task.ts'

const request = '核对今日发票'
const example = '核对今日发票，按财务手册核对，并交付 result.json'
const key = 'test-only-credential-in-usage-checks'
function project(): Run {
  return {
    id: 'initial', projectId: 'project', title: 'office', createdAt: 1, updatedAt: 1, mode: 'offline',
    stage: 'planning', planner: 'offline', actor: 'fixture', harnessVersion: '1', activities: [],
    goal: '每天只说核对今日发票。', policy: 'independent', trial: example, dailyRequest: request,
  }
}
function task(prompt: string, path = 'result.json'): Check {
  return { label: 'daily', purpose: 'check', prompt, match: 'rubric', expected: '',
    fileTask: { inputs: { 'data.json': '[]' }, outputs: { [path]: '[]' } } }
}

test('public scenarios keep the submitted trial, source and requirement revision distinct', () => {
  const run = project()
  declareScenarios(run, [{ request }, { request: '每天只说' }, { request: '请核对发票' }], key)
  assert.deepEqual(run.usageScenarios?.map(s => s.source), ['user', 'goal', 'agent'])
  assert.equal(submittedRequirements(run).trial, example)
  assert.equal(submittedRequirements(run).dailyRequest, request)
  const first = run.usageScenarios![0]
  run.acceptance = workspace(run)
  declareScenarios(run, [{ request }], key)
  assert.throws(() => declareScenarios(run, [{ request, retained: 'changed' }], key), /版本/)
  assert.throws(() => declareScenarios(run, [{ request: key }], key), /凭据/)
  const next = project()
  next.conversation = { revision: 2 } as Run['conversation']
  declareScenarios(next, [{ request }], key)
  assert.equal(next.usageScenarios![0].id, first.id)
  assert.notEqual(next.usageScenarios![0].version, first.version)
  assert.equal(first.revision, 1)
})

test('collection and expected output stay separate from the observed daily input', () => {
  const run = project()
  declareScenarios(run, [{ request, retained: '财务手册' }], key)
  const fixed = scenarioCheck(run, task(example))
  assert.equal(fixed.prompt, example)
  assert.equal(fixed.scenarioVersion, undefined)
  const prompt = scenarioProtocol(run)!.dailyRequest!
  const actual = scenarioCheck(run, task(prompt))
  const files = publicFiles(actual)
  assert.equal(actual.scenarioVersion, run.usageScenarios![0].version)
  assert.equal(taskInput(actual), taskInput(scenarioCheck(run, task(prompt, 'different.json'))))
  assert.notEqual(taskInput(actual), taskInput(fixed))
  assert.deepEqual(files?.outputs, ['result.json'])
  assert.deepEqual(visibleFiles(files)?.outputs, [])
  assert.doesNotMatch(filePrompt(actual.prompt, files), /result.json|财务手册/)
})

test('wording, supplied knowledge, retained capability and source have separate scopes', () => {
  const run = project()
  const quote = '每次附核对规则，导出约定由工具保留。'
  run.goal += quote
  declareScenarios(run, [{ request }], key)
  const empty = scenarioProtocol(run)!
  assert.equal(empty.scenario, 'unknown')
  assert.equal(empty.basis, 'inferred')
  assert.equal(empty.scenarioEvidence, undefined)
  const scoped = { request, materials: '核对规则', retained: '导出约定', knowledge: 'mixed',
    knowledgeEvidence: { source: 'goal', quote } }
  const prior = run.usageScenarios![0].version
  declareScenarios(run, [scoped, { request: '另一项任务', knowledge: 'given', materials: '全套手册' }], key)
  assert.notEqual(run.usageScenarios![0].version, prior)
  const protocol = run.protocol = scenarioProtocol(run)!
  assert.equal(protocol.scenario, 'mixed')
  assert.equal(protocol.basis, 'explicit')
  assert.deepEqual(protocol.scenarioEvidence, scoped.knowledgeEvidence)
  assert.match(protocol.information, /核对规则/)
  assert.match(protocol.information, /导出约定/)
  const other = scenarioProtocol(run, '另一项任务')!
  assert.equal(other.scenario, 'given')
  assert.equal(other.basis, 'inferred')
  assert.equal(other.scenarioEvidence, undefined)
  assert.doesNotMatch(other.information, /导出约定/)
  assert.equal(scenarioProtocol(run, '第三种用法')!.scenario, 'unknown')
  assert.throws(() => scenarioProtocol(run, request, { ...protocol, scenario: 'given' }), /约定冲突/)
  assert.deepEqual(scenarioProtocol(run, request, { ...other, dailyRequest: request }), protocol)
  const withSource = { ...protocol, dailyRequest: other.dailyRequest }
  assert.deepEqual(scenarioProtocol(run, other.dailyRequest, withSource), withSource)
  assert.throws(() => declareScenarios(run, [{ ...scoped, knowledgeEvidence: { source: 'reference', quote: '无参考资料' } }], key), /原文|来源|依据/)
  assert.throws(() => declareScenarios(run, [{ ...scoped, knowledgeEvidence: { source: 'goal', quote: '   ' } }], key), /原文|依据|quote/)
  assert.deepEqual(scenarioProtocol(run), protocol)
})

test('a knowledge decision alone never changes a supplied task into a daily trial', () => {
  const run = project()
  const authored = { scenario: 'retained' as const, basis: 'inferred' as const, information: '核对规则', requirements: [] }
  const check = scenarioCheck(run, { ...task(example), protocol: scenarioProtocol(run, request, authored) })
  assert.equal(check.fileTask?.actorView, undefined)
  assert.deepEqual(visibleFiles(publicFiles(check))?.outputs, ['result.json'])
})

test('trial declarations are atomic, attributed and immutable once acceptance starts', () => {
  const run = project()
  run.fileTask = task(example).fileTask
  const quote = '每次按 JSON 结构比较 result.json。'
  run.goal += quote
  const rule = { source: 'goal', quote, check: { kind: 'file', path: 'result.json', evaluator: { kind: 'json' } } }
  const scenarios = [{ request, knowledge: 'given', materials: '手册' }]
  assert.throws(() => prepareScenario(run, { scenarios, crossCase: [{ ...rule, quote: '   ' }] }, key), /原文|quote|非空|条款内容/)
  assert.equal(run.usageScenarios, undefined)
  prepareScenario(run, { scenarios, crossCase: [rule] }, key)
  const rules = run.protocol!.crossCase
  assert.equal(rules?.[0].quote, quote)
  assert.deepEqual(scenarioProtocol(run, '另一任务')!.crossCase, rules)
  run.acceptance = workspace(run)
  prepareScenario(run, { scenarios, crossCase: [rule] }, key)
  assert.throws(() => prepareScenario(run, { crossCase: [] }, key), /版本/)
  assert.deepEqual(run.protocol!.crossCase, rules)
})

test('a long instruction cannot stand in for short-request evidence, even if credited by a reviewer', () => {
  const run = project()
  declareScenarios(run, [{ request }], key)
  const space = run.acceptance = workspace(run)
  const item = { description: '日常用语可完成任务', scope: 'required', kind: 'behavior',
    method: '运行独立案例', requirement: run.goal, dailyRequest: request }
  assert.throws(() => addConditions(run, space, [{ ...item, dailyRequest: '虚构用户的话' }]), /日常请求/)
  const [condition] = addConditions(run, space, [item])
  const title = conditionTitle(condition)
  const row = (prompt: string): Comparison => ({
    kind: 'validation', source: 'user', check: scenarioCheck(run, task(prompt), true),
    review: { status: 'accept', reason: '可用', covers: [title] },
    candidate: { output: '', durationMs: 1, skillRead: true },
    candidateVerdict: { status: 'pass', reason: '通过' },
  })
  const long = row(example), short = row(request)
  assert.deepEqual(independentRequirements(long, space.conditions), [])
  assert.deepEqual(independentRequirements(short, space.conditions), [title])
  run.comparisons = [long, short]
  space.candidate = 1
  run.assessment = {} as Run['assessment']
  assert.equal(evidenceReport(run), undefined)
  run.stage = 'ready'
  space.status = 'completed'
  const report = evidenceReport(run)!
  assert.deepEqual(report.scenarios[0].tested, [2])
  assert.deepEqual(report.scenarios[0].independent, [2])
  assert.equal(report.independent.passed, 1)
  assert.equal(report.specified.passed, 1)
  assert.deepEqual(report.pairedCases, [])
  assert.deepEqual(report.claims[0].cases, [])
  assert.ok(!JSON.stringify(report).includes('result.json'))
})

test('explicit collection instructions do not become daily evidence when the prompt matches', () => {
  const run = project()
  declareScenarios(run, [{ request }], key)
  const check = task(request)
  check.fileTask!.actorView = 'instructed'
  const provided = scenarioCheck(run, { ...check, protocol: scenarioProtocol(run) }, true)
  assert.equal(provided.fileTask?.actorView, 'instructed')
  assert.deepEqual(visibleFiles(publicFiles(provided))?.outputs, ['result.json'])
  assert.notEqual(taskInput(provided), taskInput(scenarioCheck(run, task(request))))
})
