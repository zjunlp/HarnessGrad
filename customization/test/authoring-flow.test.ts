import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { designChecks } from '../src/checks.ts'
import { AuthoringQuestion } from '../src/review-session.ts'
import { startFakeOpenAIServer } from './trial-session-fixture.ts'
import { Records, terminal } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { createTask, reviewTask } from '../src/task-review.ts'
import { Workflow } from '../src/workflow.ts'
import { makeEngines, makeRuntime, tempDir } from './workflow-fixture.ts'

test('local questions and proposed answers return to the main agent, which can continue the original commission', async t => {
  const records = new Records(join(tempDir(t), 'runs.sqlite'))
  const goal = '按工单状态分组。'
  const prompt = '工单 123，已退款。'
  const question = '退款和取消同时出现时哪个优先？'
  const check = { label: '分组', purpose: '退款分组', expected: 'RF', match: 'exact' }
  const draft = { ...check, prompt }
  let reviewed = false
  let failure: unknown
  const answers: string[] = []
  const flow = new Workflow(makeRuntime(), records, makeEngines({
    actors: { codex: {
      async answer({ prompt }) {
        answers.push(prompt)
        return { output: 'RF', skillRead: null }
      },
      verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
    } },
    designChecks: args => designChecks(args, async () => ({ question, development: draft })),
    createTask: args => createTask(args, async ({ tool }) =>
      tool.name === 'submit_input' ? { prompt } : reviewed ? { check } : { question, check }),
    reviewTask: args => reviewTask(args, async () => ({ question })),
    async session(session) {
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await dispatchTool(session, { kind: 'tool', name, args })
        return JSON.parse(result.output)
      }
      try {
        const job = await call('prepare_trial', { baseline: true, background: true })
        const { result: first } = await call('wait_trial_job', { id: job.job.id })
        assert.partialDeepStrictEqual(first, { authoring: { question, executed: false, draft: { development: draft } } })
        const probe = { purpose: check.purpose, prompt }
        const second = await call('add_probe', { cases: [probe] })
        assert.partialDeepStrictEqual(second, { interrupted: true, failedAt: 1, completed: 0 })
        assert.partialDeepStrictEqual(second, { authoring: { question, executed: false, draft: { prompt, check } } })
        reviewed = true
        const review = await call('add_probe', { ...probe, reviewDraft: true })
        assert.partialDeepStrictEqual(review, { authoring: { question, executed: false, draft: { check: draft } } })
        assert.deepEqual(answers, [])
        assert.equal(session.isDone(), false)
        const interpretation = await call('record_requirements', {
          requirements: [{ source: 'goal', quote: goal, comparison: '只核对单一状态。' }],
        })
        assert.equal(interpretation.interpretation.version, 1)
        const direct = await call('add_probe', {
          purpose: '仅核对单一退款状态', prompt, expected: 'RF', exact: true, candidate: 0, side: 'original',
        })
        assert.equal(direct.error, undefined, JSON.stringify(direct))
        const revised = await call('record_requirements', {
          requirements: [{ source: 'goal', quote: goal, comparison: '还需要核实混合状态。' }],
          reason: '原先只考虑了单一状态。',
        })
        assert.equal(revised.interpretation.version, 2)
        await call('finish', { candidate: 0, reason: '已核对单一状态，混合状态仍需核实。' })
        assert.ok(session.isDone())
      } catch (e) {
        failure = e
        throw e
      }
    },
  }))
  t.after(async () => { await flow.close(); records.close() })
  const { id } = flow.start({ goal })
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
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(run.interpretation?.version, 2)
  const view = consoleSnapshot(run, flow.runtime, records)
  assert.partialDeepStrictEqual(view.interpretation, {
    version: 2, requirements: [{ quote: goal, comparison: '还需要核实混合状态。' }],
  })
  assert.partialDeepStrictEqual(view.interpretationHistory?.[0], {
    version: 1, requirements: [{ quote: goal, comparison: '只核对单一状态。' }],
  })
  assert.partialDeepStrictEqual(view.comparisons?.[0]?.check.protocol, {
    interpretationVersion: 1, requirements: [{ comparison: '只核对单一状态。' }],
  })
  assert.equal(run.conversation?.nextRunId, undefined)
  assert.deepEqual(answers, [prompt])
})

test('the Pi schemas accept partial drafts and local questions without inventing unsupported criteria', {
  skip: !process.env.HG_CUSTOMIZATION_PI_BIN && 'Requires the offline Pi SDK',
}, async t => {
  const question = '是否包含取消的订单？'
  const prompt = '整理本月退款单。'
  const steps = [
    { name: 'submit_checks', args: { question, development: { prompt } } },
    { name: 'submit_input', args: { question, prompt } },
    { name: 'submit_task', args: { question, check: { expected: '按金额排序' } } },
    { name: 'submit_task_review', args: { question } },
    { name: 'submit_file_inputs', args: { question, prompt, inputs: { 'a.txt': '已退款' } } },
    { name: 'submit_file_outputs', args: { question, outputs: { 'b.txt': '100' } } },
  ]
  const baseUrl = await startFakeOpenAIServer(t, ({ turn }) => ({ tool: steps[turn - 1] }))
  const args = {
    model: { model: 'deepseek-flash', apiKey: 'offline-stub', baseUrl },
    goal: '按金额整理退款单。', purpose: '排序', previous: [], signal: AbortSignal.timeout(30000),
  }
  const local = (draft: object) => (error: unknown) => {
    assert.ok(error instanceof AuthoringQuestion, String(error))
    assert.equal(error.message, question)
    assert.partialDeepStrictEqual(error.draft, draft)
    return true
  }
  await assert.rejects(designChecks({ ...args, developmentOnly: true }), local({ development: { prompt } }))
  await assert.rejects(createTask(args), local({ prompt }))
  await assert.rejects(createTask({ ...args, resumeInput: { prompt } }), local({ prompt, check: { expected: '按金额排序' } }))
  const check = { prompt, expected: '100', label: '退款', purpose: '排序', match: 'rubric' as const }
  assert.partialDeepStrictEqual(await reviewTask({ ...args, check, userProvided: false }), { status: 'clarify', question })
  const files = [{ prompt: '上月退款单', inputs: { 'c.txt': '旧记录' }, outputs: ['b.txt'] }]
  await assert.rejects(createTask({ ...args, files }), local({ prompt, inputs: { 'a.txt': '已退款' } }))
  const input = { prompt, inputs: { 'a.txt': '已退款' }, deliverables: ['b.txt'] }
  await assert.rejects(createTask({ ...args, files, resumeInput: input }), local({ input, outputs: { 'b.txt': '100' } }))
})
