import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { Run, StartRequest } from '../contract.ts'
import { api } from '../src/api.ts'
import { experimentSummary } from '../src/experiment-summary.ts'
import { evidenceReport } from '../src/evidence-report.ts'
import { summarizeField } from '../src/field/session.ts'
import { Records, terminal } from '../src/records.ts'
import { replayable } from '../src/trials.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { Workflow } from '../src/workflow.ts'
import { makeEngines, makeRuntime, tempDir } from './workflow-fixture.ts'

const goal = '交付订单编号与处理码。'
const trial = '处理订单 A'
const request = { goal, trial, expected: trial + ' OK', exact: true, policy: 'specified', deliveryReview: true } as const
const skill = { reason: '增加订单格式规则', author: [
  { name: 'order-code', description: '订单格式', body: '为每条订单输出规则约定的格式。', summary: '统一处理码' },
] }

function tools(session: SessionInput) {
  return async (name: string, args: Record<string, unknown> = {}) => {
    session.onModelActivity?.('started')
    session.onModelActivity?.('completed')
    const result = await dispatchTool(session, { kind: 'tool', name, args, id: randomUUID() })
    return JSON.parse(result.output)
  }
}
type Script = (call: ReturnType<typeof tools>, session: SessionInput) => Promise<void>

// Real workflow, journal, dispatch and grading. Only the models and
// installation adapter are synthetic. No prefilled answers or approval state.
function fixture(t: TestContext, main: Script, review: Script) {
  const records = new Records(join(tempDir(t), 'runs.sqlite'))
  let failure: unknown
  const created = Promise.withResolvers<void>()
  const wrap = (script: Script) => async (session: SessionInput) => {
    try {
      await created.promise
      await script(tools(session), session)
    } catch (error) {
      failure = error
      throw error
    }
  }
  const engines = makeEngines({ session: wrap(main), acceptanceSession: wrap(review) })
  const flow = new Workflow(makeRuntime(), records, engines)
  const app = api(flow)
  t.after(async () => {
    await flow.close()
    await app.close()
    records.close()
  })
  let id: string
  const saved = () => records.get(id)!
  async function completed() {
    if (!terminal(saved().stage)) await new Promise<void>(resolve => {
      const off = records.watch(id, row => {
        if (terminal(row.stage)) {
          off()
          resolve()
        }
      })
    })
    if (failure) throw failure
    const run = saved()
    assert.notEqual(run.stage, 'failed', run.error)
    return run
  }
  async function start(input: StartRequest = request) {
    const response = await app.inject({ method: 'POST', url: '/api/customization/runs', payload: input })
    assert.equal(response.statusCode, 202, response.body)
    id = response.json().id
    created.resolve()
    return completed()
  }
  return { start, completed, saved, flow, engines, app }
}

const finish = { findings: [], limitations: ['仅核对选定题目。'] }
const regular: Script = async call => {
  await call('prepare_trial')
  await call('propose_candidate', skill)
  await call('finish', { candidate: 1, reason: '核对候选' })
}

test('a reviewer can inspect and rebut the locked decision and trace the author’s changing requirements on demand', async t => {
  const reason = '仅依据首张答卷建议保留起始版。'
  const stopReason = '暂未取得第二批样例。'
  const comparisons = ['只核验订单编号。', '同时核验编号和处理码。']
  const correction = '补入遗漏的处理码。'
  let executionId: string
  const { start } = fixture(t, async (call, session) => {
    for (const [index, comparison] of comparisons.entries()) {
      const result = await call('record_requirements', {
        requirements: [{ source: 'goal', quote: goal, comparison }],
        ...(index && { reason: correction }),
      })
      assert.equal(result.interpretation?.version, index + 1, JSON.stringify(result))
    }
    const prepared = await call('prepare_trial', { baseline: true })
    executionId = prepared.outcomes[0].execution
    const selected = await call('finish', {
      candidate: 0, reason, stopReason, recommendation: 'keep', evidenceRefs: [{ executionId }],
    })
    assert.ok(session.isDone(), JSON.stringify(selected))
  }, async (call, session) => {
    const index = await call('read_development_dialogue')
    const initial = JSON.stringify([session.context, index])
    for (const text of [reason, stopReason, comparisons[0]]) assert.ok(!initial.includes(text))
    assert.deepEqual(index.interpretationVersions, [1, 2])
    for (const version of index.interpretationVersions) {
      const record = await call('read_development_dialogue', { interpretationVersion: version })
      assert.equal(record.requirements[0].comparison, comparisons[version - 1])
      if (version === 2) assert.equal(record.reason, correction)
    }
    const opinion = await call('read_development_dialogue', { id: index.selectionId })
    assert.partialDeepStrictEqual(opinion, {
      text: reason, authorNote: stopReason, decision: 'keep', evidenceRefs: [{ executionId }],
    })
    await call('submit_assessment', {
      findings: [{ area: 'batch', text: '首份答卷未按要求返回处理码。', rebuts: opinion.id }],
    })
  })
  const run = await start({ ...request, recommendationRequest: 'optional' })
  assert.equal(run.acceptance?.field?.report?.findings[0].rebuts, 'lead-selection')
})

