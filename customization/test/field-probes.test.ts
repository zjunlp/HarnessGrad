import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Answer, Check, Comparison, FileTask, Run } from '../contract.ts'
import type { Runner } from '../src/acceptance-contract.ts'
import { addConditions, workspace } from '../src/acceptance-evidence.ts'
import { acceptanceResources } from '../src/acceptance-resources.ts'
import { isUngradedTrial } from '../src/assessment-score.ts'
import { grade } from '../src/checks.ts'
import { designTool } from '../src/designer.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from '../src/evaluation/engine.ts'
import { scoringFileReferences, ScoringReferenceIssue } from '../src/evaluation/file-references.ts'
import { bindScoring, controlMethods, readScoring } from '../src/evaluation/plan.ts'
import { probes } from '../src/field/probes.ts'
import { publicFiles, visibleFiles } from '../src/file-task.ts'
import { type DecisionInput, SubmissionIssue } from '../src/planner.ts'
import { Records } from '../src/records.ts'
import { acceptedProbe } from '../src/field/probe-target.ts'
import { repeatTargets } from '../src/repeat-plan.ts'
import { createTask, reviewTask } from '../src/task-review.ts'
import { replayable, trials } from '../src/trials.ts'

const unavailable = async () => assert.fail('unexpected model or network call')
const manual = { purpose: '保留换行', prompt: '取编号 0192。', match: 'exact', expected: '0192\r\n' }

