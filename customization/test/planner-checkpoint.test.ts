import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { reply } from './responses-fixture.ts'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { acceptanceSourceDirectory } from '../src/acceptance-resources-contract.ts'
import { example } from '../src/config.ts'
import { designTool } from '../src/designer.ts'
import { plannerSession, resumeProjection, type PlannerNotice } from '../src/planner-checkpoint.ts'
import { plannerCompaction } from '../src/planner-compaction.ts'
import { runSession } from '../src/planner.ts'
import { plannerNotices, publicSupplements } from '../src/planner-notices.ts'
import { projectRecordAccess } from '../src/knowledge-filter.ts'
import { MaterialRevoked, PlannerAccessChanged, withPlannerResults } from '../src/planner-tools.ts'
import { Records, terminal } from '../src/records.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { Workflow, type Engines } from '../src/workflow.ts'

const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'never-send-me-123' }
function snapshot(): Run {
  return {
    id: randomUUID(),
    projectId: randomUUID(),
    title: 'project',
    goal: '公开规则',
    mode: 'offline',
    actor: model.model,
    planner: model.model,
    harnessVersion: 'fixture',
    createdAt: 1,
    updatedAt: 1,
    activities: [],
    stage: 'planning',
    conversation: { revision: 1, messages: [] },
    phase: 'agent',
  }
}
function request(controller = new AbortController()): SessionInput {
  return {
    context: {},
    model,
    instructions: 'agent',
    signal: controller.signal,
    finish: 'finish',
    isDone: () => false,
    tools: ['prepare_trial', 'propose_candidate', 'wait_research_job', 'finish'].map(
      (name) => ({ name, description: name, parameters: {}, execute: async () => null }),
    ),
  }
}
function memory(t: TestContext) {
  const records = new Records(':memory:')
  t.after(() => records.close())
  return records
}

test('the Pi checkpoint indexes only completed allowed operations and pages the authorized snapshot', async () => {
  const run = snapshot()
  const id = randomUUID()
  const step = {
    summary: 'secret-step',
    id,
    tool: 'prepare_trial',
    startedAt: 1,
    endedAt: 2,
    outcome: 'done' as const,
    result: 'raw-result',
  }
  run.steps = [
    step,
    { ...step, id: randomUUID(), outcome: 'interrupted' },
    { ...step, id: randomUUID(), tool: 'revoked' },
    { ...step, id: 'hostile-id' },
    { ...step, id: randomUUID(), endedAt: undefined },
  ]
  const input = request()
  const data = {
    goal: run.goal,
    previous: [{ markdown: 'long-component'.repeat(10000) }],
    resume: {
      editingCandidate: 0,
      publicCases: [{ answer: 'large-answer'.repeat(10000) + 'THE_END' }],
      actions: [
        { tool: 'prepare_trial', outcome: 'done' },
        { tool: 'revoked', outcome: 'done' },
      ],
      transcript: 'raw-result',
      candidates: [],
      failedExecutions: [{ id: 'retry-1' }],
    },
  }
  input.context = data
  const projected = resumeProjection(run, 'author', input)
  assert.deepEqual(projected.checkpoint?.last, { id, tool: 'prepare_trial' })
  assert.deepEqual(projected.checkpoint?.confirmed, { prepare_trial: 1 })
  assert.doesNotMatch(
    JSON.stringify(projected),
    /secret-step|raw-result|never-send|hostile-id|revoked/,
  )
  const session = withPlannerResults({ ...input, ...projected })
  assert.doesNotMatch(JSON.stringify(session.context), /large-answer|THE_END|long-component/)
  assert.deepEqual(projected.resumeDetails?.previous, data.previous)
  assert.ok(JSON.stringify(session.context).length < JSON.stringify(data).length / 10)
  const ctx = session.context as {
    resume: { counts: { publicCases: number } }
    resumeDetails: { publicCases: { resultRef: string } }
  }
  assert.equal(ctx.resume.counts.publicCases, 1)
  const read = (s: SessionInput) =>
    s.tools
      .find((t) => t.name === 'read_tool_result')!
      .execute({
        resultRef: ctx.resumeDetails.publicCases.resultRef,
        find: 'THE_END',
      })
  assert.match(JSON.stringify(await read(session)), /THE_END/)
  assert.doesNotMatch(JSON.stringify(await read(withPlannerResults({ ...input, ...projected }))), /THE_END/)
  assert.equal(data.resume.publicCases[0].answer.length, 120007)
  const identity = projected.checkpoint!.identity
  for (const patch of [
    { id: randomUUID() },
    { projectId: randomUUID() },
    { conversation: { revision: 2, messages: [] } },
    { editingAttempt: 1 },
  ])
    assert.notEqual(resumeProjection({ ...run, ...patch }, 'author', input).checkpoint?.identity, identity)
  for (const patch of [
    { instructions: 'changed' },
    { model: { ...model, wireApi: 'openai-responses' as const } },
    { tools: input.tools.slice(1) },
  ])
    assert.notEqual(resumeProjection(run, 'author', { ...input, ...patch }).checkpoint?.identity, identity)
})

