import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { NeedsClarification } from '../src/checks.ts'
import { coordinate } from '../src/coordinator.ts'
import { currentKnowledgeGrants } from '../src/knowledge.ts'
import { plannerAccess } from '../src/planner-tools.ts'
import { isolatedKnowledge } from './knowledge-rules-fixture.ts'
import { designTool } from '../src/designer.ts'
import { Records } from '../src/records.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { TrialFailure } from '../src/trial-failure.ts'
import { CheckIssue } from '../src/trials.ts'

const routine = {
  capability: '保留工单编号',
  purpose: '普通单行工单',
  evidence: '编号是否完整保留',
  category: 'routine',
  method: 'paired',
  count: 1,
}
const exception = {
  capability: '优先级',
  purpose: '同时触发复核和退货',
  evidence: '区分先到先处理和复核优先',
  category: 'targeted',
  method: 'selected',
  count: 2,
}
const plan = { rationale: '一次普通对照，两种冲突次序只核对所选版本。', items: [routine, exception] }
const choice = { candidate: 1, reason: '保留已核对的改动' }
const unexpected = async (): Promise<never> => assert.fail('unexpected call')

function fixture(t: TestContext) {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const calls: string[] = []
  const purposes: (string | undefined)[] = []
  function row(prompt: string): Comparison {
    return {
      kind: 'development',
      source: 'agent',
      check: { label: '工单', purpose: '核对', prompt, expected: 'A', match: 'exact' },
    }
  }
  const run: Run = {
    id: 'planned-run',
    title: '分流',
    policy: 'independent',
    goal: '处理工单并保留编号。', goalAllowOutboundSearch: true,
    stage: 'planning',
    mode: 'offline',
    harness: 'codex',
    harnessVersion: 'fixture',
    createdAt: 1,
    updatedAt: 1,
    activities: [],
    planner: 'fixture',
    actor: 'fixture',
    validation: { prompt: 'PRIVATE-holdout', expected: 'PRIVATE-result' },
    attempts: ['route', 'audit'].map((name) => ({
      reason: '已有草稿',
      changes: [name],
      skills: [
        {
          name,
          summary: name,
          markdown: '---\nname: ' + name + '\ndescription: 处理工单\n---\n保留编号。\n',
        },
      ],
    })),
  }
  const ctx: Parameters<typeof coordinate>[0] = {
    run,
    records,
    log() {},
    request: {
      signal: t.signal,
      model: { apiKey: 'test-fixture-key', model: 'fixture', baseUrl: 'https://fixture.invalid' },
    },
    engines: {
      session: unexpected,
      designTool,
      designChecks: unexpected,
      grade: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      actors: {},
      acceptanceSession: unexpected,
    },
    tasks: {
      history: [],
      async trial(_ids, purpose) {
        purposes.push(purpose)
        return row('example-1')
      },
      async probe(purpose, prior) {
        purposes.push(purpose)
        return row('example-' + (prior.length + 1))
      },
    },
    async original(c) {
      calls.push('baseline-' + c.check.prompt)
      c.original = { output: 'B', skillRead: null, durationMs: 1 }
      c.originalVerdict = { status: 'fail', reason: '核对失败' }
    },
    async candidate(c, skills) {
      calls.push(skills[0].name + '-' + c.check.prompt)
      c.candidate = { output: 'A', skillRead: true, durationMs: 1 }
      c.candidateVerdict = { status: 'pass', reason: '符合预期' }
    },
  }
  return { ctx, calls, purposes }
}

function tools(session: SessionInput) {
  assert.doesNotMatch(JSON.stringify(session.context), /PRIVATE-/)
  return async (name: string, args: Record<string, unknown> = {}) => {
    const { output } = await dispatchTool(session, { kind: 'tool', name, args })
    assert.doesNotMatch(output, /PRIVATE-/)
    return JSON.parse(output)
  }
}