test('the independent reviewer can answer directly or dispute a score without an inspection or forced finding', async t => {
  const text = 'A missing date may affect reuse.'
  for (const dispute of [false, true]) {
    const { start, engines } = fixture(t, regular, async (call, session) => {
      const tool = session.tools.find(tool => tool.name === 'submit_assessment')!
      assert.deepEqual(tool.parameters.required, [])
      const reply = await call('submit_assessment', dispute ? { disputes: [{ cite: 'E1C', reason: text }] } : { text })
      assert.equal(session.isDone(), true, JSON.stringify(reply))
    })
    engines.actors.codex!.answer = async ({ prompt, skills }) => ({
      output: skills?.length ? prompt + ' OK' : 'OLD',
      skillRead: !!skills?.length, skillReads: skills?.map(s => s.name),
    })
    const run = await start({ ...request, trialSide: 'both' })
    const field = run.acceptance!.field!
    assert.equal(field.report?.recordedTools?.computations, 0)
    assert.equal(field.access, undefined)
    assert.equal(run.comparisons![0].candidateVerdict?.status, 'pass')
    assert.deepEqual(run.comparisons![0].candidate?.skillReads, ['order-code'])
    if (dispute) {
      assert.deepEqual(field.report?.findings, [])
      assert.equal(field.disputes?.[0].reason, text)
      assert.equal(field.disputes?.[0].execution, run.comparisons![0].executionIds!.candidate)
      assert.equal(run.assessment?.observations?.selected.first.unverified, 1)
      assert.equal(run.assessment?.contribution, 'unverified')
      assert.doesNotMatch(run.limitations!.join(''), /改善任务中观察到/)
    } else {
      assert.partialDeepStrictEqual(field.report?.findings, [{ text, author: 'reviewer', links: [] }])
      assert.equal(run.assessment?.observations?.selected.first.passed, 1)
      assert.equal(run.assessment?.contribution, 'observed')
      assert.match(run.limitations!.join(''), /改善任务中观察到.*不能据此确定改善原因/)
    }
  }
})

test('a daily export with an unmatched reference keeps the actual files and an uncertain verdict', async t => {
  const { start, engines } = fixture(t, async call => {
    await call('prepare_trial')
    await call('finish', { candidate: 0, reason: '保留原答卷供核对。' })
  }, async () => assert.fail('No additional review requested'))
  const prompt = '导出清单。'
  let calls = 0
  engines.actors.codex!.answer = async () => {
    calls++
    return { output: '', skillRead: null, artifacts: { '清单.txt': 'row', '图.bin': 'AAH/' },
      artifactEncodings: { '图.bin': 'base64' } }
  }
  const run = await start({
    goal: '导出清单并附图。', trial: prompt, dailyRequest: prompt, policy: 'specified', deliveryReview: false,
    fileTask: { inputs: {}, outputs: { 'lookup.txt': 'row' } },
  })
  const row = run.comparisons![0]
  assert.equal(row.originalVerdict?.status, 'uncertain')
  assert.deepEqual(row.original?.artifacts, { '清单.txt': 'row', '图.bin': 'AAH/' })
  assert.equal(row.original?.artifactEncodings?.['图.bin'], 'base64')
  assert.ok(row.executionIds?.original)
  assert.equal(row.originalVerdict.binding?.executionId, row.executionIds.original)
  assert.equal(calls, 1)
})

