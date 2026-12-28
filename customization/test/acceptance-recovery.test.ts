import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { verifyAcceptance, type Context } from '../src/acceptance.ts'
import { dispatchTool } from '../src/session-tools.ts'

test('an interrupted review resumes with saved proofs and can submit a limitation without another trial', async () => {
  const run: Run = {
    id: 'run', title: 'synthetic', createdAt: 1, updatedAt: 1, mode: 'offline',
    stage: 'validating', planner: 'fixture', actor: 'fixture', harnessVersion: '1', activities: [],
    selectedAttempt: 1, goal: '保留编号，遵循顺序。', comparisons: [], deliveryReview: true,
    skills: [{ name: 'fixture', summary: 'fixture', markdown: 'fixture' }],
  }
  const log: string[] = []
  const review = (run: Run, session: Context['session']) => verifyAcceptance({
    run, session,
    request: { signal: new AbortController().signal, model: { model: 'fixture', baseUrl: '', apiKey: 'offline-key' } },
    log: message => log.push(message),
  }, {
    async execute() { assert.fail('unexpected new answer') },
    async checkIndependent() { assert.fail('unexpected new review') },
  })
  async function call(session: Parameters<Context['session']>[0], name: string, args: Record<string, unknown>) {
    session.onModelActivity?.('started')
    session.onModelActivity?.('completed')
    const response = await dispatchTool(session, { kind: 'tool', name, args })
    assert.equal(response.isError, false, response.output)
    return JSON.parse(response.output)
  }
  await assert.rejects(review(run, async session => {
    await call(session, 'record_assessment', {
      conditions: ['保留编号', '遵循顺序'].map(requirement => ({
        scope: 'required', kind: 'artifact', artifactScope: 'implementation', requirement,
        description: 'private-description', method: 'private-method',
      })),
    })
    const { proof } = await call(session, 'inspect_component', { component: 'fixture', conditionIds: ['C2'] })
    await call(session, 'record_assessment', {
      results: [{ id: 'C2', status: 'passed', reason: '已查阅', proofIds: [proof.id] }],
    })
    throw new Error('session interrupted')
  }), /session interrupted/)
  assert.equal(run.acceptance?.status, 'running')
  const resumed: Run = JSON.parse(JSON.stringify(run))
  const reason = '保留的文件不包含底座执行时的编号处理。'
  await review(resumed, async session => {
    const { proofs, conditions } = await call(session, 'acceptance_state', {})
    assert.equal(conditions[0].reason, undefined)
    assert.equal(proofs.length, 1)
    assert.partialDeepStrictEqual(conditions[1], { id: 'C2', status: 'passed', proofIds: [proofs[0].id] })
    await call(session, 'submit_assessment', {
      limitations: [reason], results: [{ id: 'C1', status: 'unverified', reason, stopReason: reason }],
    })
    assert.equal(session.isDone(), true)
  })
  const space = resumed.acceptance!
  assert.equal(space.status, 'completed')
  assert.deepEqual(space.conditions.map(c => c.status), ['unverified', 'passed'])
  assert.equal(space.conditions[0].stopReason, reason)
  assert.deepEqual(space.proofs, run.acceptance?.proofs)
  assert.deepEqual(space.field?.report?.limitations, [reason])
  assert.doesNotMatch(log.join(' '), /private/)
})