test('online and offline author sessions expose only the configured research tools', async (t) => {
  const fields = ['HG_CUSTOMIZATION_SEARCH_PROVIDER', 'HG_CUSTOMIZATION_RESEARCH']
  const before = new Map(fields.map(name => [name, process.env[name]]))
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = 'native'
  for (const mode of ['durable', 'offline', 'in-memory']) {
    const { ctx } = fixture(t)
    if (mode === 'offline') process.env.HG_CUSTOMIZATION_RESEARCH = 'off'
    else delete process.env.HG_CUSTOMIZATION_RESEARCH
    if (mode !== 'in-memory') ctx.run.collaboration = { exchanges: [] }
    const stop = new Error('checked capabilities')
    ctx.engines.session = async session => {
      assert.equal(session.hostedSearch, mode !== 'offline')
      const { search } = session.context as { search: { provider: string } }
      assert.equal(search.provider, mode === 'offline' ? 'disabled' : 'native')
      for (const name of ['download_source', 'read_source', 'list_sources']) {
        assert.equal(session.tools.some(tool => tool.name === name), mode !== 'offline')
      }
      throw stop
    }
    await assert.rejects(coordinate(ctx), error => error === stop)
  }
})

test('knowledge used at selection stays bound to the reason', async t => {
  const { ctx } = fixture(t)
  const { run, records } = ctx
  const store = isolatedKnowledge(t, records)
  const source = { ...run, id: 'source' }
  records.put(source)
  records.put(run)
  const marker = 'format-method-1739'
  const { id } = store.change(source, { kind: 'experience',
    text: { title: 'Format', body: marker, basis: 'Counting tokens' } }, 'user')
  store.share(id, 1, true, run.id)
  const grants = currentKnowledgeGrants(run, records)
  assert.ok(grants.size)
  ctx.engines.session = async session => {
    const call = tools(plannerAccess(session, session.reviewGrants!, () => true))
    await call('prepare_trial', { plan: { ...plan, items: [routine] } })
    const item = await call('read_knowledge', { id })
    assert.ok(JSON.stringify(item).includes(marker))
    await call('finish', { candidate: 0, reason: 'Based on ' + marker })
  }
  run.comparisons = await coordinate(ctx)
  assert.deepEqual(run.selectionRationale?.reasonGrants, [...grants])
})

test('overlap with private labels cannot veto a plan, a stop reason or a selection', async t => {
  const { ctx } = fixture(t)
  const name = '普通单行工单'
  ctx.run.goal += name
  ctx.run.validation!.fileTask = { inputs: {}, outputs: {}, service: {
    browser: { title: 'private-page' }, routes: [{ method: 'GET', path: '/case', label: name, response: 'private-body' }],
  } }
  const reason = '目前只核对了' + name
  ctx.engines.session = async session => {
    const call = tools(session)
    const first = await call('prepare_trial', { plan: { ...plan, rationale: reason } })
    assert.equal(first.planId, 'P1', first.error)
    await call('finish', { candidate: 0, reason, stopReason: reason })
  }
  await coordinate(ctx)
  assert.equal(ctx.run.trialPlan?.stopReason, reason)
  assert.equal(ctx.run.selectionRationale?.reason, reason)
})

