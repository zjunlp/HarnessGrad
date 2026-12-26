import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition, type AcceptanceSpace } from '../src/acceptance-contract.ts'
import { registerRisks, riskPreflight, riskState, validateRiskControl } from '../src/acceptance-risks.ts'
import { independentCases, independentRequirements } from '../src/evidence-overlap.ts'
import { diagnosticControls, evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import type { Control } from '../src/evaluation/types.ts'
import { reviewFileProbe } from '../src/file-probes.ts'

const context = {
  model: { apiKey: 'synthetic', baseUrl: '', model: 'offline' },
  signal: new AbortController().signal,
  grade: async () => assert.fail('unexpected model request'),
}
const condition: AcceptanceCondition = {
  id: 'C1', kind: 'behavior', requirement: 'deliver both arrays', description: 'empty picks', method: 'file', status: 'missing',
}
const title = conditionTitle(condition)
const path = 'picks.json'
const outputs = { [path]: '[]', 'exceptions.json': '["A"]' }
const missing = {
  conditionId: condition.id, purpose: 'required', scope: 'isolated',
  hypothesis: 'Omit the picking file when the queue is empty', targetFiles: [path],
}
const removal = {
  riskId: 'H1', derivation: 'A cannot ship, so the queue is empty.', changes: [{ path, remove: true }],
}

async function measured(contrasts: object[], plan: object = missing) {
  const space = { conditions: [condition] } as AcceptanceSpace
  space.risks = registerRisks(space, [plan])
  const row: Comparison = {
    kind: 'validation', source: 'user',
    check: {
      label: 'dispatch', purpose: title, prompt: 'Allocate all orders.', expected: '', match: 'exact',
      fileTask: { inputs: { 'order.csv': 'id,stock\nA,0\n' }, outputs },
    },
  }
  row.review = await reviewFileProbe({
    ...context, goal: title, previous: [], check: row.check, requirements: [title],
    risks: space.risks.map(risk => ({ ...risk, requirement: 1 })),
  }, async () => ({
    issues: [],
    origins: [{ requirement: 1, method: 'original', records: [{ source: 'inputs/order.csv', lines: [2] }] }],
    contrasts,
  }))
  const grading = await prepareGrading(row, context)
  assert.equal(grading.status, 'validated', grading.reason)
  row.candidate = { output: '', artifacts: { ...outputs }, durationMs: 1, skillRead: null }
  ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], context)
  assert.equal(row.candidateVerdict.status, 'pass')
  return { row, space, state: () => riskState([row], 'candidate', space)[0] }
}

test('omitting a pinned path exercises inventory, and recording an error hypothesis requires an explicit judgment', async () => {
  const plan = { ...missing, criterion: '@delivery', change: 'missing' }
  const { row, state } = await measured([removal], plan)
  assert.equal(state().status, 'verified')
  assert.equal(state().hypothesisStatus, 'unassessed')
  assert.equal(state().checks[0].criterion, '@delivery')
  assert.deepEqual(state().checks[0].changes, [{ path, kind: 'missing' }])
  assert.equal(row.grading!.checks[1].actual['@file:' + path], 'fail')
  assert.equal(row.grading!.checks[1].actual['@delivery'], 'fail')
  for (const supportsHypothesis of [true, false]) {
    const explicit = await measured([{ ...removal, supportsHypothesis }], plan)
    assert.equal(explicit.state().hypothesisStatus, supportsHypothesis ? 'supported' : 'unsupported')
    explicit.row.candidate!.artifacts![path] = 'altered'
    assert.equal(explicit.state().hypothesisStatus, 'unassessed')
  }
  const conflict = await measured([{ ...removal, hypothesis: 'Other error', supportsHypothesis: true }], plan)
  assert.equal(conflict.state().hypothesis, missing.hypothesis)
  assert.equal(conflict.state().hypothesisStatus, 'unassessed')
  const revised = await measured([
    { ...removal, changes: [{ path, replace: '' }], supportsHypothesis: false },
    { ...removal, supportsHypothesis: true },
  ])
  assert.deepEqual(revised.state().checks.map(c => c.supportsHypothesis), [false, true])
  assert.equal(revised.state().hypothesisStatus, 'supported')
  delete revised.row.grading!.riskBinding
  assert.equal(revised.state().hypothesisStatus, 'unassessed')
})

