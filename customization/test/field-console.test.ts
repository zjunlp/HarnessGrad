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
          version: 2, revision: 'version', selection: 'adopt', recommendation, findings: [], limitations: [],
          coverage: { cases: 1, inputs: 1, reserved: 0, reservedTotal: 0, unseen: 0, repeats: 0, pairs: 0,
            missing: [], exceptions: [] },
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
  assert.equal(result?.report?.recommendation, '仅在只读时采用。核对“本批数据”和 batch.csv。库存缺失时停止。保留复核。')
  assert.deepEqual(run, before)
  run.stage = 'validating'
  assert.equal(project(run), undefined)
})

test('credentials and secret tokens are withheld from released field advice while preserving clean findings', () => {
  for (const risk of ['actorCredential', 'Bearer sk-fakevalue']) {
    const result = project(trial('只读。查看 batch.csv 和 ' + risk + '。停止。'))
    assert.equal(result?.withheld, true, risk)
    assert.equal(result?.report?.recommendation, '', risk)
  }
  const run = trial('Use read only.')
  const report = run.acceptance!.field!.report!
  report.withdrawn = 'Bearer sk-fakevalue'
  report.limitations = ['Manual review.', 'actorCredential']
  report.findings = [{ area: 'reuse', text: 'Bearer sk-fakevalue', links: [] }]
  const result = project(run)
  assert.equal(result?.withheld, true)
  assert.equal(result?.report?.withdrawn, '')
  assert.equal(result?.report?.findings[0]?.text, '')
  assert.deepEqual(result?.report?.limitations, ['Manual review.'])
})