test('author and reviewer can change a failed local calculation and re-read the same answer', {
  skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Set HG_BWRAP_BIN for local calculations',
}, async t => {
  const check = async (call: ReturnType<typeof tools>, author: boolean) => {
    const args = { cites: ['E1C'], ...(author && { candidate: 1 }) }
    const bad = await call('recompute_records', { ...args, code: 'print(1/0)' })
    assert.equal(bad.ok, false)
    assert.ok(bad.cites?.includes('E1C'), JSON.stringify(bad))
    if (!author) {
      const before = await call('acceptance_state')
      assert.equal((await call('read_calculation', { index: bad.index })).ok, false)
      const after = await call('acceptance_state')
      assert.deepEqual(after.evidence, before.evidence)
      assert.deepEqual(after.proofs, before.proofs)
      assert.deepEqual(after.toolDiagnostics, before.toolDiagnostics)
      assert.partialDeepStrictEqual(after.toolDiagnostics, [
        { tool: 'recompute_records', stage: 'execute', reason: 'execution' },
      ])
      assert.doesNotMatch(JSON.stringify(after.toolDiagnostics), /ZeroDivisionError|Traceback|E1C/)
    }
    const good = await call('recompute_records', { ...args, code: 'print(records["E1C"]["output"])' })
    assert.equal(good.ok, true, JSON.stringify(good))
    assert.equal(good.stdout.trim(), request.expected)
  }
  const { start } = fixture(t, async call => {
    await call('prepare_trial')
    await call('propose_candidate', skill)
    await check(call, true)
    await call('finish', { candidate: 1, reason: '核对格式' })
  }, async call => {
    const wrong = await call('inspect_records', { cites: ['E99C'], sections: ['check'] })
    assert.equal(wrong.dispatched, false)
    const inspected = await call('inspect_records', { cites: ['E1C'], sections: ['answer', 'check'] })
    assert.equal(inspected.records[0].answer.output, request.expected)
    await check(call, false)
    const state = await call('acceptance_state')
    assert.deepEqual(state.calculations.map((item: { ok: boolean }) => item.ok), [false, true])
    await call('submit_assessment', finish)
  })
  assert.equal((await start()).acceptance?.status, 'completed')
})

test('a review can correct an original reference whose component exists only in the child', async t => {
  let parentId: string | undefined
  const { start } = fixture(t, async call => {
    await call('prepare_trial')
    await call('propose_candidate', parentId ? skill : {
      ...skill, author: [{ ...skill.author[0], name: 'old-rule' }],
    })
    await call('finish', { candidate: 1, reason: '保留本次实现' })
  }, async call => {
    const component = { kind: 'component', id: skill.author[0].name }
    const check = (originalRefs: object[]) => call('submit_assessment', {
      findings: [{ area: 'batch', text: '检查规则来源', originalRefs }], limitations: [],
    })
    const bad = await check([{ ...component, sourceRunId: parentId }])
    assert.equal(bad.dispatched, false)
    assert.match(bad.error, /指定来源/)
    const corrected = await check([component, { kind: 'material', id: 'goal', sourceRunId: parentId }])
    assert.equal(corrected, null)
  })
  parentId = (await start({ ...request, deliveryReview: false })).id
  const next = await start({ ...request, parentId })
  assert.equal(next.acceptance?.status, 'completed')
  assert.deepEqual(next.acceptance?.field?.report?.findings[0].originalRefs, [
    { kind: 'component', id: skill.author[0].name }, { kind: 'material', id: 'goal', sourceRunId: parentId },
  ])
})

test('an incompatible component contrast cannot silently drop explicit delivery review', async t => {
  let reviews = 0
  const { start, app } = fixture(t, regular, async call => {
    reviews++
    await call('submit_assessment', finish)
  })
  const parentId = (await start({ ...request, deliveryReview: false })).id
  const reuse = { parentId, reuseSkill: true }
  for (const option of [{ omitSkill: 'order-code' }, { variant: { bare: true } }]) {
    const response = await app.inject({ method: 'POST', url: '/api/customization/runs',
      payload: { ...reuse, ...option, deliveryReview: true } })
    assert.equal(response.statusCode, 400)
    assert.match(response.json().message, /组件对照.*独立复核/)
  }
  const contrast = await start({ ...reuse, variant: { bare: true } })
  assert.equal(contrast.deliveryReview, false)
  assert.equal(reviews, 0)
  const reviewed = await start({ ...request, ...reuse })
  assert.equal(reviewed.acceptance?.status, 'completed')
  assert.equal(reviews, 1)
})

