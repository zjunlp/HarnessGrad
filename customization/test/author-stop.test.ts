import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { experimentSummary } from '../src/experiment-summary.ts'
import { Records, terminal } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { trialOutcomes } from '../src/trial-outcomes.ts'
import { Workflow } from '../src/workflow.ts'
import { makeEngines, makeRuntime, tempDir } from './workflow-fixture.ts'

const input = {
  policy: 'specified' as const, goal: '核对发票。', trial: '公开票据', expected: 'A', exact: true,
}
const stop = { stop: true, reason: '缺少适用规则，剩余情形尚未核实。' }
const draft = {
  reason: '核实票据的处理方法。',
  author: [{ name: 'invoices', description: '处理发票', summary: '发票规则', body: '逐项核对票据。' }],
}

type Call = (name: string, args?: Record<string, unknown>) => Promise<{ locked?: boolean; dispatched?: boolean }>

function fixture(t: TestContext, act: (call: Call) => Promise<void>) {
  const records = new Records(join(tempDir(t), 'runs.sqlite'))
  const runtime = makeRuntime()
  const calls: string[] = []
  let error: unknown
  const engines = makeEngines({
    actors: { codex: {
      async answer({ prompt, skills }) {
        calls.push((skills?.length ? 'candidate/' : 'original/') + prompt)
        return { output: 'A', skillRead: Boolean(skills?.length) }
      },
      verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
    } },
    async acceptanceSession() { calls.push('review') },
    async session(session) {
      calls.push('author')
      session.subscribeNotices?.(notice => session.onNoticeDelivered?.(notice.id))
      try {
        await act(async (name, args = {}) => {
          const response = await dispatchTool(session, { kind: 'tool', name, args })
          const result = JSON.parse(response.output)
          assert.equal(response.isError, result?.locked === false && result.dispatched === false, response.output)
          return result
        })
        assert.ok(session.isDone())
      } catch (e) {
        error = e
        throw e
      }
    },
  })
  const flow = new Workflow(runtime, records, engines)
  t.after(async () => {
    await flow.close()
    records.close()
  })
  const completed = async ({ id }: Pick<Run, 'id'>) => {
    if (!terminal(records.get(id)!.stage)) await new Promise<void>(resolve => {
      const off = records.watch(id, row => {
        if (!terminal(row.stage)) return
        off()
        resolve()
      })
    })
    if (error) throw error
    return records.get(id)!
  }
  return { flow, completed, calls, records, runtime }
}

for (const prepare of [undefined, false, true]) {
  test('explicit stop leaves the target unset with baseline preparation ' + prepare, async t => {
    const { flow, completed, calls, records } = fixture(t, async call => {
      if (prepare !== undefined) await call('prepare_trial', { baseline: prepare })
      await call('finish', stop)
    })
    const run = await completed(flow.start({ ...input, deliveryReview: true }))
    assert.equal(run.stage, 'unchanged', run.error)
    assert.equal(run.stoppedWithoutTarget, true)
    assert.equal(records.list().find(item => item.id === run.id)?.stoppedWithoutTarget, true)
    assert.equal(run.selectionRationale, undefined)
    assert.equal(run.conclusion, stop.reason)
    assert.equal(run.assessment?.fulfillment, 'notAssessed')
    assert.equal(run.comparisons?.length, prepare === undefined ? 0 : 1)
    assert.equal(run.comparisons?.[0]?.originalVerdict?.status, prepare ? 'pass' : undefined)
    assert.deepEqual(calls, prepare ? ['author', 'original/' + input.trial] : ['author'])
  })
}

test('stop counts each tested candidate and counts the shared baseline once', async t => {
  const { flow, completed, calls } = fixture(t, async call => {
    await call('prepare_trial', { baseline: true })
    await call('propose_candidate', draft)
    await call('propose_candidate', {
      reason: '核实另一套发票处理方法。',
      author: [{ ...draft.author[0], body: '核对票据并复查票号。' }],
    })
    await call('finish', stop)
  })
  const run = await completed(flow.start(input))
  assert.equal(run.stage, 'unchanged', run.error)
  const totals = experimentSummary(run)
  assert.equal(totals.candidate.completed, 2)
  assert.equal(totals.candidate.reused, 0)
  assert.equal(totals.original.completed, 1)
  assert.equal(totals.comparablePairs.total, 0)
  assert.deepEqual(calls, ['author', 'original/' + input.trial, 'candidate/' + input.trial, 'candidate/' + input.trial])
})

