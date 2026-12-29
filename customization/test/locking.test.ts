import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { api } from '../src/api.ts'
import { commissionProgress } from '../src/case-obligations.ts'
import { evidenceReport } from '../src/evidence-report.ts'
import { Records, terminal } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { Workflow } from '../src/workflow.ts'
import { makeEngines, makeRuntime, tempDir } from './workflow-fixture.ts'

const goal = '给用户提交的编号追加 OK。'
const proposal = {
  reason: '根据统一规则处理每个编号。',
  author: [{ name: 'serial', description: '编号格式化', summary: '添加后缀', body: '保留原编号，追加空格和 OK。' }],
}
const reason = '已选定要交付的版本。'
const check = (prompt: string) => ({ prompt, expected: prompt + ' OK', exact: true })
const optional = {
  id: 'optional', purpose: 'development' as const, mandatory: false,
  cases: [{ ...check('B'), id: 'b' }],
}

type Call = (tool: string, args?: Record<string, unknown>, blocked?: boolean) => Promise<{
  cases?: unknown[]; candidate?: number; check?: { prompt: string }; error?: string; extraCases?: unknown[]
}>

function fixture(t: TestContext, act: (call: Call) => Promise<void>) {
  const records = new Records(join(tempDir(t), 'runs.sqlite'))
  const prompts: string[] = []
  const author: string[] = []
  const reviews: string[] = []
  const installs: string[] = []
  let error: unknown
  const engines = makeEngines({
    actors: { codex: {
      async answer({ prompt, skills }) {
        prompts.push(prompt)
        return { output: skills?.length ? prompt + ' OK' : 'OLD', skillRead: Boolean(skills?.length),
          usage: { requests: skills?.length ? 1 : 2, reportedRequests: 1, input: 10, output: 3 } }
      },
      verify: Object.assign(async () => { installs.push('installed') }, { verifyRemoved: async () => { installs.push('removed') } }),
    } },
    async session(session) {
      try {
        await act(async (name, args = {}, blocked = false) => {
          author.push(name)
          const result = await dispatchTool(session, { kind: 'tool', name, args })
          assert.equal(result.isError, blocked, result.output)
          return JSON.parse(result.output)
        })
        assert.ok(session.isDone())
      } catch (cause) {
        error = cause
        throw cause
      }
    },
    async acceptanceSession(session) {
      try {
        const scope = session.tools.some(tool => tool.name === 'review_scope')
        reviews.push(scope ? 'scope' : 'review')
        const args = scope ? { focus: '编号格式', disconfirm: '漏掉后缀', paired: false, rationale: '核对交付对象' } :
          { findings: [], limitations: ['没有独立新输入'], disputes: [] }
        session.onModelActivity?.('started')
        session.onModelActivity?.('completed')
        const result = await dispatchTool(session, { kind: 'tool', name: 'submit_assessment', args })
        assert.ok(session.isDone(), result.output)
      } catch (cause) {
        error = cause
        throw cause
      }
    },
  })
  const flow = new Workflow(makeRuntime(), records, engines)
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
  return { flow, records, completed, prompts, installs, author, reviews }
}

