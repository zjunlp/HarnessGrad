import { nativeFixture, withLocalCodex } from './native-fixture.ts'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { api } from '../src/api.ts'
import { commissionProgress } from '../src/case-obligations.ts'
import { defaultBaseline } from '../src/baseline.ts'
import { componentDigest } from '../src/components.ts'
import { example, type Runtime } from '../src/config.ts'
import { lockedReplay } from '../src/contrast.ts'
import { designTool } from '../src/designer.ts'
import { digest } from '../src/execution.ts'
import { recallProject } from '../src/project-memory.ts'
import { verifyInstall } from '../src/verify-install.ts'
import { Records, terminal } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { Workflow, type Engines } from '../src/workflow.ts'

const runs = '/api/customization/runs'
const input = {
  policy: 'specified' as const, goal: '按当前规则处理工单。', trial: 'public', expected: 'legacy', exact: true,
}

async function fixture(t: TestContext, keepBaseline = false) {
  const records = new Records(':memory:')
  const model = { model: 'fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fixture-key' }
  const runtime: Runtime = {
    actor: model, planner: model, status: {
      mode: 'offline', available: true, actor: model.model, planner: model.model, example,
      harnesses: [{ id: 'codex', versions: ['fixture'] }],
    },
  }
  const checks: string[] = []
  const calls: string[] = []
  let error: unknown
  const unexpected = async (): Promise<never> => assert.fail('unexpected engine call')
  const engines: Engines = {
    designTool, designChecks: unexpected, createTask: unexpected,
    grade: async ({ outputs, check }) => outputs.map(output => ({
      status: output === check.expected ? 'pass' : 'fail', reason: 'fixture exact match',
    })),
    reviewTask: async ({ requirements }) => ({ status: 'accept', reason: 'checked', covers: requirements }),
    actors: { codex: {
      answer: async ({ skills = [], prompt }) => {
        const output = skills.length ? 'legacy' : 'current'
        calls.push(prompt + '/' + output)
        return { output, skillRead: !!skills.length, skillReads: skills.map(skill => skill.name) }
      },
      verify: Object.assign(async (input: Parameters<typeof verifyInstall>[0]) => {
        checks.push(input.name)
        await verifyInstall(input)
      }, { verifyRemoved: verifyInstall.verifyRemoved }),
    } },
    session: async session => {
      const call = async (name: string, args: Record<string, unknown>) => {
        const { output } = await dispatchTool(session, { kind: 'tool', name, args })
        assert.doesNotMatch(output, /private-/)
        return JSON.parse(output)
      }
      try {
        const { baselineId, deliveryReview } = session.context as Run
        assert.doesNotMatch(JSON.stringify(session.context), /private-/)
        const reason = '核实旧规则对分流的影响。'
        if (!baselineId) {
          const draft = await call('propose_candidate', { reason, author: [
            { name: 'router', description: '工单分流', body: '使用旧版业务规则。', summary: '旧规则' },
          ] })
          assert.equal(draft.candidate, 1)
          await call('prepare_trial', { baseline: true })
          await call('check_candidate', { candidate: 1 })
          assert.match((await call('compare_variant', { candidate: 1, bare: true, reason })).error, /起始版/)
        } else {
          const first = await call('prepare_trial', { baseline: true })
          assert.equal(first.original.output, 'legacy')
          const control = { candidate: 0, remove: ['router'], reason }
          assert.match((await call('compare_variant', control)).error, /bare=true/)
          const change = await call('compare_variant', { ...control, bare: true })
          assert.equal(change.versionKind, 'bare')
          assert.equal(change.candidate, 1)
          assert.equal(change.answer.output, 'current')
          assert.equal(change.report.control, 0)
          assert.equal(change.report.checks[0].outcome, 'gain')
          assert.equal((await call('check_candidate', { candidate: 0 })).cases[0].original.output, 'legacy')
          assert.equal((await call('compare_variant', { candidate: 0, bare: true, reason })).candidate, 1)
          const versions = await call('list_candidates', {})
          assert.deepEqual(versions.baseline, ['router'])
          assert.deepEqual(versions.candidates.map((c: { versionKind: string }) => c.versionKind), ['bare'])
        }
        const keep = baselineId && keepBaseline
        await call('finish', { candidate: keep ? 0 : 1, reason,
          ...(!deliveryReview && { recommendation: keep ? 'no_selection' : 'adopt' }) })
        assert.ok(session.isDone())
      } catch (cause) {
        error = cause
        throw cause
      }
    },
  }
  const flow = new Workflow(withLocalCodex(runtime), records, engines)
  const app = api(flow)
  t.after(async () => {
    await flow.close()
    await app.close()
    records.close()
  })
  async function completed({ id }: Run) {
    if (!terminal(records.get(id)!.stage)) await new Promise<void>(resolve => {
      const off = records.watch(id, run => {
        if (!terminal(run.stage)) return
        off()
        resolve()
      })
    })
    if (error) throw error
    return records.get(id)!
  }
  const parent = await completed(flow.start(input))
  assert.equal(parent.stage, 'ready', parent.error)
  assert.equal(records.select({ ...parent, selectionReview: records.selectionReview(parent) })?.id, parent.id)
  checks.length = calls.length = 0
  return { parent, flow, records, app, completed, calls, checks, engines }
}