test('an author experiment measures a case without attesting to the commission or scheduling a review', async t => {
  const { start, engines } = fixture(t, async call => {
    await call('add_probe', { prompt: '1 + 2', expected: '3', exact: true })
    await call('finish', { candidate: 0, reason: '只测了算术，没有测订单。' })
  }, async () => assert.fail('ordinary work must not require a delivery review'))
  engines.actors.codex!.answer = async () => ({ output: '3', skillRead: false })
  const run = await start({ goal, dailyRequest: '提交当日订单' })
  assert.equal(run.assessment?.fulfillment, 'notAssessed')
  assert.equal(run.assessment?.observations?.selected.first.passed, 1)
  assert.equal(run.selectionRationale?.decision, undefined)
  assert.match(run.limitations!.join(''), /日常请求未按原话/)
  assert.doesNotMatch(run.conclusion!, /达标|约定检查已通过|独立核对/)
  assert.deepEqual(evidenceReport(run)?.items?.map(item => item.scope), ['exploration'])
})

for (const dissent of [true, false]) {
  test('a completed review never implies endorsement when the reviewer ' + (dissent ? 'disagrees' : 'abstains'), async t => {
    const { start, engines } = fixture(t, async call => {
      await call('add_probe', { prompt: '提交订单 A 和处理码', expected: 'A', exact: true })
      await call('finish', { candidate: 0, reason: '仅就订单编号建议保留。', recommendation: 'keep' })
    }, async call => {
      const evidence = await call('inspect_records', { cites: ['E1O'] })
      assert.equal(evidence.records[0].answer.output, 'A')
      await call('submit_assessment', dissent
        ? { findings: [{ area: 'batch', assessment: 'violates', text: '该答卷没有处理码。', evidence: ['E1O'] }], limitations: [] }
        : { findings: [], limitations: ['证据不足，无法判断。'] })
    })
    engines.actors.codex!.answer = async () => ({ output: 'A', skillRead: false })
    const run = await start({ goal, deliveryReview: true })
    assert.equal(run.acceptance?.status, 'completed')
    assert.equal(run.assessment?.fulfillment, 'notAssessed')
    assert.equal(run.assessment?.observations?.selected.first.passed, 1)
    assert.equal(run.selectionRationale?.decision, 'keep')
    const report = run.acceptance!.field!.report!
    if (dissent) assert.equal(report.findings[0].assessment, 'violates')
    else assert.deepEqual(report.limitations, ['证据不足，无法判断。'])
    assert.doesNotMatch(run.conclusion!, /达标|通过本次独立核对|约定检查已通过/)
  })
}

test('a new reviewer-authored comparison alone cannot create an independent gain in the lead summary', async t => {
  const { start } = fixture(t, async call => {
    await call('propose_candidate', skill)
    await call('add_probe', { prompt: 'A', expected: 'A OK', exact: true })
    await call('finish', { candidate: 1, reason: '仅就该批订单建议试用。', recommendation: 'adopt' })
  }, async call => {
    const probe = await call('run_probe', { prompt: 'B', expected: 'B OK', exact: true, paired: true })
    assert.equal(probe.error, undefined)
    await call('submit_assessment', finish)
  })
  const run = await start({ goal, deliveryReview: true })
  assert.equal(run.assessment?.gains, 2)
  assert.equal(run.assessment?.publicGains, 1)
  assert.equal(run.assessment?.fulfillment, 'notAssessed')
  assert.equal(run.selectionRationale?.decision, 'adopt')
  assert.doesNotMatch(run.conclusion!, /在独立任务中观察到改善|独立核对已达标/)
})

test('review, diagnostic controls and reinstallation use the same independent grader as development', async t => {
  const evaluated: string[] = []
  const { start, engines, flow, saved } = fixture(t, regular, async (call, session) => {
    assert.equal(session.model.model, flow.runtime.planner.model)
    const probe = await call('run_probe', { prompt: 'B', expected: 'B OK' })
    assert.equal(probe.candidate, 'pass', JSON.stringify(probe))
    const plan = saved().comparisons![0].grading!
    const diagnostic = await call('check_evaluation_controls', {
      comparison: 1, version: plan.version,
      tests: [{ name: '反例', output: 'wrong', expected: { [plan.methods[0].id]: 'fail' } }],
    })
    assert.equal(diagnostic.status, 'validated', JSON.stringify(diagnostic))
    await call('submit_assessment', finish)
  })
  flow.runtime.grader = { ...flow.runtime.planner, model: 'independent' }
  const grade = engines.grade
  engines.grade = async input => {
    assert.equal(input.model.model, 'independent')
    evaluated.push(...input.outputs)
    return grade(input)
  }
  const run = await start({ ...request, exact: false, installationTrials: [{ samples: 1 }] })
  assert.equal(run.stage, 'ready', run.error)
  assert.ok(evaluated.includes('wrong') && evaluated.includes('B OK'))
  assert.equal(evaluated.filter(answer => answer === request.expected).length, 2)
  assert.equal(run.delivery?.trialLinks?.[0].status, 'pass')
})