for (const candidate of [0, 1]) {
  test('optional examples do not create mandatory measurements for version ' + candidate, async t => {
    const { flow, completed, prompts, author, installs } = fixture(t, async call => {
      assert.deepEqual((await call('prepare_trial')).cases, [])
      if (candidate) assert.equal((await call('propose_candidate', proposal)).candidate, candidate)
      await call('finish', { candidate, reason, recommendation: candidate ? 'adopt' : 'keep' })
    })
    const input = { goal, policy: 'specified' as const, materialGroups: [optional] }
    const first = await completed(flow.start({ goal }))
    assert.deepEqual(prompts, [])
    const tools = author.splice(0)
    const next = await completed(flow.start(input))
    assert.deepEqual(author.splice(0), tools)
    const example = await completed(flow.start({ goal, trial: '仅供参考', trialMandatory: false,
      materialGroups: [{ id: 'samples', purpose: 'development', cases: [{ prompt: '示例' }] }] }))
    assert.deepEqual(author, tools)
    assert.equal(example.developmentCases?.length, 1)
    assert.equal(example.materialGroups?.find(group => group.id === 'samples')?.mandatory, false)
    for (const run of [first, next, example]) {
      assert.equal(run.stage, candidate ? 'ready' : 'unchanged', run.error)
      assert.equal(run.selectionRationale?.candidate, candidate)
      assert.deepEqual(run.comparisons, [])
      assert.equal(run.assessment?.fulfillment, 'notAssessed')
      if (candidate) assert.equal(run.delivery?.install, 'pass')
    }
    assert.deepEqual(prompts, [])
    assert.equal(installs.filter(i => i === 'installed').length, candidate * 3)
  })
}

test('HTTP accepts goals and reference materials without scheduling a separate task', async t => {
  const { flow, completed, prompts, reviews } = fixture(t, async call => {
    assert.deepEqual((await call('prepare_trial')).cases, [])
    await call('finish', { candidate: 0, reason })
  })
  const app = api(flow)
  t.after(() => app.close())
  for (const payload of [
    { goal },
    { goal, trial: '仅供参考', trialMandatory: false },
    { goal, materialGroups: [{ purpose: 'development', cases: [{ prompt: '仅供参考' }] }] },
  ]) {
    const response = await app.inject({ method: 'POST', url: '/api/customization/runs', payload })
    assert.equal(response.statusCode, 202, response.body)
    const run = await completed(response.json())
    assert.equal(run.stage, 'unchanged', run.error)
    assert.equal(run.recommendationRequest, 'optional')
    assert.deepEqual(run.comparisons, [])
    assert.equal(run.assessment?.fulfillment, 'notAssessed')
  }
  assert.deepEqual(prompts, [])
  assert.deepEqual(reviews, [])
})

test('a required group can be measured without a primary trial and an explicitly selected extra stays outside fulfillment', async t => {
  const { flow, completed, prompts } = fixture(t, async call => {
    assert.match((await call('finish', { candidate: 0, reason }, true)).error!, /用户约定的案例未加载/)
    const prepared = await call('prepare_trial')
    assert.equal(prepared.check?.prompt, 'A')
    assert.equal(prepared.extraCases, undefined)
    await call('prepare_trial', { include: [{ groupId: 'optional', caseId: 'b' }] })
    await call('propose_candidate', proposal)
    await call('finish', { candidate: 1, reason })
  })
  const run = await completed(flow.start({
    goal, policy: 'specified', materialGroups: [
      optional, { id: 'primary-group', purpose: 'development', cases: [{ ...check('A'), id: 'a' }] },
    ],
  }))
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.trialId, undefined)
  assert.deepEqual(run.comparisons?.map(row => row.caseId), ['a', 'b'])
  assert.deepEqual(evidenceReport(run)?.items?.map(item => item.scope), ['specified', 'exploration'])
  assert.equal(run.assessment?.fulfillment, 'met')
  assert.deepEqual(evidenceReport(run)?.commissioned?.map(item => [item.caseId, item.mandatory]), [['b', false], ['a', true]])
  assert.equal(run.assessment?.observations?.selected.first.passed, 2)
  assert.deepEqual(prompts.sort(), ['A', 'B'])
})

test('reopening the roster keeps same-input tasks and their different criteria independent', async t => {
  const { flow, completed, prompts } = fixture(t, async call => {
    await call('prepare_trial', { baseline: true, include: [{ groupId: 'optional', caseId: 'b' }] })
    await call('prepare_trial')
    await call('finish', { candidate: 0, reason })
  })
  const run = await completed(flow.start({
    goal, policy: 'specified', trial: 'B', trialId: 'assigned', expected: 'OLD', exact: true, materialGroups: [optional],
  }))
  assert.equal(run.stage, 'unchanged', run.error)
  assert.deepEqual(run.comparisons?.map(row => [row.caseId, row.originalVerdict?.status]),
    [['assigned', 'pass'], ['b', 'fail']])
  assert.deepEqual(prompts, ['B', 'B'])
  const [item] = commissionProgress(run).requirements
  assert.equal(item.caseId, 'assigned')
  assert.equal(item.passed, 1)
  assert.equal(item.failed, 0)
})

