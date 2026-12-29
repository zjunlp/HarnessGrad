import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Run, StartRequest } from '../contract.ts'
import { api } from '../src/api.ts'
import { recallProject } from '../src/project-memory.ts'
import { commissionSummary } from '../src/decision.ts'
import { experimentSummary } from '../src/experiment-summary.ts'
import { evidenceReport } from '../src/evidence-report.ts'
import { developmentCoverage } from '../src/case-obligations.ts'
import { developmentAssignments } from '../src/public-cases.ts'
import { Records, terminal } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { Workflow } from '../src/workflow.ts'
import { makeEngines, makeRuntime, tempDir } from './workflow-fixture.ts'

type Call = (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>
function fixture(t: TestContext, act: (call: Call, context: Record<string, unknown>) => Promise<void>) {
  const records = new Records(join(tempDir(t), 'runs.sqlite'))
  const calls: string[] = []
  let failure: unknown
  const flow = new Workflow(makeRuntime(), records, makeEngines({
    async createTask({ resumeInput, purpose }) {
      return { label: '核对', prompt: resumeInput!.prompt, purpose, expected: 'OK', match: 'exact' }
    },
    actors: { codex: {
      async answer({ prompt, skills }) {
        const candidate = !!skills?.length
        calls.push((candidate ? 'candidate/' : 'original/') + prompt)
        return { output: prompt === 'fault' && !candidate ? 'old' : 'OK', skillRead: candidate }
      },
      verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
    } },
    async session(session) {
      try {
        await act(async (name, args = {}) => {
          const response = await dispatchTool(session, { kind: 'tool', name, args })
          assert.equal(response.isError, false, response.output)
          return JSON.parse(response.output)
        }, session.context as Record<string, unknown>)
        assert.ok(session.isDone())
      } catch (error) {
        failure = error
        throw error
      }
    },
  }))
  t.after(async () => { await flow.close(); records.close() })
  async function complete(request: StartRequest) {
    const { id } = flow.start(request)
    if (!terminal(records.get(id)!.stage)) await new Promise<void>(resolve => {
      const off = records.watch(id, run => {
        if (terminal(run.stage)) {
          off()
          resolve()
        }
      })
    })
    if (failure) throw failure
    const run = records.get(id)!
    assert.ok(run.stage === 'unchanged' || run.stage === 'ready', run.error)
    return run
  }
  return { complete, calls, flow, records }
}

const draft = {
  reason: '核对编号。',
  author: [{ name: 'invoices', description: '核对编号', summary: '编号约定', body: '逐项核对。' }],
}

test('installed first runs respect observation requests even when references are provided', async t => {
  const { complete, calls } = fixture(t, async call => {
    await call('propose_candidate', { ...draft, test: false })
    await call('finish', { candidate: 1, reason: '按委托查看装后输出。' })
  })
  const run = await complete({
    goal: '查看交付后的实际输出。', policy: 'specified',
    trialId: 'primary', trial: 'preview', trialMandatory: false, trialMode: 'observe', expected: 'EXAMPLE', exact: true,
    materialGroups: [{ id: 'examples', purpose: 'development', mandatory: false, cases: [
      { id: 'files', prompt: 'report', mode: 'observe', fileTask: {
        inputs: { 'data.txt': 'ID' }, outputs: { 'report.txt': 'EXAMPLE' },
        service: { routes: [{ method: 'GET', path: '/data', response: '42', expect: 'required' }] },
      } },
      { id: 'rubric', prompt: 'review', mode: 'observe', scoring: {
        criteria: [{ id: 'Q1', kind: 'text', requirement: '编号', expected: 'EXAMPLE' }],
      } },
      { id: 'graded', prompt: 'check', mode: 'grade', expected: 'EXAMPLE', exact: true },
    ] }],
    installationTrials: [{}, { caseId: 'files' }, { caseId: 'rubric' }, { caseId: 'graded' }],
  })
  assert.deepEqual(calls, ['candidate/preview', 'candidate/report', 'candidate/review', 'candidate/check'])
  assert.deepEqual(run.delivery?.trialLinks?.map(link => [link.caseId, link.status]), [
    ['primary', 'observed'], ['files', 'observed'], ['rubric', 'observed'], ['graded', 'fail'],
  ])
  const task = run.delivery?.trials?.[1].check.fileTask
  assert.equal(task?.inputs['data.txt'], 'ID')
  assert.equal(task?.outputs['report.txt'], 'EXAMPLE')
  assert.equal(task?.service?.routes[0].path, '/data')
})

test('delegated and direct probes keep their requested side through delivery', async t => {
  const { complete, calls } = fixture(t, async call => {
    await call('propose_candidate', { ...draft, test: false })
    for (const side of ['candidate', 'original']) {
      const params = { purpose: '核对记录。', candidate: 1, side }
      const delegated = await call('add_probe', { ...params, prompt: 'draft-' + side })
      const direct = await call('add_probe', { ...params, prompt: 'direct-' + side, expected: 'OK', exact: true })
      for (const result of [delegated, direct]) assert.equal(result.candidate, side === 'candidate' ? 1 : 0)
    }
    await call('finish', { candidate: 1, reason: '保留这次试用的答卷。' })
  })
  const run = await complete({ goal: '核对记录。', installationTrials: [] })
  assert.deepEqual(calls, ['candidate/draft-candidate', 'candidate/direct-candidate',
    'original/draft-original', 'original/direct-original'])
  assert.equal(evidenceReport(run)?.publicAttempts?.length, calls.length)
  assert.deepEqual(run.diagnosticProbes?.map(probe => probe.candidate), [1, 1, 0, 0])
})

test('checking a different version preserves the edited draft and stopping keeps both sets of answers', async t => {
  const { complete, records, calls } = fixture(t, async call => {
    await call('prepare_trial', { baseline: false })
    await call('propose_candidate', draft)
    await call('propose_candidate', { ...draft, author: [{ ...draft.author[0], body: '按时间顺序核对。' }] })
    await call('check_candidate', { candidate: 1 })
    const summary = await call('list_candidates')
    assert.partialDeepStrictEqual(summary, { editingCandidate: 2, commissionProgress: {
      requirements: [{ pendingSelection: true }], candidates: [
        { candidate: 1, requirements: [{ answered: 1 }] }, { candidate: 2, requirements: [{ answered: 1 }] },
      ],
    } })
    const current = records.get(records.list()[0].id)!
    assert.equal(current.editingAttempt, 2)
    assert.equal(current.selectedAttempt, undefined)
    assert.equal(current.versionKind, undefined)
    assert.equal(experimentSummary(current).candidate.completed, 2)
    await call('finish', { stop: true, reason: '先看两个版本的实际结果。' })
  })
  const run = await complete({ goal: '比较两种核对办法。', trial: 'number', trialSide: 'selected',
    trialMode: 'grade', expected: 'OK', exact: true, installationTrials: [] })
  assert.deepEqual(calls, ['candidate/number', 'candidate/number'])
  assert.equal(run.stoppedWithoutTarget, true)
  assert.equal(run.versionKind, undefined)
  assert.equal(run.selectedAttempt, undefined)
  assert.equal(run.editingAttempt, undefined)
  assert.deepEqual(developmentCoverage(run)[0].versions, [])
  assert.deepEqual(evidenceReport(run)?.publicAttempts?.map(item => [item.candidate, item.grade]),
    [[1, 'pass'], [2, 'pass']])
})

test('ending without a selection keeps completed pairs and candidate-only trials in the report', async t => {
  const { complete, records, flow } = fixture(t, async call => {
    await call('prepare_trial')
    await call('propose_candidate', draft)
    const { commissionProgress } = await call('list_candidates')
    assert.partialDeepStrictEqual(commissionProgress, { gaps: [], candidates: [{ candidate: 1, requirements: [
      { side: 'both', answered: 2, missing: 0 }, { side: 'candidate', answered: 2, missing: 0 },
    ] }] })
    await call('finish', { stop: true, reason: '本次只查看试验结果。' })
  })
  const run = await complete({
    goal: '比较核对结果。', trial: 'number', trialId: 'paired', trialSide: 'both',
    expected: 'OK', exact: true, installationTrials: [],
    materialGroups: [{ purpose: 'development', mandatory: true, cases: [
      { id: 'extra', prompt: 'other', side: 'candidate', repeats: 1, expected: 'OK', exact: true },
    ] }],
  })
  const app = api(flow)
  t.after(() => app.close())
  for (const path of ['', '/download?format=report']) {
    const response = await app.inject({ url: '/api/customization/runs/' + run.id + path })
    assert.equal(response.statusCode, 200)
    const report = response.json<Run>()
    assert.equal(report.stoppedWithoutTarget, true)
    assert.equal(report.selectedAttempt, undefined)
    assert.deepEqual(report.commissionProgress?.gaps, [])
    assert.ok(report.commissionProgress?.requirements.every(r => r.byCandidate && !r.missing))
    assert.deepEqual(report.commissionProgress?.candidates?.[0].requirements.map(r => [r.answered, r.required]), [[2, 2], [2, 2]])
    assert.deepEqual(report.evidenceReport?.commissioned?.map(task => [task.candidate, task.versions.map(v => [v.first, v.repeats])]),
      [[1, [['pass', 0], ['pass', 0]]], [1, [['pass', 1]]]])
    assert.doesNotMatch(JSON.stringify(report.assessment?.gaps), /尚缺/)
  }
  const next = { ...run, id: 'next', projectId: run.projectId ?? run.id }
  const [memory] = recallProject(next, records, { runId: run.id }).records
  assert.partialDeepStrictEqual(memory, { candidates: [{ candidate: 1, selected: false }] })
  assert.doesNotMatch(JSON.stringify(memory), /尚缺/)
})

test('one commission binds distinct observations, version checks and repeats to their original IDs', async t => {
  const { complete, calls, records } = fixture(t, async (call, context) => {
    assert.ok(!('policy' in context))
    assert.equal(context.recommendationRequest, 'required')
    assert.equal(context.repairTargetCaseId, 'problem')
    await call('prepare_trial')
    assert.deepEqual(calls.toSorted(), ['original/fault', 'original/view', 'original/view'])
    await call('propose_candidate', draft)
    await call('finish', { candidate: 1, recommendation: 'keep', reason: '仍需核对适用范围。' })
  })
  const run = await complete({
    goal: '修复已知故障并给出建议。', policy: 'specified', recommendationRequest: 'required',
    trial: 'view', trialId: 'sample', trialMode: 'observe', trialSide: 'original', trialRepeats: 1,
    repairTargetCaseId: 'problem', installationTrials: [],
    materialGroups: [{ id: 'tickets', purpose: 'development', cases: [
      { id: 'problem', prompt: 'fault', expected: 'OK', exact: true },
      { id: 'extra', prompt: 'extra', mode: 'observe', mandatory: false },
      { id: 'other', prompt: 'other', expected: 'OK', exact: true, side: 'candidate', repeats: 1 },
    ] }],
  })
  assert.equal(run.repairTargetCaseId, 'problem')
  assert.equal(run.selectionRationale?.decision, 'keep')
  assert.partialDeepStrictEqual(run.assessment?.reportedFailure, {
    caseId: 'problem', original: 'fail', candidate: 'pass', comparable: true,
  })
  assert.equal(run.assessment?.fulfillment, 'met')
  assert.equal(run.assessment?.baseline, 'unmet')
  assert.equal(records.requirements(run)?.trialMode, 'observe')
  const coverage = developmentCoverage(run)
  assert.deepEqual(coverage.map(item => [item.caseId, item.side, item.mode, item.mandatory]), [
    ['sample', 'original', 'observe', true], ['problem', 'both', 'grade', true],
    ['extra', 'selected', 'observe', false], ['other', 'candidate', 'grade', true],
  ])
  assert.deepEqual(coverage[0].versions, [{ side: 'original', first: 'observed', repeats: 1, missingRepeats: 0 }])
  assert.deepEqual(coverage[1].versions.map(v => v.first), ['fail', 'pass'])
  assert.deepEqual(coverage[3].versions, [{ side: 'candidate', first: 'pass', repeats: 1, missingRepeats: 0 }])
  assert.ok(!calls.includes('candidate/view') && !calls.includes('original/other') && !calls.some(c => c.endsWith('/extra')))
  for (const policy of ['trial', 'specified', 'independent', 'repair'] as const) {
    const edited: Run = { ...run, policy }
    assert.deepEqual(developmentCoverage(edited), coverage)
    assert.deepEqual(commissionSummary(edited), commissionSummary(run))
  }
})

test('repeating the repair shortcut keeps the reported fault and evidence on the same task', async t => {
  const { complete } = fixture(t, async (call, context) => {
    assert.equal(context.recommendationRequest, 'none')
    assert.equal(context.repairTargetCaseId, 'ticket')
    await call('prepare_trial')
    await call('propose_candidate', draft)
    await call('finish', { candidate: 1, reason: '已核对两个编号。' })
  })
  const parent = await complete({
    goal: '修复编号。', policy: 'repair', recommendationRequest: 'none', repairTargetCaseId: 'ticket',
    trialId: 'control', trial: 'normal', expected: 'OK', exact: true, trialSide: 'original', trialRepeats: 1,
    materialGroups: [{ id: 'tickets', purpose: 'development', cases: [
      { id: 'ticket', prompt: 'fault', expected: 'OK', exact: true, repeats: 1 },
    ] }],
  })
  const next = await complete({ parentId: parent.id, policy: 'repair' })
  assert.deepEqual(developmentAssignments(next), developmentAssignments(parent))
  assert.deepEqual(next.assessment?.reportedFailure, parent.assessment?.reportedFailure)
  assert.deepEqual(developmentCoverage(next).map(task => task.versions.map(v => [v.side, v.first, v.repeats])), [
    [['original', 'pass', 1]], [['original', 'fail', 1], ['candidate', 'pass', 1]],
  ])
})

test('retesting a package counts only the sides requested for each case', async t => {
  const { complete, calls } = fixture(t, async call => {
    await call('propose_candidate', draft)
    await call('finish', { candidate: 1, reason: '交付编号整理组件。' })
  })
  const first = await complete({ goal: '整理业务编号。' })
  assert.deepEqual(calls, [])
  const run = await complete({
    parentId: first.id, reuseSkill: true, installationTrials: [],
    trial: 'single', trialId: 'one', trialSide: 'candidate', expected: 'OK', exact: true,
    materialGroups: [{ purpose: 'development', mandatory: true, cases: [
      { id: 'two', prompt: 'paired', side: 'both', expected: 'OK', exact: true },
    ] }],
  })
  assert.deepEqual(calls.toSorted(), ['candidate/paired', 'candidate/single', 'original/paired'])
  assert.deepEqual(developmentCoverage(run).map(item => item.versions.map(v => v.first)), [['pass'], ['pass', 'pass']])
  assert.equal(run.assessment?.baseline, 'met')
  assert.equal(run.assessment?.observations?.baseline?.first.unmeasured, 0)
  const summary = experimentSummary(run)
  assert.equal(summary.original.planned, 1)
  assert.equal(summary.candidate.planned, 2)
})

for (const trialSide of ['candidate', 'both'] as const) test('keeping the starting version retains commissioned ' +
  trialSide + ' results including repeats', async t => {
  const { complete, calls } = fixture(t, async call => {
    await call('prepare_trial')
    await call('propose_candidate', draft)
    await call('finish', { candidate: 0, recommendation: 'keep', reason: '保留现有配置。' })
  })
  const run = await complete({
    goal: '核对业务编号。', trial: 'target', trialId: 'sample', trialSide, trialRepeats: 1,
    expected: 'OK', exact: true, installationTrials: [],
  })
  const sides = trialSide === 'both' ? ['original', 'candidate'] : ['candidate']
  assert.deepEqual(calls.toSorted(), sides.flatMap(side => [side + '/target', side + '/target']).sort())
  assert.equal(run.selectionRationale?.candidate, 0)
  assert.equal(run.selectionRationale?.decision, 'keep')
  assert.equal(run.comparisons?.[0].candidate, undefined)
  const [measurement] = developmentCoverage(run)
  assert.deepEqual(measurement.versions, sides.map(side => ({ side, first: 'pass', repeats: 1, missingRepeats: 0 })))
  assert.equal(measurement.candidate, 1)
  assert.ok(!measurement.incomparable)
  const counts = experimentSummary(run)
  assert.equal(counts.candidate.completed, 1)
  assert.equal(counts.candidate.first.unmeasured, 0)
  assert.equal(counts.original.planned, trialSide === 'both' ? 1 : 0)
  assert.notEqual(run.assessment?.fulfillment, 'unverified')
})

test('a shortcut resolves once and a subsequent commission cannot change the preceding answer contract', async t => {
  const { complete, calls, records } = fixture(t, async (call) => {
    await call('prepare_trial')
    await call('finish', { candidate: 0, reason: '给出本版答卷。' })
  })
  const trial = await complete({ goal: '只看输出。', policy: 'trial', trial: 'check', trialId: 'main' })
  assert.equal(trial.recommendationRequest, 'none')
  assert.equal(trial.trialMode, 'observe')
  assert.equal(trial.trialSide, 'selected')
  assert.deepEqual(calls, ['original/check'])
  assert.equal(developmentCoverage(trial)[0].versions[0].first, 'observed')
  const next = await complete({ parentId: trial.id, policy: 'specified', expected: 'OK', exact: true })
  assert.equal(next.trialMode, 'grade')
  assert.equal(next.recommendationRequest, 'optional')
  assert.equal(developmentCoverage(next)[0].versions[0].first, 'pass')
  assert.equal(records.requirements(trial)?.trialMode, 'observe')
  assert.equal(records.get(trial.id)?.comparisons?.[0].sample?.scored, false)
  assert.notEqual(next.conversation?.revision, trial.conversation?.revision)
})

test('the report retains unmet assignments after stopping early, including absent or substituted records', async t => {
  const { complete, flow } = fixture(t, async call => {
    await call('finish', { candidate: 0, reason: '暂用原版。', recommendation: 'keep', stopReason: '故障暂时无法复现。' })
  })
  const request = { policy: 'repair' as const, goal: '修复故障。', trial: 'fault', expected: 'OK', exact: true }
  assert.throws(() => flow.start({ ...request, trialSide: 'original' }), /两版/)
  assert.throws(() => flow.start({ ...request, trialMode: 'observe' }), /两版/)
  assert.throws(() => flow.start({ ...request, repairTargetCaseId: 'absent' }), /repairTargetCaseId/)
  assert.throws(() => flow.start({ ...request, trialRepeats: -1 }), /复答/)
  const run = await complete(request)
  assert.equal(run.repairTargetCaseId, run.trialId)
  assert.equal(run.selectionRationale?.decision, 'keep')
  assert.partialDeepStrictEqual(run.assessment?.reportedFailure, {
    caseId: run.trialId, original: 'missing', candidate: 'missing', comparable: false,
  })
  assert.match(run.assessment!.gaps!.join(''), /指定案例/)
  const [task] = developmentAssignments(run)
  assert.equal(task.side, 'both')
  const projected = developmentCoverage(run, [{
    kind: 'development', source: 'agent', caseId: task.id, materialGroupId: task.groupId,
    check: { prompt: 'fault', label: '自主试验', expected: 'OK', match: 'exact', purpose: '探索' },
    candidate: { output: 'OK', durationMs: 1, skillRead: false },
    candidateVerdict: { status: 'pass', reason: '探索通过' },
  }])
  assert.deepEqual(projected[0].versions.map(v => v.first), ['missing', 'missing'])
})

for (const side of ['selected', 'both'] as const) test('an observation counts answers without requiring grades on ' + side, async t => {
  const paired = side === 'both'
  const goal = paired ? '只看同一输入在两版上的答卷，各再答一次。' : '只看选定版答卷，再答一次。'
  const { complete, calls } = fixture(t, async call => {
    await call('prepare_trial')
    await call('propose_candidate', draft)
    await call('finish', { candidate: paired ? 0 : 1, reason: '给出答卷。' })
  })
  const run = await complete({
    goal, dailyRequest: 'number', trial: 'number', trialId: 'sample', trialMode: 'observe', trialSide: side, trialRepeats: 1,
    installationTrials: [],
  })
  assert.deepEqual(calls.toSorted(), ['candidate/number', 'candidate/number',
    ...(paired ? ['original/number', 'original/number'] : [])])
  const [result] = developmentCoverage(run)
  assert.deepEqual(result.versions.map(v => [v.side, v.first, v.repeats, v.missingRepeats]), [
    ...(paired ? [['original', 'observed', 1, 0]] : []), ['candidate', 'observed', 1, 0],
  ])
  assert.equal(result.candidate, 1)
  const receipts = evidenceReport(run)?.publicAttempts ?? []
  assert.equal(receipts.length, calls.length)
  for (const item of receipts) {
    assert.equal(item.sourceRunId, run.id)
    assert.equal(item.caseId, 'sample')
    assert.equal(item.grade, 'ungraded')
  }
  assert.equal(receipts.filter(item => item.repeat === 1).length, paired ? 2 : 1)
  assert.deepEqual(run.assessment?.gaps, [])
  assert.equal(run.assessment?.fulfillment, 'notAssessed')
  assert.doesNotMatch(commissionSummary(run).limitations.join(' '), /未按原话/)
})

test('keeping the baseline reports optional candidate trials without assigning them to the baseline', async t => {
  const { complete, calls } = fixture(t, async call => {
    await call('prepare_trial', { include: ['pair', 'one'].map(caseId => ({ groupId: 'extra', caseId })) })
    await call('propose_candidate', draft)
    await call('finish', { candidate: 0, reason: '保留起始版本。', recommendation: 'keep' })
  })
  const run = await complete({
    goal: '核对编号。', policy: 'specified', trial: 'primary', trialId: 'main', trialSide: 'original',
    expected: 'OK', exact: true, installationTrials: [],
    materialGroups: [{ id: 'extra', purpose: 'development', mandatory: false, cases: [
      { id: 'pair', prompt: 'paired', side: 'both', expected: 'OK', exact: true },
      { id: 'one', prompt: 'single', side: 'candidate', expected: 'OK', exact: true },
    ] }],
  })
  assert.deepEqual(calls.toSorted(), ['candidate/paired', 'candidate/single', 'original/paired', 'original/primary'])
  assert.ok(run.comparisons?.every(row => !row.candidate))
  assert.equal(experimentSummary(run).candidate.completed, 2)
  const extra = evidenceReport(run)!.commissioned!.filter(item => !item.mandatory)
  assert.deepEqual(extra.map(item => [item.caseId, item.candidate, item.versions.map(v => v.first)]),
    [['pair', 1, ['pass', 'pass']], ['one', 1, ['pass']]])
})