test('public supplements retain the original roster and execute only missing answers', async t => {
  const prompt = '处理订单 B'
  const probe = { prompt, expected: prompt + ' OK', exact: true }
  const { start } = fixture(t, async call => {
    await call('prepare_trial', { baseline: true })
    await call('propose_candidate', skill)
    await call('add_probe', { candidate: 1, ...probe, side: 'candidate' })
    await call('finish', { candidate: 1, reason: '核对候选' })
  }, async call => {
    const compared = await call('compare_probe', { comparison: 2 })
    assert.partialDeepStrictEqual(compared, { comparison: 3, originalComparison: 2, original: 'fail', candidate: 'pass' })
    assert.equal((await call('run_probe', { prompt: trial, observeOnly: true })).candidate, 'pass')
    const repeat = { total: 1, paired: true, reason: '核对稳定性' }
    await call('repeat_probe', { comparison: 2, ...repeat })
    await call('repeat_probe', { comparison: 3, ...repeat })
    await call('run_probe', { ...probe, paired: true })
    const result = await call('repeat_probe', { comparison: 1, ...repeat })
    assert.deepEqual(result.evidence.list.map((x: { cite: string }) => x.cite),
      ['E1C', 'E1O', 'E2C', 'E3O', 'E3CR1', 'E3OR1', 'E4CR1', 'E4OR1'])
    assert.deepEqual(result.evidence.controls, [{ comparison: 3, candidate: 'E2C', original: 'E3O' }])
    await call('submit_assessment', { findings: [{ area: 'replacement', action: 'replace',
      text: '订单 B 在同题补测下有改善。', evidence: ['E2C', 'E3O'] }], limitations: ['只核对公开题。'] })
  })
  const run = await start()
  assert.equal(run.stage, 'ready')
  const [a, b, extraB, extraA] = run.comparisons!
  assert.equal(a.repetitions, undefined)
  assert.equal(b.original, undefined)
  assert.equal(b.repetitions, undefined)
  assert.equal(extraB.historyOf, b.caseId)
  assert.equal(replayable(extraB), undefined)
  assert.ok(replayable(b))
  assert.equal(extraB.candidate, undefined)
  assert.equal(extraA.historyOf, a.caseId)
  assert.equal(extraA.candidate, undefined)
  assert.equal(extraA.original, undefined)
  assert.equal(run.executionHistory!.filter(e => e.scope === 'validation').length, 5)
  assert.equal(run.acceptance!.field!.report!.findings[0]?.action, 'replace')
  assert.equal(run.assessment?.paired, 2)
  const counts = experimentSummary(run)
  assert.equal(counts.candidate.first.unmeasured, 0)
  assert.equal(counts.candidate.repeats.passed, 2)
  assert.equal(counts.comparablePairs.comparable, 2)
  assert.equal(evidenceReport(run)!.regression.unmeasured, 0)
  assert.deepEqual(run.acceptance!.field!.report!.coverage.pairedCases, [1, 3])
})

