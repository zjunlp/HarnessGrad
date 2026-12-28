import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Records, terminal } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { Workflow } from '../src/workflow.ts'
import { makeEngines, makeRuntime, tempDir } from './workflow-fixture.ts'

const deny = { remoteModel: false }
const allow = { remoteModel: true, allowWiden: true }
const stop = { stop: true, reason: '还缺少发票规则，先停止。' }
const goal = '核对发票。'

function fixture(t: TestContext, remote: 'planner' | 'actor') {
  const records = new Records(join(tempDir(t), 'runs.sqlite'))
  const runtime = makeRuntime()
  runtime[remote] = { ...runtime[remote], baseUrl: 'https://model.example.invalid/v1' }
  const calls: string[] = []
  const engines = makeEngines()
  const actor = engines.actors.codex!
  const answer = actor.answer
  actor.answer = async input => {
    calls.push('actor/' + input.prompt)
    return answer(input)
  }
  const grade = engines.grade
  engines.grade = async input => {
    if (input.check.match !== 'exact') calls.push('grader')
    return grade(input)
  }
  engines.session = async session => {
    calls.push('author')
    await dispatchTool(session, { kind: 'tool', name: 'finish', args: stop })
  }
  const flow = new Workflow(runtime, records, engines)
  t.after(async () => {
    await flow.close()
    records.close()
  })
  async function completed({ id }: { id: string }) {
    if (!terminal(records.get(id)!.stage)) await new Promise<void>(resolve => {
      const off = records.watch(id, run => {
        if (!terminal(run.stage)) return
        off()
        resolve()
      })
    })
    await setImmediate() // Release the worker before trying to resume.
    return records.get(id)!
  }
  async function fixedVersion() {
    engines.session = async session => {
      calls.push('author')
      const call = async (name: string, args = {}) => {
        const response = await dispatchTool(session, { kind: 'tool', name, args })
        assert.ok(!response.isError, response.output)
      }
      await call('prepare_trial')
      await call('propose_candidate', {
        reason: '核实票据。',
        author: [{ name: 'invoices', description: '处理发票', summary: '发票规则', body: '逐项核对票据。' }],
      })
      await call('finish', { candidate: 1, reason: '保留实测版本。' })
    }
    const first = await completed(flow.start({ goal, trial: '甲', expected: '甲 OK', exact: true }))
    assert.equal(first.stage, 'ready', first.error)
    calls.length = 0
    return { parentId: first.id, reuseSkill: true, goal: '核对另一份发票。', trial: '乙', policy: 'trial' as const }
  }
  return { calls, actor, engines, flow, completed, fixedVersion }
}

test('a goal alone can reach a local author even if the unused remote actor is forbidden', async t => {
  const { calls, flow, completed } = fixture(t, 'actor')
  const run = await completed(flow.start({ goal, outboundPolicy: deny }))
  assert.equal(run.stage, 'unchanged', run.error)
  assert.deepEqual(calls, ['author'])
})

test('revocation before dispatch and on resume blocks the remote author until explicitly allowed', async t => {
  const { calls, flow, completed } = fixture(t, 'planner')
  const run = flow.start({ goal })
  flow.updateRunControls(run.id, { action: 'restrict_outbound', outboundPolicy: deny })
  const paused = await completed(run)
  assert.equal(paused.stage, 'paused', paused.error)
  assert.match(paused.error!, /远端模型/)
  assert.equal((await completed(flow.resume(run.id))).stage, 'paused')
  assert.deepEqual(calls, [])
  flow.updateRunControls(run.id, { action: 'restrict_outbound', outboundPolicy: { remoteModel: true }, allowWiden: true })
  assert.equal((await completed(flow.resume(run.id))).stage, 'unchanged')
  assert.deepEqual(calls, ['author'])
})