test('an explicit fresh measurement bypasses reuse only for the requested new trial', async t => {
  const quote = '请重新运行这道题。'
  let fresh = false
  const { flow, completed, prompts, records } = fixture(t, async call => {
    if (fresh) await call('record_requirements', { measurements: [
      { quote, count: 1, fresh: true, unit: 'inputs', scope: 'specified', side: 'original' },
    ] })
    await call('prepare_trial', { baseline: true })
    await call('finish', { candidate: 0, reason })
  })
  const initial = { goal, trial: 'X', trialId: 'stable', expected: 'OLD', exact: true, trialSide: 'original' as const }
  const parent = await completed(flow.start(initial))
  assert.equal(parent.stage, 'unchanged', parent.error)
  const reused = await completed(flow.start({ ...initial, parentId: parent.id, goal: goal + '另加备注。' }))
  assert.equal(reused.stage, 'unchanged', reused.error)
  assert.equal(prompts.length, 1)
  const [prior] = commissionProgress(reused, undefined, undefined, records).requirements
  assert.equal(prior.executions[0].sourceRunId, parent.id)
  assert.equal(prior.reused, 1)
  fresh = true
  const newTrial = await completed(flow.start({ ...initial, parentId: parent.id, goal: goal + quote }))
  assert.equal(newTrial.stage, 'unchanged', newTrial.error)
  assert.equal(prompts.length, 2)
  const [task, target] = commissionProgress(newTrial, undefined, undefined, records).requirements
  assert.equal(task.executions[0].sourceRunId, newTrial.id)
  assert.partialDeepStrictEqual(target, { missing: 0, reused: 0, fresh: true })
})

test('revising efficiency goals measures only the affected tasks and versions, without a fresh flag', async t => {
  const paired = '任务 A 的平均请求次数至少减少一次。'
  const single = '任务 B 对起始版的每次作答限时一分钟。'
  let revised = false
  const { flow, completed, prompts } = fixture(t, async call => {
    if (revised) await call('record_requirements', { efficiency: [
      { quote: paired, scope: 'cases', caseIds: ['a'], unit: 'inputs', role: 'objective', metric: 'requests',
        comparison: 'paired', statistic: 'mean', window: 'answer', includeFailures: true,
        normalized: { value: '1', unit: 'requests' }, rationale: '比较两版首答。' },
      { quote: single, scope: 'cases', caseIds: ['b'], unit: 'inputs', role: 'objective', metric: 'durationMs',
        comparison: 'selected', side: 'original', statistic: 'each', window: 'answer', includeFailures: true,
        normalized: { value: '60', unit: 'seconds' }, rationale: '只检查起始版。' },
    ] })
    await call('prepare_trial')
    await call('propose_candidate', proposal)
    await call('finish', { candidate: 1, reason })
  })
  const input = {
    goal, policy: 'specified' as const, trial: 'A', trialId: 'a', trialSide: 'both' as const, expected: 'A OK', exact: true,
    materialGroups: [{ id: 'extra', purpose: 'development' as const, cases: [
      { ...check('B'), id: 'b', side: 'both' as const }, { ...check('C'), id: 'c', side: 'both' as const },
    ] }],
  }
  const parent = await completed(flow.start(input))
  assert.equal(parent.stage, 'ready', parent.error)
  assert.deepEqual(prompts.splice(0).sort(), ['A', 'A', 'B', 'B', 'C', 'C'])
  revised = true
  const next = await completed(flow.start({ ...input, parentId: parent.id, goal: goal + paired + single }))
  assert.equal(next.stage, 'ready', next.error)
  assert.deepEqual(prompts.sort(), ['A', 'A', 'B'])
  const efficiency = next.assessment?.efficiency
  assert.partialDeepStrictEqual(efficiency?.find(item => item.metric === 'requests'),
    { status: 'met', pairs: 1, before: 2, after: 1 })
  assert.partialDeepStrictEqual(efficiency?.find(item => item.metric === 'durationMs'),
    { status: 'met', samples: 1, side: 'original' })
  const reused = (id: string) => next.comparisons?.find(row => row.caseId === id)?.reusedExecutions
  assert.equal(reused('b')?.candidate?.sourceRunId, parent.id)
  assert.equal(reused('c')?.original?.sourceRunId, parent.id)
  assert.equal(reused('c')?.candidate?.sourceRunId, parent.id)
})