test('development can inspect and re-evaluate a reused starting answer without another execution', async t => {
  let source: Run | undefined
  const { start, app } = fixture(t, async (call, session) => {
    if (!source) return regular(call, session)
    const prepared = await call('prepare_trial', { baseline: true })
    const execution = source.comparisons![0].executionIds!.original!
    assert.equal(prepared.outcomes[0].execution, execution, JSON.stringify(prepared))
    const inspection = await call('inspect_trial_execution')
    assert.ok(inspection.executions.some((e: { id: string }) => e.id === execution), JSON.stringify(inspection))
    const answer = await call('inspect_trial_execution', { execution, view: 'answer' })
    assert.partialDeepStrictEqual(answer, { execution, sourceRunId: source.id, output: 'OLD' })
    const review = await call('attach_criterion', { execution, reason: '核对沿用原卷', expected: 'OLD', exact: true })
    assert.partialDeepStrictEqual(review, { execution, sourceRunId: source.id, verdict: { status: 'pass' } })
    const prior = await call('inspect_trial_execution', { execution, view: 'check' })
    assert.deepEqual(prior.assessments, [review])
    await call('finish', { candidate: 0, reason: '核对原答卷' })
  }, async () => assert.fail('No review'))
  const input = { ...request, trialSide: 'both', deliveryReview: false } as const
  source = await start(input)
  const next = await start({ ...input, parentId: source.id, expected: 'changed', trialSide: 'original' })
  assert.equal(next.comparisons![0].originalVerdict?.status, 'fail')
  assert.equal(next.executionHistory?.filter(t => t.scope === 'development').length ?? 0, 0)
  const view = (await app.inject('/api/customization/runs/' + next.id)).json<Run>()
  assert.partialDeepStrictEqual(view.postHocAssessments, [{ sourceRunId: source.id, author: 'planner', status: 'pass' }])
})

test('review of a reused answer binds a later check to the source run and keeps both prospective grades', async t => {
  let source: Run | undefined
  const { start, app } = fixture(t, regular, async call => {
    assert.ok(source)
    const execution = source.comparisons![0].executionIds!.candidate!
    const check = await call('attach_criterion', { execution, reason: '复核原答卷', expected: trial + ' OK', exact: true })
    assert.equal(check.error, undefined, JSON.stringify(check))
    assert.partialDeepStrictEqual(check, { assessments: [{ execution, sourceRunId: source.id, verdict: { status: 'pass' } }] })
    const inspect = await call('inspect_records', { cites: ['E1C'], sections: ['check'] })
    assert.equal(inspect.error, undefined, JSON.stringify(inspect))
    assert.match(JSON.stringify(inspect), /复核原答卷/)
    await call('submit_assessment', finish)
  })
  const input = { ...request, trialSide: 'both' } as const
  source = await start({ ...input, deliveryReview: false })
  const next = await start({ ...input, parentId: source.id, reuseSkill: true, expected: 'changed' })
  const current = next.comparisons![0]
  assert.equal(source.comparisons![0].candidateVerdict?.status, 'pass')
  assert.equal(current.candidateVerdict?.status, 'fail')
  assert.equal(current.reusedExecutions?.candidate?.sourceRunId, source.id)
  assert.equal(next.acceptance!.field!.publicAssessments![0].priorVersion, current.grading!.version)
  assert.equal(next.executionHistory?.filter(t => t.scope === 'development').length ?? 0, 0)
  const view = (await app.inject('/api/customization/runs/' + next.id)).json<Run>()
  assert.equal(view.comparisons![0].candidateVerdict?.status, 'fail')
  assert.partialDeepStrictEqual(view.postHocAssessments, [{ sourceRunId: source.id, candidate: 1, author: 'reviewer',
    priorVersion: current.grading!.version, execution: current.executionIds!.candidate, status: 'pass' }])
  const report = (await app.inject('/api/customization/runs/' + next.id + '/download?format=report')).json()
  assert.deepEqual(report.postHocAssessments, view.postHocAssessments)
  assert.doesNotMatch(JSON.stringify(report.postHocAssessments), /复核原答卷/)
})