test('a zero-byte file only demonstrates a content rejection when the author has not specified the type of error', async () => {
  const { row, state } = await measured([{ ...removal, changes: [{ path, replace: '' }] }])
  assert.deepEqual(state().checks[0].changes, [{ path, kind: 'empty' }])
  assert.equal(row.grading!.checks[1].actual['@delivery'], 'pass')
  assert.equal(state().hypothesisStatus, 'unassessed')
  assert.equal(state().checks[0].criterion, '@file:' + path)
})

test('a post-answer inventory check may start without a prior control and cannot create a blind observation', async () => {
  const { row, space, state } = await measured([])
  const saved = structuredClone(row)
  validateRiskControl(space, row, 'H1', '@delivery')
  const tests: Control[] = [
    { name: 'complete', artifacts: outputs, expected: { '@delivery': 'pass' } },
    { name: 'missing', artifacts: { 'exceptions.json': outputs['exceptions.json'] }, expected: { '@delivery': 'fail' } },
  ]
  const diagnostic = {
    comparison: 1, version: row.grading!.version, at: 1, riskId: 'H1', criterion: '@delivery',
    positive: 1, negative: 2, derivation: removal.derivation, tests, status: 'validated' as const,
    checks: await diagnosticControls(row, tests, context),
  }
  space.resources = {
    projectId: 'offline', runId: 'offline', spaceId: 'offline', sources: [], evidence: [], findings: [],
    jobs: [], files: [], methods: [], applications: [], diagnostics: [diagnostic],
  }
  assert.deepEqual(state().checks.map(c => [c.source, c.status]), [['diagnostic', 'verified']])
  assert.equal(state().status, 'unverified')
  assert.equal(state().hypothesisStatus, 'unassessed')
  assert.deepEqual(row, saved)
  const other = structuredClone(tests)
  other[1].artifacts = { [path]: outputs[path] }
  space.resources.diagnostics = [{ ...diagnostic, tests: other, checks: await diagnosticControls(row, other, context) }]
  assert.equal(state().checks[0].status, 'unverified')
  space.resources.diagnostics = [{ ...diagnostic, version: 'replaced' }]
  assert.deepEqual(state().checks, [])
})

test('an inventory diagnosis on one of two allowed outputs preserves the earlier inconclusive control', async () => {
  const { row, state, space } = await measured([{ ...removal, changes: [] }], {
    ...missing, targetFiles: Object.keys(outputs),
  })
  const before = state()
  assert.equal(before.status, 'indistinguishable')
  const tests: Control[] = [
    { name: 'submitted', artifacts: { ...row.candidate!.artifacts }, expected: { '@delivery': 'pass' } },
    { name: 'omitted', artifacts: { ...row.candidate!.artifacts }, expected: { '@delivery': 'fail' } },
  ]
  delete tests[1].artifacts![path]
  const checks = await diagnosticControls(row, tests, context)
  const extra = {
    comparison: 1, version: row.grading!.version, at: 1, riskId: 'H1', criterion: '@delivery',
    positive: 1, negative: 2, derivation: removal.derivation, tests, checks, status: 'validated' as const,
  }
  space.resources = {
    projectId: 'offline', runId: 'offline', spaceId: 'offline', sources: [], evidence: [], findings: [],
    jobs: [], files: [], methods: [], applications: [], diagnostics: [extra],
  }
  const after = state()
  assert.deepEqual(after.checks.map(c => [c.source, c.status]), [
    ['review', 'indistinguishable'], ['diagnostic', 'verified'],
  ])
  assert.deepEqual(after.checks[1].changes, [{ path, kind: 'missing' }])
  assert.deepEqual({ ...after, checks: after.checks.slice(0, 1) }, before)
  assert.equal(independentCases([row]).size, 1)
  space.resources.diagnostics = [{ ...extra, changes: [{ path, kind: 'empty' }] }]
  assert.equal(state().checks[1].status, 'unverified')
})