// Real task preparation and grading, with synthetic decision submissions and
// an in-process answer adapter. No external model, browser or services.
function setup(t: TestContext, fileTask?: FileTask, candidate = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'field-probe-'))
  const records = new Records(join(dir, 'records.sqlite'))
  t.after(() => {
    records.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const first: Check = {
    inputSource: 'user', label: '公开', purpose: '样例', prompt: '取编号 012。', expected: '012', match: 'exact', fileTask,
  }
  const run: Run = {
    id: 'local', title: 'test', createdAt: 0, updatedAt: 0, phase: 'evaluation', stage: 'validating',
    deliveryReview: true, mode: 'offline', planner: 'fixture', actor: 'fixture', harnessVersion: '1', activities: [],
    selectedAttempt: candidate, goal: '保留前导零，输出逐字一致。', reference: '独立核对资料\nprivate-reference',
    trial: first.prompt, fileTask,
    comparisons: [{ kind: 'development', source: 'user', check: first }],
  }
  const space = workspace(run)
  const decisions: DecisionInput[] = []
  const logs: string[] = []
  const log = (message: string) => { logs.push(message) }
  const request = { signal: t.signal, model: { model: 'fixture', apiKey: 'offline-private-key', baseUrl: '' } }
  const replies: Record<string, () => Record<string, unknown>> = {
    submit_input: () => ({ prompt: '取编号 10。' }),
    submit_task: () => ({ check: { label: '派生', purpose: '位数', expected: '10', match: 'exact' } }),
    submit_task_review: () => ({ issues: [], literalBasis: '输出逐字一致' }),
    submit_file_review: () => ({ issues: [] }),
  }
  const decide = async (input: DecisionInput) => {
    decisions.push(input)
    return replies[input.tool.name]()
  }
  const tasks = trials(run, undefined, records, {
    actors: {}, designTool, session: unavailable, acceptanceSession: unavailable, designChecks: unavailable, grade: unavailable,
    reviewTask: args => reviewTask(args, decide),
    createTask: args => createTask(args, decide),
  }, request, log)
  const answered: string[] = []
  const candidateAnswer: Answer = { output: manual.expected, durationMs: 1, skillRead: null }
  const grading: GradingContext = { ...request, grade: input => grade(input, unavailable) }
  const runner: Runner = {
    checkIndependent: tasks.checkIndependent, grading,
    async execute(row) {
      assert.ok(run.comparisons?.includes(row))
      async function measure(c: Comparison, side: 'candidate' | 'original') {
        const key = side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'
        if (c[key]) return
        answered.push(side)
        await prepareGrading(c, grading)
        c[side] = side === 'candidate' ? structuredClone(candidateAnswer) : { ...candidateAnswer, output: '192' }
        ;[c[key]] = await evaluateAnswers(c, [side], grading)
      }
      if (!candidate || !row.candidateOnly) await measure(row, 'original')
      if (candidate) await measure(row, 'candidate')
      const { total: count, pairs } = repeatTargets(row)
      for (let i = 0; i < count; i++) {
        const { check, kind, source, review, grading } = row
        const repeat = (row.repetitions ??= [])[i] ??= { check, kind, source, review, grading }
        if (i < pairs) await measure(repeat, 'original')
        await measure(repeat, candidate ? 'candidate' : 'original')
      }
    },
  }
  const call = async (args: Record<string, unknown>, name = 'run_probe') =>
    await probes(run, runner, log).find(tool => tool.name === name)!.execute(args) as Record<string, unknown>
  return { run, runner, space, call, decisions, answered, replies, logs, candidateAnswer, tasks, records }
}

test('primary and additional user cases preserve the task when delegation is needed, or stay ungraded in preview', async t => {
  const files: FileTask = {
    inputs: { 'input.txt': '0192' }, outputs: {}, deliverables: ['report.txt', 'log.txt'],
    presenceOnly: ['log.txt'], reply: 'optional', actorView: 'daily',
  }
  const { run, tasks, decisions, replies } = setup(t, files)
  const attachment: FileTask = { inputs: { 'code.txt': '0042' }, outputs: {} }
  run.developmentCases = [{ id: 'extra', groupId: 'development-inputs', case: { prompt: '复述编号', fileTask: attachment } }]
  run.trialMode = run.developmentCases[0].case.mode = 'observe'
  const preview = await tasks.trial()
  const included = new Set(run.developmentCases)
  const [extra] = await tasks.developmentExtras(included)
  assert.deepEqual([preview.sample?.scored, extra.sample?.scored], [false, false])
  assert.deepEqual(extra.check.fileTask, attachment)
  assert.equal(replayable(preview), undefined)
  assert.equal(replayable(extra), undefined)
  assert.ok(isUngradedTrial(preview))
  assert.equal(decisions.length, 0)

  run.trialMode = run.developmentCases[0].case.mode = 'grade'
  replies.submit_file_outputs = () => ({ outputs: { 'report.txt': '0192' } })
  const main = await tasks.trial()
  assert.equal(main.sample?.delegated, true)
  assert.equal(main.check.prompt, run.trial)
  assert.deepEqual(main.check.fileTask, { ...files, outputs: { 'report.txt': '0192' } })
  assert.deepEqual(run.fileTask?.outputs, {})
  assert.match(String(run.criteria), /仅核对是否交付 log.txt/)
  replies.submit_file_outputs = () => ({ expected: '0042', match: 'exact' })
  const [graded] = await tasks.developmentExtras(included)
  assert.equal(graded.sample?.delegated, true)
  assert.equal(isUngradedTrial(graded), false)
  assert.ok(replayable(graded))
  assert.deepEqual(graded.check.fileTask?.inputs, attachment.inputs)
  assert.equal(graded.check.scoring?.criteria[0]?.kind, 'text')
  assert.deepEqual(decisions.map(item => item.tool.name), ['submit_file_outputs', 'submit_file_outputs'])

  run.fileTask = { ...files, presenceOnly: files.deliverables }
  const inventory = await tasks.trial()
  assert.equal(inventory.sample?.delegated, undefined)
  assert.deepEqual(run.criteria, ['仅核对是否交付 report.txt、log.txt'])
  assert.equal(decisions.length, 2)
})

test('pure text probes reject optional replies before execution, while attachments support them', async t => {
  const { run, call, answered, decisions, candidateAnswer } = setup(t)
  const request = { prompt: '确认结果', expected: 'ok', exact: true, reply: 'optional' }
  assert.match(String((await call(request)).error), /reply=optional/)
  assert.match(String((await call({ prompt: request.prompt, fileTask: { reply: 'optional' }, observeOnly: true })).error), /reply=optional/)
  assert.deepEqual(answered, [])
  assert.deepEqual(decisions, [])
  candidateAnswer.output = ''
  const result = await call({ ...request, inputs: { 'input.txt': '说明' } })
  assert.partialDeepStrictEqual(result, { scope: { reply: 'optional' } })
  const row = run.comparisons![Number(result.comparison) - 1]
  assert.equal(row.candidateVerdict?.findings?.find(f => f.id === 'Q1')?.outcome, 'not_applicable')
})

test('file probes bind reply and presence scope consistently across envelopes, batches and retries', async t => {
  const { run, call, answered, decisions, candidateAnswer } = setup(t)
  const outputs = { 'report.txt': '' }
  const deliverables = ['report.txt', 'log.txt']
  const presenceOnly = ['log.txt']
  const fileTask = { outputs, deliverables, presenceOnly, reply: 'optional' }
  const request = { prompt: '交付空报告和日志。', expected: '已完成', exact: true }
  candidateAnswer.output = ''
  candidateAnswer.artifacts = { ...outputs, 'log.txt': 'log' }

  assert.match(String((await call({ ...request, outputs, deliverables })).error), /reply/)
  assert.match(String((await call({ ...request, fileTask, outputs })).error), /outputs/)
  assert.match(String((await call({ ...request, ...fileTask, presenceOnly: ['report.txt'] })).error), /presenceOnly/)
  assert.deepEqual(answered, [])
  const first = await call({ ...request, fileTask })
  assert.partialDeepStrictEqual(first, {
    candidate: 'pass', scope: { mode: 'direct', reply: 'optional', deliverables, presenceOnly, unchecked: [] },
  })
  assert.equal(run.comparisons![1].candidateVerdict?.findings?.find(item => item.id === 'Q1')?.outcome, 'not_applicable')
  assert.deepEqual(await call({ ...request, ...fileTask }), first)
  assert.match(String((await call({ ...request, ...fileTask, presenceOnly: [] })).error), /presenceOnly/)
  assert.deepEqual(answered, ['candidate'])

  const batch = await call({ cases: [
    { ...request, prompt: '另交一份报告且回答。', ...fileTask, reply: 'required' },
    { prompt: '另交一份报告和日志。', fileTask: { deliverables, outputs } },
    { prompt: '只核对两份文件是否齐全。', deliverables, presenceOnly: deliverables },
  ] })
  assert.partialDeepStrictEqual(batch, {
    completed: 3, results: [
      { candidate: 'fail', scope: { reply: 'required' } },
      { candidate: 'uncertain', scope: { unchecked: ['log.txt'] } },
      { candidate: 'pass', scope: { presenceOnly: deliverables, unchecked: [] } },
    ],
  })
  assert.equal(answered.length, 4)
  assert.deepEqual(decisions, [])
})

test('condition association alone does not bind a direct proof, and other criteria stay active', async t => {
  const { run, call, space, candidateAnswer } = setup(t)
  addConditions(run, space, [{
    requirement: run.goal, scope: 'required', kind: 'behavior', description: '保留前导零', method: '比对正文',
  }])
  const conditionIds = ['C1']
  const associated = await call({ ...manual, conditionIds })
  assert.deepEqual(associated.boundConditionIds, [])
  const result = await call({
    prompt: '取编号 051。', conditionIds, scoring: { criteria: [
      { id: 'digits', kind: 'text', expected: candidateAnswer.output, requirement: 'C1' },
      { id: 'layout', kind: 'text', expected: '051', requirement: '检查额外排版要求' },
    ] },
  })
  assert.partialDeepStrictEqual(result, { candidate: 'fail', boundConditionIds: conditionIds })
  assert.equal(run.comparisons![2].candidateVerdict?.findings?.find(f => f.id === 'digits')?.status, 'pass')
})

test('delegated criteria are sealed together with the submitted provenance', async t => {
  const { call, run, replies, candidateAnswer } = setup(t)
  replies.submit_task = () => ({ check: {
    label: '派生', purpose: '保留换行',
    scoring: { criteria: [{ id: 'digits', kind: 'text', requirement: '编号', expected: candidateAnswer.output }] },
  } })
  const request = { purpose: '补测', prompt: '保留编号和换行。', provenance: { source: 'agent' }, doubts: ['格式'] }
  const result = await call(request)
  assert.equal(result.candidate, 'pass', String(result.error))
  assert.partialDeepStrictEqual(run.comparisons![1].check, { provenance: request.provenance, doubts: request.doubts })
})

test('one new probe survives parallel retries and adds only the missing baseline or cumulative repeats', async t => {
  const { run, call, space, decisions, answered, logs } = setup(t)
  assert.deepEqual(space.conditions, [])
  const [first, again] = await Promise.all([call(manual), call(manual)])
  assert.deepEqual(first, again)
  assert.partialDeepStrictEqual(first, { comparison: 2, source: 'exploration', candidate: 'pass', original: 'unmeasured' })
  // Direct authoring runs with zero forced multi-model reviewTask / crossCheck calls.
  assert.deepEqual(decisions, [])
  assert.equal(run.comparisons![1].check.expected, '0192\r\n')
  assert.deepEqual(answered, ['candidate'])
  run.acceptance = structuredClone(run.acceptance)
  run.comparisons = structuredClone(run.comparisons)
  const paired = await call({ comparison: 2 }, 'compare_probe')
  assert.partialDeepStrictEqual(paired, { comparison: 2, original: 'fail', candidate: 'pass' })
  assert.deepEqual(await call({ ...manual, baseline: true }), paired)
  assert.deepEqual(answered, ['candidate', 'original'])
  const args = { comparison: 2, total: 1, reason: '观察换行波动' }
  assert.ok((await call({ ...args, reason: '  ' }, 'repeat_probe')).error)
  assert.deepEqual((await call(args, 'repeat_probe')).repeats, ['pass'])
  assert.deepEqual((await call(args, 'repeat_probe')).repeats, ['pass'])
  assert.deepEqual((await call({ ...args, total: 2 }, 'repeat_probe')).repeats, ['pass', 'pass'])
  assert.ok((await call(args, 'repeat_probe')).error)
  assert.deepEqual(answered, ['candidate', 'original', 'candidate', 'candidate'])
  assert.equal(run.comparisons?.length, 2)
  assert.equal(decisions.length, 0)
  assert.doesNotMatch(JSON.stringify([first, paired, logs]), /0192|private-|观察换行波动/)
})

test('the engine can design the input, resume an interrupted derivation or derive a hand-written prompt', async t => {
  const { call, run, decisions, replies, candidateAnswer, space } = setup(t)
  space.field = {}
  const task = replies.submit_task
  replies.submit_task = () => { throw new SubmissionIssue('推导中断') }
  const args = { purpose: '两位数', baseline: true }
  assert.ok((await call(args)).error)
  assert.equal(run.comparisons!.length, 1)
  replies.submit_task = task
  candidateAnswer.output = '10'
  assert.partialDeepStrictEqual(await call({ ...args, fileTask: { outputs: {} } }), { comparison: 2, original: 'fail', candidate: 'pass', scope: { mode: 'delegated' } })
  assert.deepEqual(decisions.map(r => r.tool.name), ['submit_input', 'submit_task', 'submit_task'])
  assert.doesNotMatch(JSON.stringify(decisions[0].context), /private-|expected/)
  assert.partialDeepStrictEqual(await call({ purpose: '新输入', prompt: '查编号 10。', baseline: false }),
    { comparison: 3, original: 'unmeasured' })
  assert.equal(decisions.filter(d => d.tool.name === 'submit_input').length, 1)
  assert.equal(run.comparisons!.at(-1)?.check.prompt, '查编号 10。')
})

test('a directly authored probe allows a baseline and a repeat without creating model review calls', async t => {
  const { run, tasks, call, answered, runner, decisions } = setup(t, undefined, 1)
  const row = await tasks.directProbe({
    prompt: manual.prompt,
    expected: manual.expected,
    exact: true,
    purpose: manual.purpose,
    kind: 'validation',
    source: 'agent',
    candidateOnly: true,
    prior: [run.comparisons![0].check],
  })
  run.comparisons!.push(row)
  await runner.execute(row)
  assert.deepEqual(answered, ['candidate'])
  assert.partialDeepStrictEqual(await call({ comparison: 2 }, 'compare_probe'),
    { comparison: 2, candidate: 'pass', original: 'fail' })
  const repeat = { comparison: 2, total: 1, reason: '末尾换行' }
  assert.deepEqual((await call(repeat, 'repeat_probe')).repeats, ['pass'])
  assert.deepEqual(decisions, [])
  assert.deepEqual(answered, ['candidate', 'original', 'candidate'])
})

test('direct authoring honors exact and rubric matching and checks both file references and required replies', async t => {
  const { call, run, runner, candidateAnswer } = setup(t)
  assert.equal((await call(manual)).candidate, 'pass')
  assert.equal(run.comparisons![1].check.match, 'exact')
  const targets: string[] = []
  runner.grading!.grade = async input => {
    assert.equal(input.check.match, 'rubric')
    targets.push(input.target?.kind ?? 'text')
    return [{ status: 'fail', reason: '未按约定说明结果。' }]
  }
  assert.equal((await call({ ...manual, prompt: '取编号 0193。', match: 'rubric' })).candidate, 'fail')
  const outputs = { 'data.csv': 'id\n01\n' }
  candidateAnswer.artifacts = outputs
  const result = await call({
    purpose: '正文与附件', prompt: '交付清单并说明结果。', inputs: {}, outputs, expected: '说明差异', reply: 'required',
  })
  assert.partialDeepStrictEqual(result, { comparison: 4, candidate: 'fail' })
  assert.deepEqual(targets, ['text', 'reply'])
  const findings = run.comparisons![3].candidateVerdict?.findings
  assert.equal(findings?.find(f => f.id === '@file:data.csv')?.status, 'pass')
  assert.equal(findings?.find(f => f.id === 'Q1')?.status, 'fail')
})

test('reference files remain private and the built-in grading applies the declared file tolerance', async t => {
  const fileTask: FileTask = {
    inputs: { 'data.csv': 'id,n\n01,1\n', 'rate.txt': '3' },
    outputs: { 'out.json': '{"price":3}', 'note.txt': '旧值' },
    evaluators: { 'out.json': { kind: 'json', absoluteTolerance: 0.1 } },
  }
  const { run, call, candidateAnswer, space, replies } = setup(t, fileTask)
  run.goal = 'out.json 按 JSON 比较，绝对容差为 0.1。其他文件逐字一致。'
  replies.submit_file_review = () => ({ issues: [] })
  const inputs = { 'data.csv': 'id,n\n02,4\r\n', 'rate.txt': '2' }
  const outputs = { 'out.json': '{"price":8}', 'note.txt': ' 新值\n' }
  candidateAnswer.artifacts = { 'out.json': '{"price":8.01}', 'note.txt': '漏掉空格' }
  const args = { purpose: '多文件核对', prompt: '汇总价格。', inputs, outputs, evaluators: fileTask.evaluators }
  assert.partialDeepStrictEqual(await call(args), { comparison: 2, candidate: 'fail' })
  const row = run.comparisons![1]
  assert.deepEqual(publicFiles(row.check), { inputs, outputs: Object.keys(outputs) })
  assert.deepEqual(row.check.fileTask?.outputs, outputs)
  assert.deepEqual(row.check.fileTask?.evaluators, fileTask.evaluators)
  assert.equal(row.candidateVerdict?.findings?.find(f => f.id === '@file:out.json')?.status, 'pass')
  assert.equal(row.candidateVerdict?.findings?.find(f => f.id === '@file:note.txt')?.status, 'fail')
  assert.equal(space.resources, undefined)
  assert.ok((await call({ ...args, inputs: { '../unsafe': 'x' } })).error)
  assert.ok((await call({ ...args, purpose: '重标', outputs: { ...outputs, 'note.txt': '其他' } })).error)
  assert.equal(run.comparisons?.length, 2)
})

test('a daily probe records earlier project use of the entire file set without skipping grading', async t => {
  const outputs = { 'result.txt': '012' }
  const { run, call, records, candidateAnswer } = setup(t, { inputs: { 'template.txt': 'guide', 'input.csv': '012' }, outputs })
  records.put({ ...run, id: 'prior', projectId: run.id, trial: 'Earlier request',
    fileTask: { inputs: { 'old.csv': '0192', 'template.txt': 'guide' }, outputs: { 'result.txt': '0192' } } })
  run.dailyRequest = '提取编号。'
  const probe = { purpose: '核对编号', prompt: run.dailyRequest }
  for (const [id, prior] of [['0192', 'development'], ['0203', undefined]] as const) {
    candidateAnswer.artifacts = { 'result.txt': id }
    const result = await call({ ...probe, outputs: candidateAnswer.artifacts, inputs: { 'template.txt': 'guide', 'input.csv': id } })
    assert.equal(result.candidate, 'pass', String(result.error))
    assert.equal(run.comparisons!.at(-1)?.priorFileUse, prior)
    assert.deepEqual(run.comparisons!.at(-1)?.priorInputUse, {
      'template.txt': 'development', ...(prior && { 'input.csv': prior }),
    })
  }
})

test('a restricted browser trial cannot become a direct request or lose a user constraint', async t => {
  const browser = { title: '库存' }
  const get = { method: 'GET', path: '/stock', response: '13', label: '查库存' } as const
  const service = { browser, routes: [{ ...get, response: '10', expect: 'required' as const }] }
  const { run, call, answered, replies } = setup(t, { inputs: {}, outputs: {}, service })
  run.goal = '每次必须通过网页查库存。'
  replies.submit_file_review = () => ({ issues: [] })
  const args = { purpose: '查询不同仓库', prompt: '查看库存', inputs: {}, outputs: {}, deliverables: [], reply: 'optional' }
  assert.ok((await call(args)).error)
  assert.ok((await call({ ...args, service: { routes: [{ ...get, label: undefined }] } })).error)
  assert.ok((await call({ ...args, service: { browser, routes: [{ ...get, path: 'https://example.invalid' }] } })).error)
  const result = await call({ ...args, service: { browser, routes: [{ ...get, expect: 'required' }] } })
  assert.partialDeepStrictEqual(result, { comparison: 2, candidate: 'uncertain' })
  const row = run.comparisons![1]
  assert.deepEqual(visibleFiles(publicFiles(row.check)), { inputs: {}, outputs: [], reply: 'optional', browser: { controls: 1 } })
  assert.equal(row.check.fileTask?.service?.routes[0].expect, 'required')
  assert.equal(row.candidateVerdict?.findings?.find(f => f.id === '@service')?.status, 'uncertain')
  assert.deepEqual(answered, ['candidate'])
})

test('reject credentials and malformed probe fields without leaking secrets', async t => {
  const { run, call, answered, decisions } = setup(t)
  for (const patch of [
    { prompt: 'Authorization: Bearer sk-secret-token' },
    { purpose: 'offline-private-key' }, { environment: 'outside' }, { candidateOnly: false },
    { inputFiles: ['private'] }, { review: { status: 'accept' } },
  ]) {
    const result = await call({ ...manual, ...patch })
    assert.ok(result.error)
    assert.doesNotMatch(JSON.stringify(result), /sk-secret-token|offline-private-key/)
  }
  assert.equal(decisions.length, 0)
  assert.equal(run.comparisons?.length, 1)
  assert.deepEqual(answered, [])
})

test('unaccepted, stale and sealed submissions never dispatch an answer', async t => {
  const { run, runner, answered, call, space } = setup(t)
  const original = runner.checkIndependent!
  runner.checkIndependent = async args => {
    const row = await original(args)
    row.review = { status: 'revise', reason: '未通过' }
    return row
  }
  assert.ok((await call(manual)).error)
  runner.checkIndependent = async args => {
    const row = await original(args)
    space.status = 'completed'
    return row
  }
  assert.ok((await call(manual)).error)
  assert.equal(run.comparisons?.length, 1)
  space.status = 'running'
  runner.checkIndependent = original
  assert.equal((await call(manual)).comparison, 2)
  run.selectedAttempt = 2
  assert.ok((await call({ purpose: '另一输入' })).error)
  assert.deepEqual(answered, ['candidate'])
})

test('an interruption after registration keeps the reviewed probe for recovery', async t => {
  const { run, runner, call, decisions, answered } = setup(t, undefined, 0)
  const execute = runner.execute
  runner.execute = async () => { throw new Error('offline interruption') }
  await assert.rejects(call(manual), /offline interruption/)
  assert.equal(run.comparisons?.length, 2)
  const recovered = structuredClone(run)
  const interrupted = recovered.comparisons![1]
  assert.ok(acceptedProbe(recovered, interrupted))
  // A case locator alone must never authorize recovery.
  delete interrupted.sample!.committedAt
  interrupted.source = 'history'
  interrupted.observeOnly = true
  assert.equal(acceptedProbe(recovered, interrupted), false)
  interrupted.executionIds = { original: 'unverified' }
  assert.equal(acceptedProbe(recovered, interrupted), false)
  runner.execute = execute
  assert.partialDeepStrictEqual(await call(manual), { comparison: 2, selected: 'original', original: 'fail' })
  assert.ok((await call({ comparison: 2 }, 'compare_probe')).error)
  assert.equal(decisions.length, 0)
  assert.deepEqual(answered, ['original'])
})

test('observeOnly requires a new synthetic input without an oracle, protected material or alternate environment', async t => {
  const { run, call, decisions, answered } = setup(t)
  const probe = { purpose: 'Check ambiguity', prompt: 'Choose red or blue.', observeOnly: true }
  for (const patch of [
    { observeOnly: 'true' }, { prompt: undefined }, { expected: 'choice' }, { outputs: { 'report.txt': '' } }, { match: 'exact' },
    { fileTask: { deliverables: ['report.txt'], presenceOnly: ['report.txt'] } },
    { outputs: null }, { outputs: [] }, { evaluators: [] }, { service: {} }, { expected: 4 },
    { prompt: run.trial }, { inputs: { 'AGENTS.md': 'rules' } },
    { inputs: { 'data': 'x' }, deliverables: ['../out'] },
    { inputs: {}, service: { routes: [{ method: 'GET', path: '/stock', response: 'ok', expect: 'required' }] } },
    { prompt: 'Read Authorization: Bearer sk-secret-token' },
  ]) {
    const result = await call({ ...probe, ...patch })
    assert.ok(result.error, JSON.stringify(patch))
    assert.doesNotMatch(JSON.stringify(result), /private-|sk-secret-token/)
  }
  assert.ok((await call({ ...probe, fileTask: { environment: 'changed' } })).error)
  assert.equal(run.acceptance!.cases.length, 0)
  assert.equal(decisions.length, 0)
  assert.deepEqual(answered, [])
  assert.equal(run.comparisons!.length, 1)
})

test('an observation preserves a daily collection contract and needs a real receipt to claim measurement', async t => {
  const { run, call, runner, decisions } = setup(t, {
    inputs: { 'id.txt': 'public example' }, outputs: { 'report.txt': 'private sample' }, reply: 'required',
  })
  const prompt = run.dailyRequest = 'Summarize this.'
  const input = { prompt, purpose: 'Observe a variant', inputs: { 'id.txt': 'new sample' },
    deliverables: ['report.txt'], reply: 'required', observeOnly: true }
  let dispatches = 0
  runner.execute = async row => {
    dispatches++
    assert.equal(row.observeOnly, true)
    const actor = publicFiles(row.check)
    assert.deepEqual(actor?.outputs, ['report.txt'])
    assert.deepEqual(visibleFiles(actor), { actorView: 'daily', inputs: input.inputs, outputs: [] })
    assert.deepEqual(row.check.fileTask?.outputs, {})
    row.candidate = { durationMs: 1, output: 'no receipt', skillRead: true }
    row.candidateVerdict = { status: 'uncertain', ungraded: true, reason: 'no receipt' }
  }
  const result = await Promise.all([call(input), call({ ...input, purpose: 'New reason', outputs: {}, outputFileIds: [] })])
  assert.partialDeepStrictEqual(result[0], { scope: { mode: 'observe', reply: 'required', methods: [] } })
  assert.deepEqual(result[0], result[1])
  assert.equal(result[0].candidate, 'unmeasured')
  assert.equal(dispatches, 1)
  assert.equal(decisions.length, 0)
  assert.ok((await call({ ...input, deliverables: ['changed.txt'] })).error)
  run.selectedAttempt = 2
  assert.ok((await call(input)).error)
  assert.equal(dispatches, 1)
})

test('run_probe resolves workspace file IDs, native JSON scoring references, explicit file rules and scoring errors', async t => {
  const outputs = {
    'events.csv': 'site,index\nPRIVATE15,2',
    'stations.csv': 'site,count\nPRIVATE15,15',
  }
  const fileTask: FileTask = {
    inputs: { 'wind.csv': 'site,index\nPUBLIC75,0' },
    outputs: { 'events.csv': 'site,index\nPUBLIC75,0', 'stations.csv': 'site,count\nPUBLIC75,75' },
    evaluators: {
      'events.csv': { kind: 'csv', key: 'site' },
      'stations.csv': { kind: 'csv', absoluteTolerance: 0.1 },
    },
  }
  const { run, space, call, candidateAnswer, answered, replies } = setup(t, fileTask)
  run.goal = '交付两张按站号排序的表。events.csv 以 site 为主键，stations.csv 绝对容差 0.1。'
  addConditions(run, space, [
    { scope: 'required', kind: 'behavior', requirement: '交付两张按站号排序的表', method: '按字段比较', description: '站号排序' },
  ])
  replies.submit_file_review = () => ({ issues: [] })

  const resources = acceptanceResources({
    run, space, request: { signal: t.signal, model: { model: 'fixture', apiKey: 'offline-private-key', baseUrl: '' } }, log() {},
  })
  t.after(() => resources.close())
  const saveFile = async (name: string, content: string) =>
    ((await resources.tools.find(tool => tool.name === 'save_evaluation_file')!.execute({ name, content })) as { file: { id: string } }).file.id
  const windId = await saveFile('wind.csv', 'site,index\nPRIVATE15,0')
  const eventId = await saveFile('events.csv', outputs['events.csv'])
  const stationId = await saveFile('stations.csv', outputs['stations.csv'])
  const originalFileTask = structuredClone(run.fileTask)

  const criteria = Object.entries(outputs).map(([path, expected], i) => ({
    id: 'Q' + i, requirement: 'C1', kind: 'csv', path, expected,
  }))
  const base = {
    purpose: '不同站点', prompt: '生成两表', conditionIds: ['C1'],
    inputFileIds: [windId], outputFileIds: [eventId, stationId], deliverables: Object.keys(outputs), evaluators: fileTask.evaluators,
    scoring: { criteria },
  }

  // Malformed kind, duplicate criterion IDs, conflicting tolerance, unknown file IDs and bad controls fail before dispatch.
  const badKind = structuredClone(base)
  badKind.scoring.criteria[0].kind = 'cvs'
  assert.ok((await call(badKind)).error)
  const dup = structuredClone(base)
  dup.scoring.criteria.push({ ...criteria[1] })
  assert.ok((await call(dup)).error)
  const conflictTolerance = structuredClone(base)
  Object.assign(conflictTolerance.scoring.criteria[1], { absoluteTolerance: 5 })
  assert.match(String((await call(conflictTolerance)).error), /stations\.csv/)
  assert.ok((await call({ ...base, inputFileIds: ['unknown'] })).error)
  assert.ok((await call({ ...base, outputFileIds: ['unknown'] })).error)
  assert.ok((await call({ ...base, expectedFileId: 'unknown' })).error)
  const badControl = {
    ...structuredClone(base),
    scoring: { criteria: structuredClone(criteria), tests: [{ name: 'wrong', artifacts: outputs, expected: { Q0: 'fail' } }] },
  }
  assert.ok((await call(badControl)).error)
  assert.deepEqual(answered, [])

  // Declared file rules + workspace file IDs + scoring inherit key/tolerance without mutating run.fileTask.
  candidateAnswer.artifacts = outputs
  const ok = await call(structuredClone(base))
  assert.equal(ok.candidate, 'pass', String(ok.error))
  const saved = run.comparisons![1].check
  assert.deepEqual(saved.fileTask?.inputs, { 'wind.csv': 'site,index\nPRIVATE15,0' })
  assert.deepEqual(saved.fileTask?.outputs, outputs)
  assert.equal(saved.scoring?.criteria[0].key, 'site')
  assert.equal(saved.scoring?.criteria[1].absoluteTolerance, 0.1)
  assert.deepEqual(run.fileTask, originalFileTask)

  // Resubmitting the same input with changed scoring is rejected instead of silently ignored.
  const changed = structuredClone(base)
  changed.scoring.criteria[0].expected += '\n'
  assert.match(String((await call(changed)).error), /scoring/)

  // JSON array source strings supply inherited file references without mutating the submitted plan.
  const jsonPaths = ['picks.json', 'exceptions.json']
  const jsonFileTask: FileTask = {
    inputs: {}, outputs: {}, deliverables: jsonPaths,
    evaluators: { 'picks.json': { kind: 'json' }, 'exceptions.json': { kind: 'json' } },
  }
  const rawJsonScoring = {
    criteria: jsonPaths.map((path, i) => ({
      id: 'R' + i, kind: 'json', requirement: 'C1', path, expected: i ? '[]' : '[{"code":"01","value":4}]',
    })),
  }
  const rawSnapshot = structuredClone(rawJsonScoring)
  const resolvedJson = scoringFileReferences(jsonFileTask, readScoring(rawJsonScoring))
  assert.deepEqual(rawJsonScoring, rawSnapshot)
  assert.deepEqual(jsonFileTask.outputs, {})
  assert.deepEqual(resolvedJson.files.outputs, { 'picks.json': '[{"code":"01","value":4}]', 'exceptions.json': '[]' })
  assert.deepEqual(resolvedJson.derived, jsonPaths)

  // A Python script replaces an implicit file comparison but cannot supply an inherited file reference.
  const pyScoring = readScoring({
    criteria: [{ id: 'counts', kind: 'python', requirement: 'C1', path: 'events.csv', script: 'read' }],
    scripts: { read: 'def grade(task, answer, params): return {"counts": {"status": "pass", "reason": "ok", "evidence": "ok"}}' },
  })
  assert.throws(
    () => scoringFileReferences({ inputs: {}, outputs: {}, deliverables: ['events.csv'], evaluators: { 'events.csv': { kind: 'csv', key: 'site' } } }, pyScoring),
    (error) => error instanceof ScoringReferenceIssue && /events\.csv/.test(error.message),
  )
  const checkWithFile: Check = {
    label: 'script', purpose: 'script', prompt: 'script', expected: '', match: 'rubric',
    fileTask: { inputs: {}, outputs: { 'events.csv': outputs['events.csv'] }, deliverables: ['events.csv'], evaluators: { 'events.csv': { kind: 'csv', key: 'site' } } },
    scoring: pyScoring,
  }
  checkWithFile.scoring = bindScoring(checkWithFile)
  assert.deepEqual(controlMethods(checkWithFile).map(m => m.id), ['counts', '@file:events.csv', '@delivery'])
  delete checkWithFile.fileTask!.evaluators
  checkWithFile.scoring = bindScoring(checkWithFile)
  assert.deepEqual(controlMethods(checkWithFile).map(m => m.id), ['counts', '@delivery'])

  // Tampering a saved workspace file invalidates its ID for run_probe.
  space.resources!.files.find(f => f.id === eventId)!.content = 'tampered'
  assert.ok((await call({
    purpose: '篡改文件', prompt: '篡改后提交', conditionIds: ['C1'],
    inputFileIds: [windId], outputFileIds: [eventId, stationId],
  })).error)
})