test('a reviewer can recover only the visible proof snapshot in the correct space and phase', () => {
  const run = snapshot()
  const input = request()
  input.context = {
    conditions: [{ id: 'C1' }],
    proofs: [{ id: 'P1' }],
    pendingOpinions: ['C1'],
    notes: ['private-note'],
  }
  input.finish = 'submit_assessment'
  const acceptance: NonNullable<Run['acceptance']> = {
    id: randomUUID(),
    candidate: 0,
    startedAt: 1,
    updatedAt: 1,
    status: 'completed',
    conditions: [],
    proofs: [{ id: 'forbidden-proof' } as never],
    cases: [],
    notes: [],
  }
  run.acceptance = acceptance
  assert.throws(() => resumeProjection(run, 'author', input), /角色/)
  assert.throws(() => resumeProjection(run, 'acceptance', input), /阶段/)
  acceptance.status = 'running'
  const review = resumeProjection(run, 'acceptance', input)
  assert.doesNotMatch(JSON.stringify(review), /forbidden-proof/)
  assert.doesNotMatch(JSON.stringify(review.checkpoint), /private-note|C1|P1/)
  assert.deepEqual(review.resumeDetails!.notes, ['private-note'])
  acceptance.id = randomUUID()
  assert.notEqual(
    review.checkpoint!.identity,
    resumeProjection(run, 'acceptance', input).checkpoint!.identity,
  )
  assert.doesNotMatch(
    JSON.stringify(resumeProjection(run, 'author', request())),
    /private-note|forbidden-proof/,
  )
})

test('only live workers see one status transition per owned research job', (t) => {
  const records = memory(t)
  const run = snapshot()
  const space = randomUUID()
  const job = { id: randomUUID(), tool: 'private-tool', status: 'running' as const, startedAt: 1 }
  const other = { ...job, id: 'ace-' + randomUUID() }
  run.researchJobs = [job, other]
  run.researchCache = { owner: run.id }
  const acceptance: NonNullable<Run['acceptance']> = {
    id: space,
    candidate: 0,
    startedAt: 1,
    updatedAt: 1,
    status: 'running',
    notes: ['private-note'],
    proofs: [],
    conditions: [],
    cases: [],
    resources: {
      runId: run.id,
      projectId: run.projectId!,
      spaceId: space,
      researchCache: { owner: acceptanceSourceDirectory(run.id, space) },
      jobs: [job, other],
      methods: [],
      files: [],
      evidence: [],
      applications: [],
      sources: [],
      findings: [],
    },
  }
  run.acceptance = acceptance
  const author = plannerNotices(run, records, 'author', request())
  const reviewer = plannerNotices(run, records, 'acceptance', request())
  const publicMessages: PlannerNotice[] = [],
    privateMessages: PlannerNotice[] = []
  author.bindings.subscribeNotices((m) => publicMessages.push(m))
  reviewer.bindings.subscribeNotices((m) => privateMessages.push(m))
  Object.assign(job, { status: 'done' })
  Object.assign(other, { status: 'error' })
  records.put(run)
  records.put(run)
  acceptance.status = 'completed'
  records.put(run)
  assert.deepEqual(
    publicMessages.map((m) => m.mode),
    ['followUp'],
  )
  assert.deepEqual(
    privateMessages.map((m) => m.mode),
    ['followUp'],
  )
  assert.ok(publicMessages[0].text.includes(job.id))
  assert.ok(!publicMessages[0].text.includes(other.id))
  assert.ok(privateMessages[0].text.includes(other.id))
  assert.ok(!privateMessages[0].text.includes(job.id))
  assert.doesNotMatch(JSON.stringify([publicMessages, privateMessages]), /private-tool|private-note/)
  author.close()
  reviewer.close()
})