test('public plan is fixed before the first answer, with separate paired and selected samples', async (t) => {
  const { ctx, calls, purposes } = fixture(t)
  ctx.engines.session = async (session) => {
    const call = tools(session)
    assert.match((await call('prepare_trial', { baseline: true, plan: { ...plan, items: [exception] } })).error, /paired/)
    await assert.rejects(call('prepare_trial', { plan: { ...plan, rationale: 'Bearer protected-value' } }), /无效的工具请求/)
    assert.deepEqual(calls, [])
    const first = await call('prepare_trial', { plan })
    assert.equal(first.planId, 'P1')
    assert.equal(first.planSample, 1)
    assert.equal(first.trialPlan.progress.remaining, 2)
    assert.deepEqual(calls, ['baseline-example-1'])
    assert.ok((await call('prepare_trial', { plan: { ...plan, items: [routine] } })).error)
    await call('prepare_trial')
    assert.deepEqual(calls, ['baseline-example-1'])
    await call('check_candidate', { candidate: 1 })
    assert.ok((await call('add_probe', { planId: 'P1' })).error)
    assert.ok((await call('add_probe', { planId: 'P9' })).error)
    assert.ok((await call('add_probe', { purpose: '未登记的输入' })).error)
    assert.ok((await call('add_probe', { addition: routine })).error)
    const a = await call('add_probe', { planId: 'P2', purpose: '退货在前' })
    assert.deepEqual([a.planId, a.planSample, a.candidateOnly], ['P2', 1, true])
    assert.equal(a.baselineDiagnosis, undefined)
    const b = await call('add_probe', { planId: 'P2', purpose: '复核在前' })
    assert.equal(b.planSample, 2)
    assert.equal(b.trialPlan.progress.remaining, 0)
    assert.equal(b.trialPlan.progress.plannedCalls, 4)
    assert.ok((await call('add_probe', { planId: 'P2' })).error)
    const addition = { ...routine, purpose: '工单带前导零', reason: '审查发现转换编号可能丢弃前导零' }
    assert.ok((await call('add_probe', { planId: 'P2', addition })).error)
    const extra = await call('add_probe', { addition })
    assert.equal(extra.planId, 'P3')
    assert.equal(extra.trialPlan.items.at(-1).reason, addition.reason)
    assert.equal(extra.trialPlan.progress.measured, 4)
    assert.match((await call('add_probe', { addition })).error, /P3/)
    assert.equal(ctx.run.trialPlan?.items.length, 3)
    await call('finish', choice)
    assert.ok(session.isDone())
  }
  const checks = await coordinate(ctx)
  assert.deepEqual(
    checks.map((c) => [c.planId, c.planSample]),
    [
      ['P1', 1],
      ['P2', 1],
      ['P2', 2],
      ['P3', 1],
    ],
  )
  assert.deepEqual(calls, [
    'baseline-example-1',
    'route-example-1',
    'route-example-2',
    'route-example-3',
    'baseline-example-4',
    'route-example-4',
  ])
  assert.equal(ctx.run.pendingSelection, choice.candidate)
  assert.partialDeepStrictEqual(ctx.run.selectionRationale, { revision: 1, round: 0, ...choice })
  assert.equal(ctx.run.attempts![0].reason, '已有草稿')
  assert.equal(ctx.run.phase, 'evaluation')
  assert.equal(purposes[0], routine.purpose)
  assert.match(purposes[1]!, /退货在前/)
  assert.doesNotMatch(JSON.stringify(purposes), /先到先处理|可能丢弃|PRIVATE-/)
})

test('switches count only the requested version and can explicitly fill missing baseline work', async (t) => {
  const { ctx, calls } = fixture(t)
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', { plan })
    await call('check_candidate', { candidate: 2 })
    await call('check_candidate', { candidate: 1 })
    for (const _ of [1, 2]) await call('add_probe', { planId: 'P2' })
    assert.equal(ctx.run.selectedAttempt, 1)
    const base = await call('check_candidate', { candidate: 0 })
    assert.equal(base.trialPlan.progress.remaining, 0)
    await call('check_candidate', { candidate: 2 })
    await call('finish', choice)
    assert.ok(session.isDone())
  }
  await coordinate(ctx)
  assert.equal(ctx.run.trialPlan?.progress?.remaining, 0)
  assert.equal(ctx.run.selectedAttempt, 1)
  assert.deepEqual(
    calls.filter((x) => x.startsWith('baseline')),
    ['baseline-example-1', 'baseline-example-2', 'baseline-example-3'],
  )
  assert.ok(ctx.run.comparisons?.slice(0, 3).every((row) => row.original && row.candidate))
})