test('stop waits for messages and survives a pause after the tool committed', async t => {
  const messageId = randomUUID()
  let paused!: Promise<Run>
  let id: string
  const { flow, completed, calls, records, runtime } = fixture(t, async call => {
    await call('prepare_trial', { baseline: false })
    await call('propose_candidate', draft)
    flow.message(id, { operationId: messageId, text: '尚未核对的请注明。' })
    const pending = await call('finish', stop)
    assert.equal(pending.locked, false)
    assert.equal(pending.dispatched, false)
    assert.equal(records.get(id)?.stoppedWithoutTarget, undefined)
    await call('reply_to_user', { messageId, reply: '将列出未核实范围。' })
    await call('finish', stop)
    paused = flow.pause(id)
  })
  id = flow.start({ ...input, deliveryReview: true }).id
  assert.equal((await completed({ id })).stage, 'paused')
  assert.equal((await paused).stoppedWithoutTarget, true)
  runtime.status.available = false
  const run = await completed(flow.resume(id))
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(run.selectedAttempt, undefined)
  assert.equal(run.skills, undefined)
  assert.equal(run.conversation?.closingCutoffSequence, 1)
  assert.equal(run.conclusion, stop.reason)
  assert.equal(run.attempts?.[0].comparisons?.[0].candidateVerdict?.status, 'pass')
  assert.deepEqual(trialOutcomes(run).map(item => item.candidate), [1])
  const totals = experimentSummary(run)
  assert.equal(totals.candidate.completed, 1)
  assert.equal(totals.original.planned, 0)
  assert.deepEqual(calls, ['author', 'candidate/' + input.trial])
})

for (const recommendation of ['keep', 'no_selection']) {
  test('baseline selection keeps its explicit recommendation of ' + recommendation, async t => {
    const { flow, completed, calls, records } = fixture(t, async call => {
      await call('prepare_trial')
      await call('finish', { candidate: 0, recommendation, reason: '核实起始版。' })
    })
    const run = await completed(flow.start(input))
    assert.equal(run.stage, 'unchanged', run.error)
    assert.equal(run.stoppedWithoutTarget, undefined)
    assert.equal(records.list().find(item => item.id === run.id)?.stoppedWithoutTarget, undefined)
    assert.equal(run.selectionRationale?.candidate, 0)
    assert.equal(run.selectionRationale?.decision, recommendation)
    assert.deepEqual(calls, ['author', 'original/' + input.trial])
  })
}

test('a direct single-side probe does not dispatch another case or change sides on selection', async t => {
  const { flow, completed, calls } = fixture(t, async call => {
    await call('prepare_trial', { baseline: false })
    await call('propose_candidate', { ...draft, test: false })
    await call('add_probe', { prompt: '甲', expected: 'A', exact: true, side: 'original' })
    await call('add_probe', { prompt: '乙', expected: 'A', exact: true, side: 'candidate', candidate: 1 })
    assert.deepEqual(calls, ['author', 'original/甲', 'candidate/乙'])
    await call('check_candidate', { candidate: 1 })
    await call('finish', { candidate: 1, recommendation: 'no_selection', reason: '核实候选。' })
  })
  const run = await completed(flow.start(input))
  assert.equal(run.stage, 'ready', run.error)
  const probes = run.steps?.filter(step => step.tool === 'add_probe')
  assert.doesNotMatch(probes?.[0].result ?? '', /候选/)
  assert.doesNotMatch(probes?.[1].result ?? '', /起始/)
  assert.equal(run.comparisons?.[1].originalVerdict?.status, 'pass')
  assert.equal(run.comparisons?.[1].candidate, undefined)
  assert.equal(run.comparisons?.[2].original, undefined)
  assert.equal(run.comparisons?.[2].candidateVerdict?.status, 'pass')
  assert.ok(!calls.includes('candidate/甲') && !calls.includes('original/乙'))
  const totals = experimentSummary(run)
  assert.equal(totals.original.planned, 1)
  assert.equal(totals.candidate.planned, 2)
  assert.equal(totals.comparablePairs.total, 0)
})
