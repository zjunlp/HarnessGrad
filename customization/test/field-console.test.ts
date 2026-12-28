import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import type { Runtime } from '../src/config.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'

const runtime = { actor: { apiKey: 'actorCredential' }, planner: { apiKey: 'planner. credential' } } as Runtime

function trial(recommendation: string): Run {
  return {
    id: 'example', title: 'Daily review', createdAt: 1, updatedAt: 2, stage: 'ready', mode: 'offline',
    actor: 'fixture', planner: 'fixture', harnessVersion: 'fixture', goal: 'Test', activities: [],
    fileTask: { inputs: { 'batch.csv': 'table' }, outputs: {} },
    acceptance: {
      id: 'review', startedAt: 1, updatedAt: 2, status: 'completed', candidate: 1, conditions: [], proofs: [],
      cases: [{ id: 'case', purpose: 'Daily request', conditionIds: [], draft: {
        rejected: [{ stage: 'input', reason: 'Duplicate', input: { prompt: 'discarded draft' } }],
      } }],
      notes: ['review memo'],
      resources: {
        projectId: 'project', runId: 'example', spaceId: 'trial-space', sources: [], evidence: [], findings: [],
        jobs: [], methods: [], applications: [],
        files: [{ id: 'scratch', name: 'batch.csv', content: 'copied table' },
          { id: 'reference', name: 'reviewer.txt', content: 'other table' }],
      },
      field: {
        access: [{ at: 1, revision: 'version', links: [], sections: ['private section'] }],
        calculations: [{ at: 1, revision: 'version', entries: [], code: 'private code', ok: true }],
        report: {
          version: 2, revision: 'version', findings: [{ area: 'batch', text: recommendation, links: [] }], limitations: [],
          coverage: { cases: 1, inputs: 1, repeats: 0, pairs: 0, exceptions: [] },
        },
      },
    },
  }
}

function project(run: Run) {
  const review = consoleSnapshot(run, runtime).acceptance
  return review && 'field' in review ? review.field : undefined
}

test('authorized plain advice is not censored for business filename overlap, while unreleased runs stay hidden', () => {
  const run = trial('仅在只读时采用。核对“本批数据”和 batch.csv。库存缺失时停止。保留复核。')
  const before = structuredClone(run)
  const result = project(run)
  assert.equal(result?.report?.findings[0].text, '仅在只读时采用。核对“本批数据”和 batch.csv。库存缺失时停止。保留复核。')
  assert.deepEqual(run, before)
  run.stage = 'validating'
  assert.equal(project(run), undefined)
})

test('credentials and secret tokens are withheld from released field advice while preserving clean findings', () => {
  for (const risk of ['actorCredential', 'Authorization: Bearer sk-fakevalue']) {
    const result = project(trial('只读。查看 batch.csv 和 ' + risk + '。停止。'))
    assert.equal(result?.withheld, true, risk)
    assert.equal(result?.report?.findings[0].text, '', risk)
  }
  const run = trial('Use read only.')
  const report = run.acceptance!.field!.report!
  report.limitations = ['Manual review.', 'actorCredential']
  report.findings.push({ area: 'reuse', text: 'Authorization: Bearer sk-fakevalue', links: [] })
  const result = project(run)
  assert.equal(result?.withheld, true)
  assert.equal(result?.report?.findings[0]?.text, 'Use read only.')
  assert.equal(result?.report?.limitations[0], 'Manual review.')
  assert.match(result?.report?.limitations[1] ?? '', /凭据/)
  assert.doesNotMatch(JSON.stringify(result), /actorCredential|sk-fakevalue/)
})

test('released activities preserve the conclusion and hide private operation details', () => {
  const run = trial('Original recommendation')
  run.conclusion = 'Original recommendation'
  run.activities = [
    { at: 1, role: 'candidate', text: '执行任务环境操作 private.invoke',
      trace: { work: 'answer', tool: 'private.invoke', parentId: 'hidden' } },
    { at: 2, role: 'service', text: run.conclusion },
  ]
  const visible = consoleSnapshot(run, runtime)
  assert.equal(visible.activities[1]?.text, 'Original recommendation')
  assert.doesNotMatch(JSON.stringify(visible.activities), /private.invoke/)
  assert.equal(run.activities[0]?.trace?.tool, 'private.invoke')
})
