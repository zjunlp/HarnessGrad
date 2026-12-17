import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Run, Skill } from '../contract.ts'
import { example, type Runtime } from '../src/config.ts'
import { digest, execution, matchingAnswer, priorSubmission } from '../src/execution.ts'

const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'private-test-token' }
const runtime: Runtime = {
  actor: model,
  planner: model,
  status: {
    harnesses: [{ id: 'codex', versions: ['fixture'] }],
    mode: 'offline',
    available: true,
    example,
    actor: model.model,
    planner: model.model,
  },
}
const run: Run = {
  id: 'first',
  projectId: 'project',
  title: 'trial',
  goal: 'process an input file',
  createdAt: 1,
  updatedAt: 2,
  actor: model.model,
  planner: model.model,
  harness: 'codex',
  harnessVersion: 'fixture',
  mode: 'offline',
  stage: 'unchanged',
  activities: [],
  conversation: { revision: 1, messages: [] },
}
const row: Comparison = {
  kind: 'development',
  source: 'user',
  check: {
    label: 'trial',
    prompt: 'make a report',
    expected: '',
    match: 'exact',
    purpose: 'test',
    fileTask: { inputs: { 'in.txt': 'alpha' }, outputs: { 'out.txt': 'SECRET' } },
  },
}
const one: Skill = { name: 'one', summary: 'One', markdown: 'First' }
const two: Skill = { name: 'two', summary: 'Two', markdown: 'Second' }

test('execution version describes the input the actor saw and never includes grading material or a credential', () => {
  const issue = (task = row, actor = runtime.actor, plugins = [one, two]) =>
    execution(run, { ...runtime, actor }, task, 'candidate', plugins)
  const ticket = issue()
  const changed = structuredClone(row)
  changed.check.fileTask!.outputs!['out.txt'] = 'CORRECTION'
  changed.check.label = 'task 2'
  assert.equal(issue(changed).version, ticket.version)
  assert.equal(issue(row, { ...model, apiKey: 'rotated' }).version, ticket.version)
  assert.doesNotMatch(JSON.stringify(ticket), /private-test-token|SECRET/)
  assert.notEqual(issue(row, { ...model, thinkingLevel: 'high' }).version, ticket.version)
  assert.notEqual(issue(row, { ...model, baseUrl: 'https://other.invalid' }).version, ticket.version)
  assert.notEqual(issue(row, model, [two, one]).version, ticket.version)
  assert.equal(issue(row, model, [{ ...one, summary: 'alternative name' }, two]).version, ticket.version)
  changed.check.fileTask!.inputs['in.txt'] = 'alpha\n'
  assert.notEqual(issue(changed).version, ticket.version)
  changed.check.fileTask!.inputs['in.txt'] = 'alpha'
  changed.check.fileTask!.outputs = { 'report.txt': 'SECRET' }
  assert.notEqual(issue(changed).version, ticket.version)
})

test('only unambiguous public answers can be regraded across revisions in one project', () => {
  const ticket = execution(run, runtime, row, 'original', [])
  const answer = { output: 'ok', skillRead: null, durationMs: 15 }
  const saved = { ...ticket, status: 'completed' as const, answerDigest: digest(answer) }
  const measured = { ...row, original: answer, executionIds: { original: ticket.id } }
  const previous = { ...run, comparisons: [measured], executionHistory: [saved] }
  const next = {
    ...run,
    id: 'second',
    parentId: run.id,
    goal: 'updated',
    conversation: { revision: 2, messages: [] },
  }
  assert.ok(matchingAnswer(saved, ticket, answer))
  assert.equal(matchingAnswer(saved, ticket, { ...answer, output: 'edited' }), false)
  assert.equal(priorSubmission(next, previous, row, ticket)?.id, ticket.id)
  assert.equal(priorSubmission({ ...next, projectId: 'elsewhere' }, previous, row, ticket), undefined)
  assert.equal(priorSubmission(next, previous, row, { ...ticket, scope: 'installation' }), undefined)
  assert.equal(priorSubmission(next, previous, row, { ...ticket, side: 'candidate' }), undefined)
  assert.equal(priorSubmission(next, previous, row, { ...ticket, scope: 'validation' }), undefined)
  previous.executionHistory.push({ ...saved, id: 'repeated' })
  previous.comparisons.push({ ...measured, executionIds: { original: 'repeated' } })
  assert.equal(priorSubmission(next, previous, row, ticket), undefined)
})