test('an active remote author is interrupted and cannot retry after revocation', async t => {
  const { flow, engines, completed } = fixture(t, 'planner')
  let interrupted = false
  let retried = false
  engines.session = async session => {
    flow.restrictServiceOutbound(deny)
    interrupted = session.signal.aborted
    session.beforeSend!()
    retried = true
  }
  const run = await completed(flow.start({ goal }))
  assert.equal(interrupted, true)
  assert.equal(retried, false)
  assert.equal(run.stage, 'paused', run.error)
  assert.match(run.error!, /远端模型/)
})

test('a fixed trial and local exact check need no remote planner, including after live revocation', async t => {
  const { calls, flow, actor, completed, fixedVersion } = fixture(t, 'planner')
  const fixed = await fixedVersion()
  const answer = actor.answer
  actor.answer = async input => {
    flow.restrictServiceOutbound(deny)
    input.signal.throwIfAborted()
    return answer(input)
  }
  const local = await completed(flow.start(fixed))
  assert.equal(local.stage, 'ready', local.error)
  assert.equal(local.comparisons?.[0].candidate?.output, '乙 OK')
  const exact = await completed(flow.start({ ...fixed, policy: 'specified', expected: '乙 OK', exact: true }))
  assert.equal(exact.stage, 'ready', exact.error)
  assert.equal(exact.comparisons?.[0].candidateVerdict?.status, 'pass')
  assert.ok(calls.every(call => call === 'actor/乙'))
})

test('remote grading pauses at the grade and reuses sealed local answers after access returns', async t => {
  const { calls, flow, completed, fixedVersion } = fixture(t, 'planner')
  const fixed = await fixedVersion()
  flow.restrictServiceOutbound(deny)
  const run = await completed(flow.start({ ...fixed, policy: 'specified', expected: '乙 OK' }))
  assert.equal(run.stage, 'paused', run.error)
  assert.match(run.error!, /远端模型/)
  assert.ok(calls.includes('actor/乙'))
  assert.ok(!calls.includes('grader'))
  calls.length = 0
  flow.restrictServiceOutbound(allow)
  const resumed = await completed(flow.resume(run.id))
  assert.equal(resumed.stage, 'ready', resumed.error)
  assert.ok(calls.includes('grader'))
  assert.ok(!calls.some(call => call.startsWith('actor/')))
})

test('resuming a local package retry does not reopen the remote actor', async t => {
  const { calls, flow, completed, fixedVersion, actor } = fixture(t, 'actor')
  const fixed = await fixedVersion()
  const verify = actor.verify
  actor.verify = Object.assign(async () => { throw new Error('重装失败') }, { verifyRemoved: verify.verifyRemoved })
  const run = await completed(flow.start(fixed))
  assert.equal(run.phase, 'packaging', run.error)
  assert.equal(run.stage, 'failed')
  actor.verify = verify
  calls.length = 0
  flow.restrictServiceOutbound(deny)
  const resumed = await completed(flow.resume(run.id))
  assert.equal(resumed.stage, 'ready', resumed.error)
  assert.deepEqual(calls, [])
})

test('revoking an active remote actor interrupts the request and prevents redispatch on resume', async t => {
  const { calls, flow, completed, fixedVersion, actor } = fixture(t, 'actor')
  const fixed = await fixedVersion()
  const answer = actor.answer
  let interrupted = false
  actor.answer = async input => {
    flow.restrictServiceOutbound(deny)
    interrupted = input.signal.aborted
    return answer(input) // Simulate a late answer despite the abort.
  }
  const run = await completed(flow.start(fixed))
  assert.equal(interrupted, true)
  assert.equal(run.stage, 'paused', run.error)
  assert.equal(run.comparisons?.[0].candidate, undefined)
  assert.equal(run.executionHistory?.[0].status, 'interrupted')
  assert.deepEqual(calls, ['actor/乙'])
  actor.answer = answer
  assert.equal((await completed(flow.resume(run.id))).stage, 'paused')
  assert.deepEqual(calls, ['actor/乙'])
  flow.restrictServiceOutbound(allow)
  const resumed = await completed(flow.resume(run.id))
  assert.equal(resumed.stage, 'ready', resumed.error)
  assert.equal(resumed.comparisons?.[0].candidate?.output, '乙 OK')
})