test('a selected-only first group skips baseline and revises unused public work without reusing IDs', async (t) => {
  const { ctx, calls } = fixture(t)
  const first = { purpose: '普通单号', method: 'selected', count: 1 }
  const initial = { items: [first, exception] }
  ctx.engines.session = async session => {
    const call = tools(session)
    const prepared = await call('prepare_trial', { plan: initial })
    assert.equal(prepared.planId, 'P1')
    await call('check_candidate', { candidate: 1 })
    const adjustment = {
      planId: 'P2', reason: '仅有一份可核对的材料', impact: '不推断另一种顺序',
      item: { ...first, purpose: '复核在先' },
    }
    await assert.rejects(call('add_probe', { adjustment: { ...adjustment, impact: 'Bearer protected-value' } }), /无效的工具请求/)
    assert.equal(ctx.run.trialPlan?.version, 1)
    const adjusted = await call('add_probe', { adjustment })
    assert.equal(adjusted.planId, 'P3')
    assert.equal(adjusted.trialPlan.progress.remaining, 0)
    assert.match((await call('add_probe', { adjustment })).error, /P3/)
    await call('finish', choice)
  }
  const rows = await coordinate(ctx)
  assert.deepEqual(rows.map(row => row.planId), ['P1', 'P3'])
  assert.equal(calls.some(name => name.startsWith('baseline-')), false)
  assert.deepEqual(ctx.run.trialPlan?.items.map(item => item.count), [1, 0, 1])
  assert.equal(ctx.run.trialPlan?.revisions?.[0].before.count, 2)
  assert.equal(ctx.run.trialPlan?.revisions?.[0].replacementId, 'P3')
})

test('a missing user quota needs a stop reason even when the planned public slots were all used', async t => {
  const { ctx } = fixture(t)
  ctx.run.goal += '\n公开试用两个不同输入。'
  ctx.engines.session = async session => {
    const call = tools(session)
    await call('prepare_trial', { plan: { items: [routine],
      obligations: [{ lines: { first: 2, last: 2 }, count: 2 }] } })
    await call('check_candidate', { candidate: 1 })
    assert.match((await call('finish', choice)).error, /stopReason/)
    assert.equal(session.isDone(), false)
    await call('finish', { ...choice, stopReason: '只能核实一份原始材料，另一输入缺测' })
  }
  await coordinate(ctx)
  assert.match(ctx.run.trialPlan!.stopReason!, /缺测/)
  assert.equal(ctx.run.trialPlan!.progress!.obligations!.results[0].remaining, 1)
})

test('a scheduled repeat can run after public selection without an early stop', async t => {
  const { ctx } = fixture(t)
  ctx.run.goal += '\n公开试用同一输入复答一次。'
  ctx.engines.session = async session => {
    const call = tools(session)
    await call('prepare_trial', { plan: { items: [{ ...routine, repeats: 1 }],
      obligations: [{ lines: { first: 2, last: 2 }, count: 1, repeats: 1 }] } })
    await call('check_candidate', { candidate: 1 })
    await call('finish', choice)
    assert.equal(session.isDone(), true)
  }
  await coordinate(ctx)
  assert.equal(ctx.run.trialPlan!.stopReason, undefined)
  assert.equal(ctx.run.trialPlan!.progress!.obligations!.results[0].missingRepeats, 1)
})

test('the author can stop with an unstarted optional group and no stop reason', async t => {
  const { ctx } = fixture(t)
  ctx.engines.session = async session => {
    const call = tools(session)
    await call('prepare_trial', { plan })
    await call('check_candidate', { candidate: 1 })
    await call('finish', choice)
    assert.ok(session.isDone())
  }
  await coordinate(ctx)
  assert.equal(ctx.run.trialPlan?.progress?.remaining, 2)
  assert.equal(ctx.run.trialPlan?.stopReason, undefined)
})

