import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check, Comparison, FileTask } from '../contract.ts'
import { methods } from '../src/evaluation/bindings.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from '../src/evaluation/engine.ts'
import { gradingActivity } from '../src/grading-activity.ts'

const left = 'private-a.txt', right = 'private-b.txt'
const ctx: GradingContext = {
  model: { model: 'fixture', baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture' },
  signal: new AbortController().signal,
  grade: async ({ outputs }) => outputs.map(() => ({ status: 'pass', reason: 'private-finding' })),
}

function trial(files: Partial<FileTask>, extra: Partial<Check> = {}): Comparison {
  return {
    kind: 'development', source: 'user',
    check: {
      label: 'private-label', prompt: 'private-prompt', match: 'exact', purpose: 'private-purpose', expected: '',
      fileTask: { inputs: {}, deliverables: [left, right], outputs: {}, ...files }, ...extra,
    },
    original: { output: '', durationMs: 1, skillRead: null, artifacts: { [left]: 'A', [right]: 'B' } },
  }
}

async function locked(row: Comparison) {
  const plan = await prepareGrading(row, ctx)
  assert.equal(plan.status, 'validated', plan.reason)
  const activity = gradingActivity(row)
  assert.doesNotMatch(JSON.stringify(activity), /private-|\.txt/)
  return activity
}

test('partial coverage counts targets once, excluding joint context and a service without operation checks', async () => {
  const row = trial({
    outputs: { [left]: 'A' }, evaluators: { [left]: { kind: 'text' } },
    service: { routes: [{ method: 'GET', path: '/private-route', response: 'private-value' }] },
  }, { scoring: { criteria: [{
    id: 'private-id', requirement: 'private-rule', kind: 'model', path: left, expected: 'private-reference',
    contextFiles: [right], requiredFiles: [right],
  }] } })
  const activity = await locked(row)
  assert.equal(row.grading!.methods.filter(m => m.path === left).length, 2)
  assert.deepEqual(activity.fileGrading, {
    declaredFiles: 2, filesWithCriteria: 1, reply: 'optional', replyContent: 'none',
    service: 'context', environment: false, script: false,
  })
  for (const text of [activity.start, activity.summary]) {
    assert.match(text, /共 2 个文件，仅 1 个有判据/)
    assert.match(text, /未设置服务操作判据/)
    assert.doesNotMatch(text, /服务操作记录|回答正文/)
  }
  const [verdict] = await evaluateAnswers(row, ['original'], ctx)
  assert.equal(verdict.status, 'uncertain')
  row.originalVerdict = verdict
  assert.deepEqual(gradingActivity(row), activity)
})

test('all targets can have criteria even with empty references and missing submissions', async () => {
  const row = trial({ deliverables: undefined, outputs: { [left]: '', [right]: 'B' }, reply: 'forbidden' },
    { expected: 'private-description' })
  delete row.original!.artifacts![right]
  const activity = await locked(row)
  assert.equal(activity.fileGrading?.filesWithCriteria, 2)
  assert.equal(activity.fileGrading?.replyContent, 'none')
  assert.match(activity.start, /2 个文件均有判据.*省略正文/)
  assert.doesNotMatch(activity.summary, /符合|正确|通过/)
  assert.equal((await evaluateAnswers(row, ['original'], ctx))[0].status, 'fail')
})

test('reply content, delivery constraints and environment checks remain independent', async () => {
  const row = trial({ reply: 'optional', environment: 'private-profile' }, {
    scoring: { criteria: [{ id: 'reply', kind: 'text', requirement: 'private-reply', expected: 'private-answer' }] },
  })
  const activity = await locked(row)
  assert.equal(activity.fileGrading?.replyContent, 'ifSubmitted')
  assert.equal(activity.fileGrading?.filesWithCriteria, 0)
  assert.equal(activity.fileGrading?.environment, true)
  assert.match(activity.start, /回答正文内容（如有提交）.*任务环境记录.*均无内容判据/)
  for (const kind of ['validation', 'regression', 'ablation'] as const) {
    const hidden = gradingActivity({ ...row, kind })
    assert.equal(hidden.fileGrading, undefined)
    assert.doesNotMatch(JSON.stringify(hidden), /private-|清单|正文|文件|任务环境/)
  }
})

test('only an explicit optional setting exempts an empty reply from a separate content criterion', async () => {
  for (const reply of [undefined, 'optional'] as const) {
    const row = trial({ reply }, {
      scoring: { criteria: [{ id: 'reply', kind: 'text', requirement: 'private-reply', expected: 'private-answer' }] },
    })
    const activity = await locked(row)
    assert.equal(activity.fileGrading?.reply, 'optional')
    assert.equal(activity.fileGrading?.replyContent, reply ? 'ifSubmitted' : 'criterion')
    assert.match(activity.summary, reply ? /回答正文内容（如有提交）/ : /回答正文内容（含空提交）/)
    const [verdict] = await evaluateAnswers(row, ['original'], ctx)
    const finding = verdict.findings!.find(item => item.id === 'reply')!
    assert.equal(finding.outcome ?? finding.status, reply ? 'not_applicable' : 'fail')
  }
})

test('a script may access all submissions without declaring any individual content target', () => {
  const row = trial({}, {
    scoring: { criteria: [{ id: 'code', kind: 'python', requirement: 'private-rule', script: 'private-script' }] },
  })
  // Exercise the journal projection without executing a user program.
  row.grading = { version: 'fixture', status: 'validated', methods: methods(row.check, ctx), checks: [] }
  const activity = gradingActivity(row)
  assert.equal(activity.fileGrading?.filesWithCriteria, 0)
  assert.equal(activity.fileGrading?.replyContent, 'none')
  assert.match(activity.start, /自定义脚本判项.*无单独的内容判据/)
  assert.doesNotMatch(activity.summary, /仅核对|private-/)
})