const advisory = '补充一个公开术语，青岚也叫青岚书店。'
function live(t: TestContext, session: Engines['session'], planner: SessionInput['model'] = model) {
  const records = new Records(':memory:')
  const engines: Engines = {
    session,
    designTool,
    actors: { codex: { verify: async () => {}, answer: async () => assert.fail('no actor expected') } },
    createTask: async () => assert.fail('no tasks expected'),
    reviewTask: async () => assert.fail(),
    grade: async () => assert.fail(),
    designChecks: async () => assert.fail(),
  }
  const flow = new Workflow(
    {
      planner,
      actor: model,
      status: {
        mode: 'offline',
        available: true,
        example,
        harnesses: [{ id: 'codex', versions: ['fixture'] }],
        planner: planner.model,
        actor: model.model,
      },
    },
    records,
    engines,
  )
  t.after(async () => {
    await flow.close()
    records.close()
  })
  const completed = (id: string) =>
    new Promise<Run>((resolve) => {
      const current = records.get(id)!
      if (terminal(current.stage)) return resolve(current)
      const stop = records.watch(id, (run) => {
        if (terminal(run.stage)) {
          stop()
          resolve(run)
        }
      })
    })
  return { records, flow, completed }
}

const call = (session: SessionInput, name: string, args: Record<string, unknown> = {}) =>
  dispatchTool(session, { kind: 'tool', name, args })