test('an interrupted supplemental case resumes in its existing slot and never creates a second input', async (t) => {
  const { ctx, purposes } = fixture(t)
  const measure = ctx.candidate
  let fail = true
  ctx.candidate = async (c, skills) => {
    if (c.planId === 'P2' && fail) {
      fail = false
      throw new TrialFailure('offline interruption', 'fixture-1')
    }
    return measure(c, skills)
  }
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', { plan })
    await call('check_candidate', { candidate: 1 })
    const interrupted = await call('add_probe', { planId: 'P2' })
    assert.equal(interrupted.trialPlan.progress.measured, 1)
    await call('ask_user', { question: '确认继续？' })
  }
  await assert.rejects(coordinate(ctx), NeedsClarification)
  ctx.records.put(ctx.run)
  ctx.run = ctx.records.get(ctx.run.id)!
  ctx.engines.session = async (session) => {
    const call = tools(session)
    assert.match(JSON.stringify(session.context), /"planId":"P2","planSample":1/)
    assert.equal((await call('check_candidate', { candidate: 1 })).trialPlan.progress.measured, 2)
    assert.equal((await call('add_probe', { planId: 'P2' })).planSample, 2)
    await call('finish', choice)
  }
  await coordinate(ctx)
  assert.equal(purposes.length, 3)
  assert.equal(ctx.run.trialPlan?.progress?.remaining, 0)
})

test('a failed case review consumes no slot, and an explicit early stop preserves the gap', async (t) => {
  const { ctx } = fixture(t)
  const generate = ctx.tasks.probe
  let reject = true
  ctx.tasks.probe = async (...args) => {
    if (reject) {
      reject = false
      const error = new CheckIssue('输入无法区分该情形')
      error.probeReview = {
        stage: 'review', executed: false, scored: false, inputRetained: false,
        findings: [{ dimension: 'evidence', basis: { source: 'goal', first: 3, last: 3 } }],
        resume: '请调整输入。',
      }
      throw error
    }
    return generate(...args)
  }
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', { plan })
    assert.ok((await call('finish', { ...choice, stopReason: '未试用' })).error)
    await call('check_candidate', { candidate: 1 })
    const rejection = await call('add_probe', { planId: 'P2' })
    assert.ok(rejection.error)
    assert.equal(rejection.probeReview.executed, false)
    assert.equal(rejection.probeReview.findings[0].basis.first, 3)
    assert.equal((await call('add_probe', { planId: 'P2' })).planSample, 1)
    assert.ok((await call('finish', { ...choice, stopReason: '   ' })).error)
    await assert.rejects(call('finish', { ...choice, stopReason: 'Bearer protected-value' }), /无效的工具请求/)
    await call('finish', { ...choice, stopReason: '缺少另一种次序的适用依据' })
  }
  await coordinate(ctx)
  assert.equal(ctx.run.trialPlan?.stopReason, '缺少另一种次序的适用依据')
  assert.equal(ctx.run.trialPlan?.progress?.remaining, 1)
})

test('one justified case is sufficient for a narrow plan, extra repetitions are handled after selection', async (t) => {
  const { ctx, calls } = fixture(t)
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', {
      plan: { rationale: '仅有一个合法工单，另查同题波动。', items: [{ ...routine, repeats: 2 }] },
    })
    await call('finish', { candidate: 0, reason: '保留原版' })
  }
  await coordinate(ctx)
  assert.deepEqual(calls, ['baseline-example-1'])
  assert.equal(ctx.run.pendingSelection, 0)
  assert.partialDeepStrictEqual(ctx.run.selectionRationale, { revision: 1, round: 0, candidate: 0, reason: '保留原版' })
  assert.equal(ctx.run.trialPlan?.progress?.plannedRepeats, 2)
  assert.equal(ctx.run.trialPlan?.progress?.measuredRepeats, 0)
})

test('sessions without independent acceptance can continue without introducing a plan', async (t) => {
  const { ctx } = fixture(t)
  delete ctx.engines.acceptanceSession
  ctx.engines.session = async (session) => {
    const call = tools(session)
    assert.equal((await call('prepare_trial')).trialPlan, undefined)
    await call('finish', { candidate: 0, reason: '保留原版' })
  }
  await coordinate(ctx)
  assert.equal(ctx.run.trialPlan, undefined)
})

test('one inline public trial does not require a plan', async t => {
  const { ctx, calls } = fixture(t)
  ctx.engines.session = async session => {
    const call = tools(session)
    await call('prepare_trial')
    await call('finish', { candidate: 0, reason: '保留原版' })
  }
  await coordinate(ctx)
  assert.deepEqual(calls, ['baseline-example-1'])
})