test('bare is a numbered, measured and assessed candidate with a separate explicit project selection', nativeFixture('codex'), async t => {
  const { flow, parent, records, app, completed, calls, checks } = await fixture(t)
  const originalZip = records.archive(parent.id)
  const run = await completed(flow.start({
    ...input, parentId: parent.id, baselineId: parent.id, expected: 'current',
  }))
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(run.versionKind, 'bare')
  assert.equal(run.selectedAttempt, 1)
  assert.deepEqual(run.skills, [])
  assert.deepEqual(run.attempts![0].lineage, { base: 0, components: [], removed: ['router'] })
  assert.equal(run.contrasts![0].report.changes[0].action, 'remove')
  assert.equal(run.assessment?.fulfillment, 'met')
  assert.equal(run.assessment?.baseline, 'unmet')
  assert.equal(run.nextAction?.action, 'finish')
  assert.equal(run.selectionRationale?.decision, 'adopt')
  assert.deepEqual(calls.sort(), ['public/current', 'public/legacy'])
  assert.deepEqual(checks, [])
  for (const ticket of run.executionHistory!) {
    assert.equal(ticket.components, digest(ticket.side === 'original' ? parent.skills!.map(componentDigest) : []))
    assert.equal(ticket.status, 'completed')
  }
  assert.equal(run.delivery ?? run.restored ?? run.downloadUrl ?? records.archive(run.id), undefined)
  const activate = (id: string, payload = {}) => app.inject({ method: 'POST', url: runs + '/' + id + '/activate', payload })
  assert.equal((await activate(run.id)).statusCode, 409)
  assert.equal((await activate(parent.id, { bare: true })).statusCode, 409)
  assert.equal(records.projectSelection(parent.id)?.id, parent.id)
  assert.deepEqual(records.selectionReceipts(run.id), [])
  assert.equal((await activate(run.id, { bare: true })).statusCode, 409)
  const response = await activate(run.id, { bare: true, expectedSelection: parent.id,
    expectedReview: (await app.inject(runs + '/' + run.id)).json().selectionReview.fingerprint })
  assert.equal(response.statusCode, 200, response.body)
  const selected: Run = response.json()
  assert.equal(selected.projectSelection?.id, run.id)
  assert.ok(selected.projectSelection?.bare && selected.active)
  assert.equal(selected.baselineId, parent.id)
  assert.equal(defaultBaseline(selected), undefined)
  const [receipt] = selected.selectionReceipts!
  assert.equal(receipt.requested, run.id)
  assert.equal(receipt.previous, parent.id)
  assert.equal(receipt.selected, run.id)
  assert.ok(receipt.bare)
  assert.equal((await activate(parent.id, { expectedSelection: run.id, expectedReview: records.selectionReview(parent)?.fingerprint })).json().id, parent.id)
  assert.deepEqual(records.selectionReceipts(run.id), [receipt])
  assert.deepEqual(records.archive(parent.id), originalZip)
})

test('finishing with zero after a bare trial still retains the original verified package', nativeFixture('codex'), async t => {
  const { flow, parent, records, completed, app } = await fixture(t, true)
  const run = await completed(flow.start({
    ...input, parentId: parent.id, baselineId: parent.id, expected: 'current',
  }))
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(run.versionKind, 'baseline')
  assert.equal(run.attempts?.[0].versionKind, 'bare')
  assert.equal(run.selectedAttempt, undefined)
  assert.equal(run.skills, undefined)
  assert.equal(run.comparisons![0].candidate, undefined)
  const review = (await app.inject(runs + '/' + run.id)).json().selectionReview
  const result = await app.inject({ method: 'POST', url: runs + '/' + run.id + '/activate',
    payload: { expectedReview: review.fingerprint, expectedSelection: parent.id } })
  assert.equal(result.statusCode, 200, result.body)
  assert.equal(result.json().id, parent.id)
  assert.deepEqual(records.selectionReceipts(run.id), [])
  assert.equal(records.selectionReceipts(parent.id).length, 1)
  assert.equal(records.projectSelection(parent.id)?.bare, false)
})

