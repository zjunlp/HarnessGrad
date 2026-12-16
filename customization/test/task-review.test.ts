import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Check } from '../contract.ts'
import { NeedsClarification } from '../src/checks.ts'
import { createTask, reviewTask } from '../src/task-review.ts'

const input = {
  model: { model: 'fixture', apiKey: 'fixture-key', baseUrl: 'https://example.invalid' },
  goal: '区分云帆店的发货、退款状态，逐行输出订单号和标记。',
  reference: '已发货用甲，未发货用乙，退款中优先用丙。',
  signal: new AbortController().signal,
  previous: ['请标记云帆店订单 7032，已发货。'],
}
const task = { ...input, purpose: '检验状态优先级', feedback: '需要不同的分支' }
const check: Check = {
  label: '处理退款',
  purpose: '已发货时的退款优先级',
  prompt: '请标记云帆店订单 1067 已发货，退款申请处理中。',
  expected: '1067 丙',
  match: 'rubric',
}
const review = { ...input, check, userProvided: false }
const accepted = {
  evidence: 'accept',
  prompt: 'accept',
  information: 'accept',
  independence: 'accept',
  answer: 'accept',
  format: 'accept',
}
const noCall = async () => assert.fail('unexpected model call')

test('separate author and reviewer receive minimal inputs and preserve usage and cancellation hooks', async () => {
  const usage: number[] = []
  const extra = {
    previousResults: [{ expected: 'private-result' }],
    proposedSkills: ['private-skill'],
    onUsage: (u: { input: number; output: number }) => usage.push(u.input),
  }
  const created = await createTask({ ...task, ...extra }, async ({ context, signal, onUsage, tool }) => {
    const { goal, reference, previous, purpose, feedback } = task
    assert.equal(signal, task.signal)
    if (tool.name === 'submit_input') {
      assert.deepEqual(context, { previous, purpose, feedback })
      assert.doesNotMatch(JSON.stringify(context), /1067|丙|private/)
      onUsage?.({ input: 10, output: 4 })
      return { prompt: check.prompt }
    }
    assert.equal(tool.name, 'submit_task')
    assert.deepEqual(context, { goal, reference, purpose, prompt: check.prompt })
    assert.ok(!JSON.stringify(tool.parameters).includes('"prompt"'))
    onUsage?.({ input: 30, output: 9 })
    return { check: { ...check, prompt: '评分会话不能改写题目', authorNotes: 'not part of check' } }
  })
  assert.deepEqual(created, check)
  const request = { ...review, ...extra, check: { ...created, transcript: 'private' } }
  const result = await reviewTask(request, async ({ context, signal, onUsage, tool }) => {
    const { goal, reference, previous } = input
    assert.deepEqual(context, { goal, reference, check, userProvided: false, previous })
    assert.equal(tool.name, 'submit_task_review')
    assert.deepEqual(tool.parameters.required, Object.keys(accepted))
    assert.equal(signal, task.signal)
    onUsage?.({ input: 42, output: 8 })
    return { ...accepted, reason: check.expected, check }
  })
  assert.deepEqual(usage, [10, 30, 42])
  assert.equal(result.status, 'accept')
  assert.doesNotMatch(JSON.stringify(result), /1067|7032|私有|丙|private/)
})

test('novel coverage is an optional finding within the actual coverage of the reviewed case', async () => {
  const requirements = ['按状态标记', '保留编号']
  const task = { ...review, kind: 'validation', requirements }
  const mixed = await reviewTask(task, async ({ tool }) => {
    assert.ok((tool.parameters.required as string[]).includes('novelCoverage'))
    return { ...accepted, covers: [1, 2], novelCoverage: [1] }
  })
  assert.deepEqual(mixed.novelCoverage, [requirements[0]])
  assert.deepEqual(mixed.covers, requirements)
  const known = await reviewTask(task, async () => ({ ...accepted, covers: [1, 2], novelCoverage: [] }))
  assert.equal(known.status, 'accept')
  assert.deepEqual(known.covers, requirements)
  assert.deepEqual(known.novelCoverage, [])
  await assert.rejects(
    reviewTask(task, async () => ({
      ...accepted,
      covers: [1],
      novelCoverage: [2],
    })),
    /必须属于/,
  )
})

test('creation preserves exact whitespace, asks one question on missing rules, and never retries bad submissions', async () => {
  const replies =
    (result: Record<string, unknown>) =>
    async ({ tool }: { tool: { name: string } }) =>
      tool.name === 'submit_input' ? { prompt: check.prompt } : result
  const exact = { ...check, match: 'exact', expected: ' 1067 丙\r\n' }
  assert.deepEqual(await createTask(task, replies({ check: exact })), exact)
  const question = '退款和发货冲突时，以哪个状态为准？'
  await assert.rejects(
    createTask(task, replies({ question })),
    (e) => e instanceof NeedsClarification && e.message === question,
  )
  for (const submission of [
    {},
    { question, check },
    { check: { ...check, expected: ' ' } },
    { check: { ...check, prompt: input.previous[0] } },
    { invalid: true },
  ]) {
    let calls = 0
    await assert.rejects(
      createTask(task, async ({ tool }) => {
        if (tool.name === 'submit_input') return { prompt: submission.check?.prompt ?? check.prompt }
        calls++
        return submission
      }),
      (error: Error) => !/1067|7032/.test(error.message),
    )
    assert.equal(calls, submission.check?.prompt === input.previous[0] ? 0 : 1)
  }
})