test('a component comparison preserves commissioned observations, repeats and their interpretation', async t => {
  const quote = '同一输入再答一次，只看答卷。'
  const { flow, completed, prompts, author } = fixture(t, async call => {
    await call('prepare_trial')
    await call('propose_candidate', proposal)
    await call('record_requirements', { measurements: [
      { quote, count: 1, repeats: 1, unit: 'inputs', scope: 'specified', side: 'selected', mode: 'observe' },
    ] })
    await call('finish', { candidate: 1, reason })
  })
  const first = await completed(flow.start({
    goal: goal + quote, policy: 'specified', trial: 'B', trialMode: 'observe', trialRepeats: 1,
  }))
  assert.equal(first.stage, 'ready', first.error)
  prompts.length = 0
  author.length = 0
  const replay = await completed(flow.start({ parentId: first.id, reuseSkill: true, variant: { bare: true } }))
  assert.equal(replay.stage, 'unchanged', replay.error)
  assert.deepEqual(author, [])
  assert.equal(prompts.length, 4)
  const [assigned, count] = commissionProgress(replay).requirements
  assert.partialDeepStrictEqual(assigned, { side: 'both', required: 4, answered: 4, observed: 4, passed: 0, missing: 0 })
  assert.partialDeepStrictEqual(count, { quote, required: 2, observed: 2, passed: 0, missing: 0 })
})

test('installing a candidate does not create an unrequested business test or an adoption claim', async t => {
  const { flow, completed, prompts, reviews } = fixture(t, async call => {
    await call('propose_candidate', proposal)
    await call('finish', { candidate: 1, reason: '只交付可安装的模板，业务表现未核实。' })
  })
  const run = await completed(flow.start({ goal: '准备一个可安装的格式模板' }))
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.delivery?.install, 'pass')
  assert.equal(run.delivery?.smoke, undefined)
  assert.notEqual(run.assessment?.fulfillment, 'met')
  assert.deepEqual(prompts, [])
  assert.deepEqual(reviews, [])
})

test('an independent review alone can inspect a fixed package without dispatching any public trial', async t => {
  const { flow, completed, prompts, reviews, author } = fixture(t, async call => {
    await call('propose_candidate', proposal)
    await call('finish', { candidate: 1, reason })
  })
  const first = await completed(flow.start({ goal, policy: 'specified' }))
  assert.equal(first.stage, 'ready', first.error)
  assert.throws(() => flow.start({
    goal, parentId: first.id, reuseSkill: true, variant: { bare: true },
  }), /缺少可复测/)
  author.length = 0
  const fixed = await completed(flow.start({
    goal, parentId: first.id, reuseSkill: true, policy: 'independent', deliveryReview: true,
  }))
  assert.equal(fixed.stage, 'ready', fixed.error)
  assert.equal(fixed.acceptance?.status, 'completed')
  assert.ok(reviews.includes('review'))
  assert.deepEqual(author, [])
  assert.deepEqual(prompts, [])
  assert.equal(fixed.delivery?.install, 'pass')
})