test('an internal message during hosted search reaches Pi on a restricted continuation', {
  skip: !process.env.HG_CUSTOMIZATION_PI_BIN && 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable', timeout: 30_000,
}, async (t) => {
  const provider = process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER
  process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = 'native'
  const operationId = randomUUID()
  const note = '请按 /mnt/example/orders.csv 的列名显示结果。'
  const requests: { hosted: boolean; isolated: boolean; note: boolean }[] = []
  let id: string
  const server = createServer(async (req, res) => {
    const body = await json(req) as { model: string; tools: { name?: string; type: string }[]; input: unknown }
    if (req.url !== '/v1/responses' || requests.length > 4) return res.writeHead(400).end()
    const turn = requests.push({
      hosted: body.tools.some(tool => tool.type.startsWith('web_search')),
      isolated: body.tools.some(tool => tool.name === 'run_public_research'),
      note: JSON.stringify(body.input).includes(note),
    })
    if (turn === 1) {
      // The provider never answers. The access change must abort this request
      // and reopen a restricted session before forwarding the private note.
      flow.message(id, { operationId, text: note })
      return
    }
    reply(res, body.model, turn, turn === 2
        ? { name: 'reply_to_user', args: { messageId: operationId, reply: '已记录列名要求。' } }
        : { name: 'finish', args: { stop: true, reason: '暂不执行试用。' } })
  })
  t.after(() => {
    if (provider === undefined) delete process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER
    else process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = provider
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const { flow, completed } = live(t, runSession, { ...model, model: 'gpt-6-luna',
    baseUrl: 'http://127.0.0.1:' + address.port + '/v1', wireApi: 'openai-responses' })
  id = flow.start({ goal: 'Explain CSV formats', policy: 'trial', goalAllowOutboundSearch: true }).id
  const run = await completed(id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(requests[0].hosted, true)
  assert.equal(requests[0].note, false)
  assert.ok(requests.some(r => r.note && r.isolated))
  assert.ok(requests.every(r => !r.hosted || !r.note))
  assert.equal(run.conversation?.messages[0].state, 'answered')
  assert.equal(run.conversation?.closingCutoffSequence, 1)
})

test('ordinary user messages steer directly to the active session, ignore wrong receipts and reply in-place', async (t) => {
  const notices: PlannerNotice[] = []
  const operationId = randomUUID()
  const { flow, completed, records } = live(t, async (session) => {
    session.subscribeNotices!((m) => notices.push(m))
    flow.message(id, { operationId, text: advisory })
    assert.equal(notices.length, 1)
    assert.deepEqual([notices[0].id, notices[0].mode], [operationId, 'steer'])
    assert.ok(notices[0].text.includes(advisory))
    session.onNoticeDelivered!(randomUUID())
    assert.equal(records.get(id)!.conversation!.messages[0].delivery, undefined)
    session.onNoticeDelivered!(operationId)
    session.onNoticeDelivered!(operationId)
    assert.equal(records.get(id)!.conversation!.messages[0].delivery, 'delivered')
    await call(session, 'reply_to_user', {
      messageId: operationId,
      reply: '已收到术语补充，继续按该口径核对。',
      influencedDecision: '术语口径',
    })
    await call(session, 'ask_user', { question: '请确认规则？' })
  })
  const { id } = flow.start({ goal: '核对青岚书店现行规则' })
  const run = await completed(id)
  assert.equal(run.stage, 'waiting', run.error)
  assert.equal(notices.length, 1)
  assert.equal(run.conversation!.nextRunId, undefined)
  assert.equal(run.conversation!.messages[0].state, 'answered')
  assert.equal(run.conversation!.messages[0].influencedDecision, '术语口径')
  assert.deepEqual(publicSupplements(run, records, request()), [advisory])
})

test('fresh author compaction distinguishes replied and pending live messages', async t => {
  const first = randomUUID(), second = randomUUID()
  const { flow, completed } = live(t, async session => {
    const summary = plannerCompaction({ tools: session.tools, prompt: JSON.stringify(session.context),
      finish: session.finish, getMessages: session.getMessages })
    session.subscribeNotices!(() => {})
    for (const operationId of [first, second]) {
      flow.message(id, { operationId, text: advisory })
      session.onNoticeDelivered!(operationId)
    }
    await call(session, 'reply_to_user', { messageId: first, reply: '第一条已收到。' })
    const { task } = JSON.parse(summary.summary())
    assert.deepEqual(task.pendingMessageIds, [second])
    assert.equal(task.userSupplements[0].reply, '第一条已收到。')
    assert.equal(task.userSupplements[1].needsHandling, true)
    await call(session, 'reply_to_user', { messageId: second, reply: '第二条已收到。' })
    await call(session, 'ask_user', { question: '请确认规则？' })
  })
  const { id } = flow.start({ goal: '核对青岚书店现行规则' })
  const run = await completed(id)
  assert.equal(run.stage, 'waiting', run.error)
})

test('pause retains an unconfirmed steer, ignores late receipts and redelivers on resume', async (t) => {
  const notices: PlannerNotice[] = []
  const operationId = randomUUID()
  const pausable = Promise.withResolvers<void>()
  let lateReceipt: ((id: string) => void) | undefined
  const { flow, records, completed } = live(t, async (session) => {
    session.subscribeNotices!((m) => notices.push(m))
    if (!lateReceipt) {
      lateReceipt = session.onNoticeDelivered
      flow.message(id, { operationId, text: advisory })
      pausable.resolve()
      await new Promise<void>((resolve) =>
        session.signal.addEventListener('abort', () => resolve(), { once: true }),
      )
      session.onNoticeDelivered!(operationId)
      session.signal.throwIfAborted()
      return
    }
    session.onNoticeDelivered!(operationId)
    await call(session, 'reply_to_user', { messageId: operationId, reply: '恢复后已处理。' })
    await call(session, 'ask_user', { question: '请确认规则？' })
  })
  const { id } = flow.start({ goal: '按青岚书店的规则分流' })
  await Promise.race([
    pausable.promise,
    completed(id).then((r) => assert.fail(r.error ?? 'worker ended before pause')),
  ])
  const paused = await flow.pause(id)
  assert.equal(paused.stage, 'paused')
  lateReceipt!(operationId)
  assert.equal(records.get(id)!.conversation!.messages[0].delivery, undefined)
  flow.resume(id)
  const result = await completed(id)
  assert.equal(result.stage, 'waiting', result.error)
  assert.equal(result.conversation!.messages[0].delivery, 'delivered')
  assert.deepEqual(
    notices.map((n) => n.id),
    [operationId, operationId],
  )
})

test('request_revision keeps the current contract and pending mail until the user submits a revision', async t => {
  const note = randomUUID(), change = randomUUID()
  let calls = 0
  const { flow, records, completed } = live(t, async session => {
    session.subscribeNotices!(() => {})
    if (++calls === 1) {
      flow.message(id, { operationId: note, text: advisory })
      flow.message(id, { operationId: change, text: '改为分类普通包裹。' })
      session.onNoticeDelivered!(note)
      session.onNoticeDelivered!(change)
      await call(session, 'request_revision', { messageIds: [change], reply: '请确认新的比较任务。' })
    } else {
      const input = session.context as { pendingMessages: { messageId: string }[] }
      assert.deepEqual(input.pendingMessages.map(m => m.messageId), [note])
      session.onNoticeDelivered!(note)
      await call(session, 'reply_to_user', { messageId: note, influencedDecision: '别名仍适用。' })
      await call(session, 'ask_user', { question: '新版规则？' })
    }
  })
  const { id } = flow.start({ goal: '按青岚书店的规则分流' })
  const old = await completed(id)
  assert.equal(old.stage, 'waiting', old.error)
  assert.equal(old.replyMode, 'revision')
  assert.equal(old.conversation?.nextRunId, undefined)
  assert.equal(old.goal, '按青岚书店的规则分流')
  assert.equal(calls, 1)
  assert.equal(records.list().length, 1)
  const next = await completed(flow.start({ parentId: id, goal: '改为分类普通包裹。' }).id)
  assert.equal(next.stage, 'waiting', next.error)
  assert.equal(next.conversation!.revision, 2)
  assert.equal(records.get(id)!.conversation!.nextRunId, next.id)
  assert.equal(next.goal, '改为分类普通包裹。')
  assert.deepEqual(publicSupplements(next, records, request()), [advisory, '改为分类普通包裹。'])
  flow.updateRunControls(id, { action: 'withdraw_message', messageId: note })
  assert.deepEqual(publicSupplements(next, records, request()), ['改为分类普通包裹。'])
})

test('a pause after request_revision returns to user confirmation without asking the agent again', async t => {
  const operationId = randomUUID()
  let paused!: Promise<Run>
  let calls = 0
  const { flow, completed } = live(t, async session => {
    assert.equal(++calls, 1)
    session.subscribeNotices!(() => {})
    flow.message(id, { operationId, text: '正式更换比较任务。' })
    session.onNoticeDelivered!(operationId)
    await call(session, 'request_revision', { messageIds: [operationId], reply: '请确认新的比较任务。' })
    paused = flow.pause(id)
  })
  const { id } = flow.start({ goal: '核对规则' })
  assert.equal((await completed(id)).stage, 'paused')
  assert.equal((await paused).conversation?.messages[0].requestedRevisionIn, id)
  flow.resume(id)
  const restored = await completed(id)
  assert.equal(restored.stage, 'waiting', restored.error)
  assert.equal(restored.replyMode, 'revision')
  assert.equal(restored.question, '请确认新的比较任务。')
  assert.equal(calls, 1)
})

test('messages are handled together only after delivery and a later request blocks the cutoff', async t => {
  const first = randomUUID(), second = randomUUID(), late = randomUUID()
  let sessions = 0
  const { flow, records, completed } = live(t, async session => {
    if (++sessions > 1) {
      assert.doesNotMatch(JSON.stringify(session.context), /撤回之前的说明/)
      await call(session, 'finish', { stop: true, reason: '完成。' })
      return
    }
    const received: string[] = []
    session.subscribeNotices!(m => received.push(m.id))
    for (const operationId of [first, second]) flow.message(id, { operationId, text: advisory })
    assert.deepEqual(received, [first, second])
    session.onNoticeDelivered!(first)
    const batch = { messageIds: [first, second], influencedDecision: '按别名核对。' }
    assert.equal((await call(session, 'reply_to_user', batch)).isError, true)
    assert.equal(records.get(id)?.conversation?.messages[0].state, 'read')
    session.onNoticeDelivered!(second)
    assert.equal((await call(session, 'reply_to_user', batch)).isError, false)
    const stale = records.get(id)!
    flow.message(id, { operationId: late, text: '撤回之前的说明' })
    assert.equal((await call(session, 'finish', { stop: true, reason: '完成。' })).isError, true)
    assert.equal(records.get(id)?.conversation?.closingCutoffSequence, undefined)
    flow.updateRunControls(id, { action: 'withdraw_message', messageId: late })
    session.onNoticeDelivered!(late)
    assert.ok(records.get(id)?.conversation?.messages.at(-1)?.withdrawnAt)
    assert.equal(records.get(id)?.conversation?.messages.at(-1)?.delivery, undefined)
    assert.equal(stale.conversation!.messages.length, 2)
    session.signal.throwIfAborted()
    await call(session, 'finish', { stop: true, reason: '完成。' })
  })
  const { id } = flow.start({ goal: '核对青岚书店现行规则' })
  const run = await completed(id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(sessions, 2)
  assert.equal(run.conversation?.closingCutoffSequence, 3)
  const [a, b] = run.conversation!.messages
  assert.equal(a.processingStepId, b.processingStepId)
  assert.ok(a.processingStepId)
  assert.equal(a.state, 'applied')
  assert.equal(b.reply, undefined)
  assert.equal(b.influencedDecision, '按别名核对。')
})

test('revocation interrupts an active session only when it used the withdrawn development group', async (t) => {
  const records = memory(t)
  const run = snapshot()
  run.materialGroups = [
    {
      id: 'development-inputs',
      label: '研发材料',
      purpose: 'development',
      mandatory: false,
      allowOutboundSearch: true,
      allowDistribution: true,
      caseCount: 1,
    },
    {
      id: 'unread',
      label: '补充样例',
      purpose: 'development',
      mandatory: true,
      allowOutboundSearch: false,
      allowDistribution: false,
      caseCount: 1,
    },
  ]
  run.sessionReadMaterials = ['development-inputs']
  records.put(run)

  const wrapped = plannerSession(run, records, 'author', async (session) => {
    records.mutateRun(run.id, (latest) => {
      const g = latest.materialGroups!.find((item) => item.id === 'unread')!
      g.revokedAt = Date.now()
      g.revokedReason = '用户撤回补充样例'
      return { result: undefined, persist: true }
    })
    session.beforeSend!()
    assert.equal(session.reviewAllowed!(new Set()), true)

    assert.doesNotMatch(JSON.stringify(resumeProjection(run, 'author', request(), records).context),
      /unread|用户撤回补充样例/)
    // The principal must resume explicitly after withdrawing an actual input.
    records.mutateRun(run.id, (latest) => {
      const g = latest.materialGroups!.find((item) => item.id === 'development-inputs')!
      g.revokedAt = Date.now()
      g.revokedReason = '用户撤回研发材料'
      return { result: undefined, persist: true }
    })
    assert.equal(session.reviewAllowed!(new Set()), false)
    assert.throws(() => session.beforeSend!(), PlannerAccessChanged)
  })

  await wrapped(request())
})

test('withdrawing a material pauses the reader until explicit resume, with or without a draft', async t => {
  for (const draft of [false, true]) {
    let sessions = 0
    let id: string
    const { flow, completed } = live(t, async session => {
      if (++sessions === 1) {
        assert.match(JSON.stringify(session.context), /withdrawn-example/)
        if (draft) await call(session, 'propose_candidate', {
          test: false, reason: 'Try formatting.',
          author: [{ name: 'format', description: 'Format keys', summary: 'Format output', body: 'Use a table.' }],
        })
        flow.updateRunControls(id, { action: 'revoke_material', groupId: 'extra' })
        assert.ok(session.signal.aborted)
        return
      }
      assert.doesNotMatch(JSON.stringify(session.context), /withdrawn-example/)
      assert.match(JSON.stringify(session.context), /keep-example/)
      await call(session, 'ask_user', { question: '继续检查保留项吗？' })
    })
    id = flow.start({
      goal: '检查编号', trial: 'keep-example', expected: '01', exact: true,
      materialGroups: [{ id: 'extra', purpose: 'development', cases: [{ prompt: 'withdrawn-example', expected: '02', exact: true }] }],
    }).id
    const paused = await completed(id)
    assert.equal(paused.stage, 'paused', paused.error)
    assert.match(paused.error!, /材料.*撤回/)
    assert.equal(sessions, 1)
    assert.equal(paused.attempts?.length ?? 0, Number(draft))
    await new Promise<void>(resolve => setImmediate(resolve))
    flow.resume(id)
    const after = await completed(id)
    assert.equal(after.stage, 'waiting', after.error)
    assert.equal(sessions, 2)
    assert.deepEqual(after.attempts, paused.attempts)
  }
})

test('withdrawal also interrupts the active reader of a historical record', async t => {
  const records = memory(t)
  const run = snapshot()
  const source: Run = {
    ...snapshot(), projectId: run.projectId, stage: 'unchanged', sessionReadMaterials: ['development-inputs'],
    materialGroups: [{ id: 'development-inputs', purpose: 'development', label: '范例', mandatory: false,
      allowOutboundSearch: true, allowDistribution: true, caseCount: 1 }],
  }
  records.put(run)
  records.put(source)
  const grant = projectRecordAccess(source, run, records)!.grant
  const wrapped = plannerSession(run, records, 'author', async session => {
    assert.equal(session.signal.aborted, false)
    records.mutateRun(source.id, prior => {
      prior.materialGroups![0].revokedAt = Date.now()
      return { result: undefined }
    }, { authChanged: 'global' })
    assert.ok(session.signal.reason instanceof MaterialRevoked)
  })
  await assert.rejects(wrapped({ ...request(), reviewGrants: new Set([grant]) }), MaterialRevoked)
})

test('disabling independent research does not restart a still authorized model session', async t => {
  const records = memory(t)
  const run = { ...snapshot(), goalAllowOutboundSearch: true }
  records.put(run)
  const input = request()
  input.tools.push({ ...input.tools[0], name: 'search_plugins' })
  await plannerSession(run, records, 'author', async session => {
    records.saveServiceOutboundPolicy({ research: false })
    assert.equal(session.signal.aborted, false)
    session.beforeSend!()
  })(input)
})

test('repeating unmeasured preparation after revocation keeps the other example and the prior receipts', async t => {
  const responses: string[] = []
  const { flow, completed } = live(t, async session => {
    const reply = await call(session, 'prepare_trial', { baseline: false })
    responses.push(reply.output)
    await call(session, 'ask_user', { question: '继续准备哪一组？' })
  })
  const { id } = flow.start({
    goal: '检查编号', trial: '原始编号', expected: '01', exact: true,
    materialGroups: [{ id: 'other', purpose: 'development', mandatory: true, cases: [{ prompt: '另一编号', expected: '02', exact: true }] }],
  })
  const before = await completed(id)
  assert.equal(before.stage, 'waiting', before.error)
  assert.match(responses[0], /原始编号/)
  assert.match(responses[0], /另一编号/)
  flow.updateRunControls(id, { action: 'revoke_material', groupId: 'development-inputs' })
  flow.message(id, { operationId: randomUUID(), text: '仅用剩余资料。', resolvesClarification: true, questionId: before.questionId })
  const after = await completed(id)
  assert.equal(after.stage, 'waiting', after.error)
  assert.doesNotMatch(responses[1], /原始编号/)
  assert.match(responses[1], /另一编号/)
  assert.equal(JSON.parse(responses[1]).example, 2)
  assert.equal(after.comparisons!.length, 2)
})

test('a carried group follows its original grant on a live call and on resume', async t => {
  const records = memory(t)
  const source = snapshot()
  source.materialGroups = [{ id: 'retained', label: '补充', purpose: 'development',
    mandatory: false, allowOutboundSearch: false, allowDistribution: false, caseCount: 1 }]
  records.put(source)
  const run = snapshot()
  run.projectId = source.projectId
  run.materialGroups = [{ ...source.materialGroups[0], sourceRunId: source.id }]
  run.sessionReadMaterials = ['retained']
  records.put(run)
  const wrapped = plannerSession(run, records, 'author', async session => {
    session.beforeSend!()
    source.outboundPolicy = { remoteModel: false, hostedSearch: true, toolNetwork: true }
    records.put(source)
    assert.throws(() => session.beforeSend!(), /远端模型/)
    source.materialGroups![0].revokedAt = Date.now()
    records.put(source)
    assert.equal(session.reviewAllowed!(new Set()), false)
    assert.throws(() => session.beforeSend!(), PlannerAccessChanged)
  })
  await wrapped(request())
  const resumed = resumeProjection(run, 'author', request(), records)
  const context = resumed.context as { resume: { newChanges: { revokedMaterialGroups: string[] } } }
  assert.deepEqual(context.resume.newChanges.revokedMaterialGroups, ['retained'])
})

test('replay preserves user-supplied paths and business terms while excluding credentials and other revisions', (t) => {
  const records = memory(t)
  const run = snapshot()
  const entry = {
    runId: run.id,
    revision: 1,
    state: 'answered' as const,
    delivery: 'delivered' as const,
    createdAt: 1,
    text: advisory,
  }
  const businessNote = '保密文件须内网访问'
  run.conversation!.messages = [
    { ...entry, id: randomUUID() },
    { ...entry, id: randomUUID(), text: 'private note', runId: randomUUID() },
    { ...entry, id: randomUUID(), text: 'older entry', revision: 0 },
    { ...entry, id: randomUUID(), text: '本地文件 /home/test/input.txt' },
    { ...entry, id: randomUUID(), text: businessNote },
    { ...entry, id: randomUUID(), text: 'Authorization: Bearer sk-leakedtoken123' },
    { ...entry, id: randomUUID(), text: 'password=sk-leaked-password-1234' },
    { ...entry, id: randomUUID(), text: model.apiKey },
  ]
  assert.deepEqual(publicSupplements(run, records, request()), [advisory, '本地文件 /home/test/input.txt', businessNote])
})

test(
  'Pi receives an in-memory checkpoint, pages a public answer and acknowledges a queued steer',
  {
    skip: !process.env.HG_CUSTOMIZATION_PI_BIN && 'Set HG_CUSTOMIZATION_PI_BIN to the local Pi SDK executable',
  },
  async (t) => {
    const run = snapshot()
    const records = memory(t)
    const operation = randomUUID()
    run.steps = [
      {
        id: operation,
        tool: 'prepare_trial',
        summary: 'hidden-step-text',
        startedAt: 1,
        endedAt: 2,
        outcome: 'done',
      },
    ]
    run.conversation!.messages.push({
      id: randomUUID(),
      runId: run.id,
      revision: 1,
      sequence: 1,
      state: 'received',
      createdAt: 1,
      text: advisory,
    })
    records.put(run)
    const input = request()
    input.signal = AbortSignal.timeout(30000)
    input.model = {
      ...model,
      model: 'deepseek-flash',
      wireApi: 'openai-completions',
      baseUrl: 'http://127.0.0.1:1/v1',
    }
    input.context = {
      goal: run.goal,
      resume: { publicCases: [{ answer: 'large-answer'.repeat(10000) + 'tail-sentinel' }] },
    }
    let done = false
    input.isDone = () => done
    for (const tool of input.tools)
      tool.parameters = { type: 'object', properties: {}, additionalProperties: false }
    input.tools.find((t) => t.name === 'finish')!.execute = async () => {
      done = true
    }
    const prompts: string[] = []
    let firstTools: string[] = []
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as {
        tools: { function: { name: string } }[]
        messages: { content?: string | { text: string }[] }[]
      }
      const prompt = body.messages
        .flatMap((m) => (Array.isArray(m.content) ? m.content.map((part) => part.text) : m.content))
        .join('\n')
      const turn = prompts.push(prompt)
      if (turn === 1) firstTools = body.tools.map((t) => t.function.name)
      const fn =
        turn === 1
          ? {
              name: 'read_tool_result',
              arguments: JSON.stringify({
                resultRef: prompt.match(/"publicCases":\{[^}]*"resultRef":"([\w-]+)"/)?.[1] ?? 'missing',
                find: 'tail-sentinel',
              }),
            }
          : { name: 'finish', arguments: '{}' }
      const chunk = (delta: unknown, finish_reason: string | null = null) =>
        'data: ' +
        JSON.stringify({
          object: 'chat.completion.chunk',
          id: 'fixture-' + turn,
          model: 'deepseek-flash',
          created: 1,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        '\n\n'
      return new Response(
        chunk({ role: 'assistant', reasoning_content: 'fixture' }) +
          chunk({ tool_calls: [{ index: 0, id: 'call_' + turn, type: 'function', function: fn }] }) +
          chunk({}, 'tool_calls') +
          'data: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    })
    await plannerSession(run, records, 'author', runSession)(input)
    assert.equal(prompts.length, 2)
    assert.ok(firstTools.includes('read_tool_result'))
    assert.ok(prompts[0].includes(operation))
    assert.doesNotMatch(prompts.join(''), /large-answer|hidden-step-text|never-send/)
    assert.match(prompts[1], /tail-sentinel/)
    assert.ok(prompts[1].includes(advisory))
    assert.equal(records.get(run.id)!.conversation!.messages[0].delivery, 'delivered')
  },
)