test('a requested risk check reports indistinguishable controls without blind beforeReveal gating', async () => {
  const { row, space } = await measured([{ ...removal, changes: [] }], {
    ...missing, change: 'missing',
  })
  assert.equal(riskState([row], 'candidate', space)[0].status, 'indistinguishable')
  delete row.candidate
  delete row.candidateVerdict
  assert.deepEqual(riskPreflight(row, space, ['H1']), { conflicts: [], missing: [] })
  assert.equal(riskState([row], 'candidate', space)[0].status, 'unverified')
})

test('binary metadata does not prove the contents, erase a readable observation or make a repeated input novel', () => {
  const row: Comparison = {
    kind: 'validation', source: 'user',
    check: {
      label: 'read', purpose: 'read', prompt: 'Process the invoice', expected: '', match: 'exact',
      fileTask: {
        inputs: { 'input.bin': 'YQ==' }, outputs: { 'output.bin': 'Yg==' },
        encodings: { 'input.bin': 'base64', 'output.bin': 'base64' },
      },
    },
    review: {
      status: 'accept', reason: 'offline', covers: ['text', 'binary'],
      independentCoverage: ['text', 'binary'],
      origins: [
        { requirement: 'text', method: 'original', records: [{ source: 'prompt', lines: [1], digest: 'fixture' }] },
        { requirement: 'binary', method: 'original', records: [{ source: 'inputs/input.bin', lines: [], digest: 'fixture' }] },
      ],
    },
  }
  assert.equal(independentCases([row]).has(row), true)
  assert.deepEqual(independentRequirements(row), ['text'])
  const prior = structuredClone(row)
  prior.kind = 'development'
  prior.check.fileTask!.outputs = { 'new.txt': 'different answer' }
  delete prior.check.fileTask!.encodings!['output.bin']
  assert.equal(independentCases([row, prior]).size, 0)
})

test('a fixed binary file is measured only by the bound submission and the byte comparator', async () => {
  const fixed: AcceptanceCondition = { ...condition, verification: 'fixed' }
  const path = 'report.bin'
  const row: Comparison = {
    kind: 'validation', source: 'user',
    check: {
      label: 'report', purpose: title, prompt: 'Return the fixed report.', expected: '', match: 'exact',
      fileTask: { inputs: {}, outputs: { [path]: 'YQ==' }, encodings: { [path]: 'base64' } },
    },
    review: {
      status: 'accept', reason: 'offline', covers: [title], independentCoverage: [],
      origins: [{ requirement: title, method: 'unknown', records: [], delivery: '@file:' + path }],
    },
  }
  const grading = await prepareGrading(row, context)
  assert.equal(grading.status, 'validated', grading.reason)
  assert.deepEqual(independentRequirements(row, [fixed], 'candidate'), [])
  row.candidate = {
    output: '', artifacts: { [path]: 'YQ==' }, artifactEncodings: { [path]: 'base64' }, durationMs: 1, skillRead: null,
  }
  ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], context)
  assert.equal(row.candidateVerdict.status, 'pass')
  assert.deepEqual(independentRequirements(row, [fixed]), [title])
  assert.deepEqual(independentRequirements(row, [condition]), [])
  const method = grading.methods.find(m => m.path === path)!
  method.kind = 'text'
  assert.deepEqual(independentRequirements(row, [fixed]), [])
  method.kind = 'bytes'
  row.candidate.artifacts![path] = 'Yg=='
  assert.deepEqual(independentRequirements(row, [fixed]), [])
})

test('a reviewed transformation is distinct from reusing exposed data as a new sample', async () => {
  const { row } = await measured([])
  const origin = row.review!.origins![0]
  origin.method = 'derived'
  assert.deepEqual(independentRequirements(row), [])
  origin.transformation = 'Hold orders fixed and change only the available inventory.'
  assert.deepEqual(independentRequirements(row), [title])
  const prior = structuredClone(row)
  prior.kind = 'development'
  prior.check.expected = 'Changed reference'
  assert.equal(independentCases([row, prior]).size, 0)
  origin.method = 'reused'
  assert.deepEqual(independentRequirements(row), [])
})