test('review detects literal repeats locally, and distinguishes a generated defect from a private user correction', async () => {
  const repeated = { ...review, previous: [check.prompt] }
  assert.equal((await reviewTask(repeated, noCall)).status, 'revise')
  const user = await reviewTask({ ...repeated, userProvided: true }, noCall)
  assert.equal(user.status, 'clarify')
  assert.ok(user.question)
  assert.doesNotMatch(JSON.stringify(user), /1067|丙/)
})

test('review sees the original differences and distinguishes a new boundary from a paraphrase', async () => {
  for (const [previous, prompt] of [
    ['数值 1', '数值 -1'],
    ['数值 12', '数值 1.2'],
    ['a', 'A'],
    ['A', 'Ａ'],
    ['a b', 'a  b'],
  ]) {
    const current = { ...review, previous: [previous], check: { ...check, prompt } }
    const verdict = await reviewTask(current, async ({ context }) => {
      assert.partialDeepStrictEqual(context, { previous: [previous], check: current.check })
      return accepted
    })
    assert.equal(verdict.status, 'accept')
    const overlap = await reviewTask(current, async () => ({ ...accepted, independence: 'revise' }))
    assert.equal(overlap.status, 'revise')
  }
})

test('literal text and headings in raw material reach review, which can reject actual answer hints', async () => {
  for (const [goal, prompt, expected] of [
    ['去重', '请去重乙乙', '乙'],
    ['提取开头两行', '一\n二\n三', '一\n二'],
    ['提取访谈时间', 'Question: 何时出发？\nAnswer: 明天九点', '明天九点'],
  ]) {
    const created = await createTask(
      { ...task, goal, resumeInput: { prompt } },
      async () => ({ check: { ...check, expected } }),
    )
    assert.equal(created.prompt, prompt)
    assert.equal(created.expected, expected)
    assert.equal((await reviewTask({ ...review, goal, check: created }, async () => accepted)).status, 'accept')
  }
  const hinted = { ...check, prompt: check.prompt + '\n参考答案：' + check.expected }
  const result = await reviewTask({ ...review, check: hinted }, async () => ({ ...accepted, prompt: 'revise' }))
  assert.equal(result.status, 'revise')
})

test('any semantic, evidence, answer, format or independence defect prevents acceptance without leaking reviewer text', async () => {
  for (const field of Object.keys(accepted)) {
    const decision = { ...accepted, [field]: 'revise', reason: check.prompt, question: check.expected }
    const result = await reviewTask(review, async () => decision)
    assert.equal(result.status, 'revise')
    assert.equal(result.question, undefined)
    assert.doesNotMatch(result.reason, /1067|丙/)
    const user = await reviewTask({ ...review, userProvided: true }, async () => decision)
    assert.equal(user.status, 'clarify')
    assert.ok(user.question)
    assert.doesNotMatch(JSON.stringify(user), /1067|丙/)
  }
})

test('unresolved business ambiguity takes precedence and a copied question is withheld', async () => {
  const decision = { ...accepted, prompt: 'revise', evidence: 'clarify' }
  const question = '退款和发货冲突时，以哪个状态为准？'
  const result = await reviewTask(review, async () => ({ ...decision, question }))
  assert.equal(result.status, 'clarify')
  assert.equal(result.question, question)
  for (const copied of [check.prompt, check.expected, '１０６７  丙', input.previous[0]]) {
    const withheld = await reviewTask(review, async () => ({
      ...decision,
      question: '确认 ' + copied + '？',
    }))
    assert.equal(withheld.status, 'clarify')
    assert.ok(withheld.question)
    assert.doesNotMatch(JSON.stringify(withheld), /1067|7032|丙/)
  }
})

test('previous answers are never submitted as prompts or echoed in a clarification', async () => {
  const previous = [check] as unknown as string[]
  await assert.rejects(createTask({ ...task, previous }, noCall), /只应提供题面/)
  await assert.rejects(reviewTask({ ...review, previous }, noCall), /只应提供题面/)
  await assert.rejects(
    createTask(task, async ({ tool }) =>
      tool.name === 'submit_input' ? { prompt: check.prompt } : { question: '请确认 ' + input.previous[0] },
    ),
    (error) => error instanceof NeedsClarification && !error.message.includes('7032'),
  )
})

test('missing or invalid review dimensions cannot silently pass', async () => {
  await assert.rejects(
    reviewTask(review, async () => ({ ...accepted, question: '缺少哪项规则？' })),
    /相互矛盾/,
  )
  for (const result of [
    {},
    { status: 'accept' },
    { ...accepted, answer: true },
    { ...accepted, format: null },
  ]) {
    await assert.rejects(
      reviewTask(review, async () => result),
      /验题结果不完整/,
    )
  }
})

test('pre-cancelled and late replies do not produce checks or approvals', async () => {
  const signal = AbortSignal.abort()
  await assert.rejects(createTask({ ...task, signal }, noCall), { name: 'AbortError' })
  await assert.rejects(reviewTask({ ...review, signal }, noCall), { name: 'AbortError' })
  const controller = new AbortController()
  await assert.rejects(
    reviewTask({ ...review, signal: controller.signal }, async () => {
      controller.abort()
      return accepted
    }),
    { name: 'AbortError' },
  )
})

test('a disguised replay of a private user case can be scored but cannot count as independent', async () => {
  const request = { ...review, kind: 'validation', userProvided: true }
  const overlap = { ...accepted, independence: 'clarify' }
  const observed = await reviewTask(request, async () => overlap)
  assert.equal(observed.status, 'overlap')
  assert.equal((await reviewTask(request, async () => ({ ...overlap, answer: 'revise' }))).status, 'clarify')
  assert.equal(
    (
      await reviewTask({ ...request, userProvided: false }, async () => ({
        ...overlap,
        independence: 'revise',
      }))
    ).status,
    'revise',
  )
})