test('independent review keeps the bare subject and its paired answers through a paused handoff', nativeFixture('codex'), async t => {
  const { flow, parent, records, completed, calls, checks, engines } = await fixture(t)
  let reviewed = 0
  let pausedOnce = false
  let failure: unknown
  engines.acceptanceSession = async session => {
    const call = async (name: string, args: Record<string, unknown>) => {
      session.onModelActivity?.('started')
      session.onModelActivity?.('completed')
      const { output } = await dispatchTool(session, { kind: 'tool', name, args })
      return JSON.parse(output)
    }
    try {
      if (session.tools.some(tool => tool.name === 'review_scope')) {
        await call('submit_assessment', { focus: 'private-focus', disconfirm: 'private-risk', paired: true, rationale: 'compare' })
        return
      }
      if (!pausedOnce) {
        pausedOnce = true
        void flow.pause(records.list()[0].id)
        session.signal.throwIfAborted()
      }
      reviewed++
      const { evidence, candidate } = await call('acceptance_state', {})
      assert.equal(candidate, 1)
      assert.deepEqual(evidence.list.map((item: { cite: string }) => item.cite), ['E1C', 'E1O'])
      const { records: inspected } = await call('inspect_records', { cites: ['E1C', 'E1O'], sections: ['answer'] })
      assert.match(JSON.stringify(inspected[0]), /current/)
      assert.match(JSON.stringify(inspected[1]), /legacy/)
      await call('submit_assessment', { findings: [], limitations: ['private-limit'], disputes: [] })
      assert.ok(session.isDone())
    } catch (cause) {
      if (cause instanceof Error && cause.name === 'PauseError') throw cause
      failure = cause
      throw cause
    }
  }
  const paused = await completed(flow.start({
    ...input, policy: 'independent', deliveryReview: true, expected: 'current', parentId: parent.id, baselineId: parent.id,
  }))
  if (failure) throw failure
  assert.equal(paused.stage, 'paused', paused.error)
  assert.equal(records.select(paused), undefined)
  await new Promise(resolve => setImmediate(resolve))
  const resumed = await completed(flow.resume(paused.id))
  if (failure) throw failure
  assert.equal(resumed.stage, 'unchanged', resumed.error)
  assert.equal(resumed.versionKind, 'bare')
  assert.equal(resumed.acceptance?.candidate, 1)
  assert.equal(resumed.acceptance?.status, 'completed')
  assert.equal(resumed.assessment?.scope, 'single')
  assert.equal(resumed.assessment?.paired, 1)
  assert.equal(reviewed, 1)
  assert.deepEqual(calls.sort(), ['public/current', 'public/legacy'])
  assert.deepEqual(checks, [])
})

test('standalone bare replays keep the parent installed on the control side and count repeated pairs', nativeFixture('codex'), async t => {
  const { flow, parent, records, app, completed, calls, checks } = await fixture(t)
  const variant = { bare: true }
  const plan = await app.inject({ method: 'POST', url: runs + '/' + parent.id + '/preview-variant', payload: { variant } })
  assert.equal(plan.statusCode, 200, plan.body)
  assert.deepEqual(plan.json(), { versionKind: 'bare', components: [], removed: ['router'] })
  assert.deepEqual(calls, [])
  for (let iteration = 1; iteration <= 2; iteration++) {
    const queued = flow.start({ goal: input.goal, trial: input.trial, parentId: parent.id, reuseSkill: true, variant })
    assert.ok(lockedReplay(queued))
    assert.ok(!lockedReplay({ ...queued, skills: undefined }))
    assert.ok(!lockedReplay({ ...queued, versionKind: undefined }))
    const replay = await completed(queued)
    assert.equal(replay.stage, 'unchanged', replay.error)
    assert.equal(replay.versionKind, 'bare')
    assert.equal(replay.selectedAttempt, 1)
    const progress = commissionProgress(replay)
    assert.partialDeepStrictEqual(progress.requirements[0], { answered: 2, missing: 0, passed: 1, failed: 1 })
    assert.equal(replay.assessment?.fulfillment, 'unmet')
    const [memory] = recallProject(parent, records, { runId: replay.id }).records
    assert.equal(memory.versionKind, 'bare')
    assert.equal(memory.replay, undefined)
    assert.ok('originalStatus' in memory && memory.originalStatus === 'pass')
    assert.ok('candidateStatus' in memory && memory.candidateStatus === 'fail')
    assert.deepEqual(replay.comparisons?.map(row => row.kind), ['ablation'])
    for (const check of replay.contrasts![0].report.checks) {
      assert.equal(check.outcome, 'loss')
      assert.ok(!('repeats' in check))
    }
    assert.deepEqual(calls.splice(0).sort(), ['public/current', 'public/legacy'])
    assert.deepEqual(replay.executionHistory?.map(t => t.scope + '/' + t.side).sort(),
      ['ablation/candidate', 'ablation/original'])
    assert.deepEqual(checks, [])
    assert.equal(records.archive(replay.id), undefined)
    assert.equal(records.projectSelection(parent.id)?.id, parent.id)
  }
})