test('public adjustments can cancel unused work without dispatching a replacement', async t => {
  const { ctx, calls } = fixture(t)
  ctx.engines.session = async session => {
    const call = tools(session)
    await call('prepare_trial', { plan })
    const adjustment = { planId: 'P2', reason: '已知场景全部核对', impact: '只报告本次输入' }
    const result = await call('add_probe', { adjustment })
    assert.equal(result.cancelled, 'P2')
    assert.equal(result.executed, false)
    assert.equal(result.trialPlan.progress.remaining, 0)
    assert.equal((await call('add_probe', { adjustment })).executed, false)
    assert.equal(result.trialPlan.revisions.length, 1)
    await call('finish', { candidate: 0, reason: '保留原版' })
  }
  await coordinate(ctx)
  assert.deepEqual(calls, ['baseline-example-1'])
})

test('the first public count survives a retry and reports measured witnesses separately from optional slots', async t => {
  const { ctx } = fixture(t)
  ctx.run.goal += '\n公开试用至少两个不同输入。'
  const obligation = { lines: { first: 2, last: 2 }, count: 2 }
  ctx.engines.session = async session => {
    const call = tools(session)
    const registered = { ...plan, obligations: [obligation] }
    const first = await call('prepare_trial', { plan: registered })
    const checked = first.trialPlan.progress.obligations.results[0]
    assert.equal(checked.obligation, 1)
    assert.equal(checked.remaining, 1)
    assert.deepEqual(checked.witnesses, [{ comparison: 1, repeats: [] }])
    assert.equal(first.trialPlan.progress.remaining, 2)
    assert.ok((await call('prepare_trial', { plan })).error)
    assert.ok((await call('prepare_trial', { plan: {
      ...registered, obligations: [{ ...obligation, count: 1 }],
    } })).error)
    await call('check_candidate', { candidate: 1 })
    const probe = await call('add_probe', { planId: 'P2' })
    assert.equal(probe.trialPlan.progress.obligations.results[0].remaining, 0)
    const completed = await call('check_candidate', { candidate: 1 })
    assert.equal(completed.trialPlan.progress.obligations.results[0].remaining, 0)
    assert.equal(completed.trialPlan.progress.remaining, 1)
    await call('finish', { ...choice, stopReason: '用户约定的两项均已执行' })
  }
  await coordinate(ctx)
})

test('out-of-order candidate answers keep their own public slots and preserve earlier results', async t => {
  const { ctx } = fixture(t)
  const original = process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY
  process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY = '2'
  t.after(() => {
    if (original === undefined) delete process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY
    else process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY = original
  })
  const order: string[] = []
  const measure = ctx.candidate
  ctx.candidate = async (row, skills) => {
    if (skills[0].name === 'audit') {
      const results = ctx.run.attempts![1].comparisons!
      assert.deepEqual(results.map(r => r.check.prompt), ['example-1', 'example-2', 'example-3'])
      if (row.check.prompt === 'example-1')
        await new Promise(resolve => setImmediate(resolve))
      order.push(row.check.prompt)
    }
    await measure(row, skills)
    row.candidate!.output = row.check.prompt
  }
  ctx.engines.session = async (session) => {
    const call = tools(session)
    await call('prepare_trial', { plan })
    await call('check_candidate', { candidate: 1 })
    for (const _ of [1, 2]) await call('add_probe', { planId: 'P2' })
    await call('check_candidate', { candidate: 2 })
    await call('check_candidate', { candidate: 2 })
    await call('finish', { candidate: 2, reason: '核对顺序' })
  }
  const rows = await coordinate(ctx)
  assert.deepEqual(order, ['example-2', 'example-3', 'example-1'])
  assert.deepEqual(rows.map(row => row.candidate?.output), ['example-1', 'example-2', 'example-3'])
  assert.equal(ctx.run.attempts![1].answer?.output, 'example-1')
})