test('a fixed replay exposes its saved answer on the selected attempt while grading, paused and resumed', async t => {
  const { start, app, flow, saved, completed, engines } = fixture(t, regular, async () => assert.fail('No review'))
  const input = { ...request, trialSide: 'both', deliveryReview: false } as const
  const first = await start(input)
  const previous = first.comparisons![0]
  assert.equal(previous.candidateVerdict?.status, 'pass')
  const grade = engines.grade
  const grading = Promise.withResolvers<void>()
  engines.grade = ({ signal }) => new Promise<never>((_, reject) => {
    grading.resolve()
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const pending = start({ ...input, parentId: first.id, reuseSkill: true, expected: 'changed', exact: false })
  await Promise.race([grading.promise, pending])
  const id = saved().id
  const check = async (stage: Run['stage']) => {
    const view = (await app.inject('/api/customization/runs/' + id)).json<Run>()
    assert.equal(view.stage, stage, view.error)
    const row = view.comparisons![0]
    const attempt = view.attempts![view.selectedAttempt! - 1].comparisons![0]
    assert.equal(row.executionIds?.candidate, previous.executionIds?.candidate)
    assert.equal(row.reusedExecutions?.candidate?.sourceRunId, first.id)
    assert.notEqual(row.grading?.version, previous.grading?.version)
    assert.deepEqual(attempt.candidate, previous.candidate)
    assert.equal(attempt.executionIds?.candidate, row.executionIds?.candidate)
    assert.equal(attempt.grading?.version, row.grading?.version)
    assert.equal(attempt.candidateVerdict?.status, stage === 'ready' ? 'fail' : undefined)
  }
  await check('validating')
  await flow.pause(id)
  assert.equal((await pending).stage, 'paused')
  await check('paused')
  engines.grade = grade
  flow.resume(id)
  await completed()
  await check('ready')
})

test('public post-hoc checks remain separate, and a refused paired request cannot run on resume', async t => {
  let resumed = false
  const { start, saved, flow, completed } = fixture(t, async call => {
    const attempt = await call('prepare_trial', { baseline: true })
    await call('attach_criterion', { execution: attempt.outcomes[0].execution, expected: 'author',
      reason: '核对作者猜想', exact: true })
    await call('finish', { candidate: 0, reason: '核对原卷' })
  }, async call => {
    if (!resumed) {
      const judgment = { comparison: 1, expected: 'reviewer', exact: true, reason: '复核原卷' }
      assert.equal((await call('attach_criterion', judgment)).diagnosticOnly, true)
      assert.equal((await call('attach_criterion', judgment)).cached, true)
      const result = await call('inspect_records', { cites: ['E1O'], sections: ['check'] })
      assert.deepEqual(result.records[0].check.assessments.map((a: { criteria: { expected: string } }) => a.criteria.expected),
        ['author', 'reviewer'])
      const refused = await call('run_probe', { prompt: '拒绝本题', observeOnly: true, paired: true, repeats: 1 })
      assert.match(refused.error, /起始版本/)
      assert.equal(saved().comparisons!.length, 1)
      void flow.pause(saved().id)
      await wait(20)
      return
    }
    const accepted = await call('run_probe', { prompt: '恢复后的新题', observeOnly: true })
    assert.equal(accepted.original, 'observed')
    await call('submit_assessment', finish)
  })
  const paused = await start({ goal, trial, policy: 'trial', deliveryReview: true })
  assert.equal(paused.stage, 'paused')
  resumed = true
  flow.resume(paused.id)
  const run = await completed()
  assert.equal(run.stage, 'unchanged')
  assert.equal(run.comparisons![0].originalVerdict!.ungraded, true)
  assert.deepEqual(run.comparisons!.map(row => row.check.prompt), [trial, '恢复后的新题'])
  assert.equal(run.observationAssessments?.length, 1)
  assert.equal(run.acceptance?.field?.publicAssessments?.length, 1)
  assert.equal(run.executionHistory!.filter(e => e.scope === 'validation').length, 1)
})

test('a commissioned replay of a diagnostic cannot block a new trial or run twice on resume', async t => {
  const prompt = '处理订单 B'
  let resumed = false
  const { start, saved, flow, completed } = fixture(t, async call => {
    await call('prepare_trial')
    await call('propose_candidate', skill)
    await call('add_probe', { candidate: 1, prompt, observeOnly: true })
    await call('finish', { candidate: 1, reason: '复核诊断' })
  }, async call => {
    if (!resumed) {
      const measured = await call('run_probe', { prompt, observeOnly: true, paired: true })
      assert.partialDeepStrictEqual(measured, { source: 'regression', candidate: 'observed', original: 'observed' })
      const fresh = await call('run_probe', { prompt: '处理订单 C', expected: '处理订单 C OK', exact: true })
      assert.equal(fresh.candidate, 'pass')
      void flow.pause(saved().id)
      await wait(20)
      return
    }
    await call('submit_assessment', finish)
  })
  const paused = await start()
  assert.equal(paused.stage, 'paused')
  const attempts = (run: Run) => run.executionHistory!.filter(e => e.scope === 'validation').map(e => e.id)
  assert.equal(attempts(paused).length, 3)
  resumed = true
  flow.resume(paused.id)
  const run = await completed()
  assert.equal(run.stage, 'ready')
  assert.deepEqual(attempts(run), attempts(paused))
})

test('a local opinion cites the correct receipt and criterion when replayed alongside other gains', async t => {
  const messageId = randomUUID()
  const text = '纸质版也要写入单号。'
  const scoring = { criteria: [
    { id: 'id', kind: 'text', path: 'id.txt', requirement: '订单编号', expected: 'B' },
    { id: 'code', kind: 'text', path: 'code.txt', requirement: '处理码', expected: '105' },
  ] }
  const { start, engines, saved, flow } = fixture(t, async (call, session) => {
    session.subscribeNotices!(() => {})
    flow.message(saved().id, { operationId: messageId, text })
    session.onNoticeDelivered!(messageId)
    await call('reply_to_user', { messageId, reply: '收到，核对单号。' })
    await regular(call, session)
  }, async call => {
    const probe = await call('run_probe', { prompt: '读取订单 B 的编号及其处理码。',
      deliverables: ['id.txt', 'code.txt'], paired: true, scoring })
    assert.equal(probe.error, undefined)
    // The second gain concerns only the unattested code, not the cited id.
    await call('run_probe', { prompt: '读取加急订单 B 的编号及其处理码。',
      deliverables: ['id.txt', 'code.txt'], paired: true, scoring })
    await call('inspect_records', { cites: ['E2C', 'E2O', 'E3C', 'E3O'] })
    const report = { findings: [{ area: 'batch', text: '仅核对单号。',
      evidence: [{ cite: 'E2C', criterion: 'id' }, { cite: 'E2O', criterion: 'id' }] }],
      limitations: ['处理码尚缺独立依据。'] }
    await call('submit_assessment', report)
  })
  const actor = engines.actors.codex!
  const answer = actor.answer
  actor.answer = async args => {
    if (!args.files) return answer(args)
    const urgent = args.prompt.includes('加急')
    return { output: '', skillRead: !!args.skills?.length, artifacts: {
      'id.txt': args.skills?.length || urgent ? 'B' : '99',
      'code.txt': args.skills?.length || !urgent ? '105' : '00',
    } }
  }
  const run = await start()
  const report = run.acceptance!.field!.report!
  const [finding] = report.findings
  assert.equal(finding.text, '仅核对单号。')
  assert.equal(finding.links[0].executionId, run.comparisons![1].executionIds!.candidate)
  assert.equal(finding.links[0].criterion, 'id')
  const replay = () => summarizeField(run, flow.records.environmentRoot, [], flow.records)
  assert.deepEqual(replay().assessment, run.assessment)
  report.revision = 'mismatched'
  assert.throws(replay, /不符/)
})

test('mixed inputs retain actual reuse after renaming and keep ordinary pairs separate', async t => {
  const reference = 'id,code\nA,105\n'
  const template = 'code is the result'
  const scoring = { criteria: [{ id: 'code', kind: 'text', requirement: '处理码', expected: '105' }] }
  const { start, engines } = fixture(t, async call => {
    await call('prepare_trial')
    await call('propose_candidate', skill)
    await call('add_probe', { candidate: 1, side: 'candidate', prompt: '给出处理码。',
      inputs: { 'original.csv': reference, 'template.txt': template }, reply: 'required', scoring })
    await call('finish', { candidate: 1, reason: '核对候选' })
  }, async call => {
    for (const [index, id] of ['A', 'B'].entries()) {
      const cite = 'E' + (3 + index) + 'C'
      const probe = await call('run_probe', { prompt: '给出订单 ' + id + ' 处理码。',
        inputs: { 'table.csv': 'id,code\n' + id + ',105\n', 'notes.txt': id === 'A' ? 'fresh' : template },
        paired: true, reply: 'required', scoring })
      assert.equal(probe.error, undefined)
      const record = probe.evidence.list.find((entry: { cite: string }) => entry.cite === cite)
      assert.deepEqual(record.reusedInputs, id === 'A' ? { 'table.csv': 'development' } : { 'notes.txt': 'development' })
      await call('inspect_records', { cites: [cite], sections: ['input', 'check'] })
    }
    await call('submit_assessment', { findings: [{ area: 'batch', text: '两项普通对照', evidence: ['E3C', 'E4C'] }],
      limitations: [] })
  })
  const actor = engines.actors.codex!
  const answer = actor.answer
  actor.answer = async args => !args.files ? answer(args) : { output: args.skills?.length ? '105' : '98',
    skillRead: !!args.skills?.length }
  const run = await start()
  const coverage = run.acceptance!.field!.report!.coverage
  assert.deepEqual(coverage.pairedCases, [3, 4])
})