test('a fixed trial asks only the requested version unless the user chooses a comparison', async t => {
  const { flow, completed, prompts, author } = fixture(t, async call => {
    await call('propose_candidate', proposal)
    await call('finish', { candidate: 1, reason })
  })
  const first = await completed(flow.start({ goal, policy: 'specified' }))
  assert.equal(first.stage, 'ready', first.error)
  const fixed = { parentId: first.id, policy: 'trial' as const, reuseSkill: true }
  author.length = 0
  const one = await completed(flow.start({ ...fixed, trial: 'sample' }))
  assert.equal(one.stage, 'ready', one.error)
  assert.deepEqual(prompts, ['sample'])
  assert.equal(one.comparisons?.[0].original, undefined)
  assert.ok(one.comparisons?.[0].candidate)
  const pair = await completed(flow.start({ ...fixed, trial: 'another', baselineId: null }))
  assert.equal(pair.stage, 'ready', pair.error)
  assert.deepEqual(prompts, ['sample', 'another', 'another'])
  assert.ok(pair.comparisons?.[0].original && pair.comparisons[0].candidate)
  assert.deepEqual(author, [])
})

test('an empty public roster survives an interruption immediately after locking a real target', async t => {
  let id: string
  let pause: Promise<Run>
  const { flow, completed, prompts, author, installs } = fixture(t, async call => {
    await call('propose_candidate', proposal)
    await call('finish', { candidate: 1, reason })
    pause = flow.pause(id)
  })
  id = flow.start({ goal, policy: 'specified' }).id
  const paused = await completed({ id })
  assert.equal(paused.stage, 'paused', paused.error)
  assert.equal((await pause!).phase, 'evaluation')
  assert.equal(paused.selectedAttempt, 1)
  assert.deepEqual(paused.comparisons, [])
  assert.deepEqual(prompts, [])
  assert.deepEqual(installs, [])
  const run = await completed(flow.resume(id))
  assert.equal(run.stage, 'ready', run.error)
  assert.deepEqual(author, ['propose_candidate', 'finish'])
  assert.deepEqual(prompts, [])
  assert.deepEqual(run.comparisons, [])
  assert.equal(run.delivery?.install, 'pass')
  assert.equal(run.assessment?.fulfillment, 'notAssessed')
})

test('a voluntary diagnostic can be the first and only public example without becoming a requested test', async t => {
  const { flow, completed, prompts } = fixture(t, async call => {
    await call('add_probe', { ...check('D'), purpose: '试算一个编号。' })
    await call('propose_candidate', proposal)
    await call('finish', { candidate: 1, reason })
  })
  const run = await completed(flow.start({
    goal, policy: 'specified', trial: 'optional', trialMandatory: false,
    fileTask: { inputs: { 'input.bin': 'YQ==' }, encodings: { 'input.bin': 'base64' }, outputs: {} },
  }))
  assert.equal(run.stage, 'ready', run.error)
  assert.deepEqual(prompts, ['D', 'D'])
  assert.equal(run.comparisons?.[0].check.fileTask, undefined)
  assert.notEqual(run.comparisons?.[0].caseId, run.trialId)
  assert.equal(run.assessment?.fulfillment, 'notAssessed')
})

test('a trial still requires an answer and remains an observation after independent review', async t => {
  const { flow, completed, reviews } = fixture(t, async call => {
    await call('propose_candidate', proposal)
    await call('finish', { candidate: 1, reason }, true)
    await call('prepare_trial')
    await call('check_candidate', { candidate: 1 })
    await call('finish', { candidate: 1, reason })
  })
  const run = await completed(flow.start({ goal, policy: 'trial', trial: 'A', deliveryReview: true }))
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.comparisons?.[0].candidate?.output, 'A OK')
  assert.ok(reviews.includes('review'))
  assert.equal(run.acceptance?.status, 'completed')
  assert.equal(run.assessment?.fulfillment, 'notAssessed')
  assert.equal(run.trialMode, 'observe')
  assert.equal(run.assessment?.observations?.selected.first.unverified, 0)
})
