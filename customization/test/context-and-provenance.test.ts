import { demoSkill, makeRuntime, makeEngines, passingDeliveryReport, tempDir } from './workflow-fixture.ts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { defineExtension } from '@earendil-works/pi-durable'
import type { Answer, Check, Comparison, Run, Skill } from '../contract.ts'
import { componentDigest } from '../src/components.ts'
import { type Runtime } from '../src/config.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { canSelfDownload, canShareOrRelease } from '../src/controls.ts'
import { continuation, messageForAgent, recipientMessages, undeliveredMessages } from '../src/conversation.ts'
import { publicEvidenceTool, reviewChannel } from '../src/cooperation-review.ts'
import { exchangeDigest } from '../src/cooperation-text.ts'
import { coordinate } from '../src/coordinator.ts'
import { deliverBundle } from '../src/delivery.ts'
import { publicTrialExecutionView } from '../src/diagnosis.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { digest, execution, taskInput } from '../src/execution.ts'
import { assemble } from '../src/field/observations.ts'
import { publicText } from '../src/knowledge-filter.ts'
import type { SessionInput } from '../src/planner.ts'
import { plannerSession, resumeProjection, type PlannerNotice } from '../src/planner-checkpoint.ts'
import { plannerCompaction } from '../src/planner-compaction.ts'
import { modelJSON } from '../src/planner-data.ts'
import { ToolDelivery } from '../src/planner-delivery.ts'
import { plannerNotices } from '../src/planner-notices.ts'
import { PlannerAccessChanged } from '../src/planner-tools.ts'
import { recallProject } from '../src/project-memory.ts'
import { readSharedOriginal } from '../src/public-evidence.ts'
import { Records } from '../src/records.ts'
import { checkEntrySourcePermission, Registry, registryCatalog } from '../src/registry-store.ts'
import { safeOutbound } from '../src/research-privacy.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { piThinking } from '../src/thinking.ts'
import { Workflow } from '../src/workflow.ts'

function makeSessionInput(runtime: Runtime, signal: AbortSignal, overrides: Partial<SessionInput> = {}): SessionInput {
  return {
    model: runtime.planner,
    signal,
    instructions: 'Follow user requirements.',
    context: { goal: 'Route orders cleanly.' },
    tools: [
      {
        name: 'reply_to_user',
        description: 'reply',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({}),
      },
      {
        name: 'finish',
        description: 'finish',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({}),
      },
    ],
    finish: 'finish',
    isDone: () => false,
    ...overrides,
  }
}

function conversationFixture(t: TestContext) {
  const runtime = makeRuntime()
  const records = new Records(':memory:')
  t.after(() => records.close())

  const mAnswered = randomUUID()
  const mReceived = randomUUID()
  const mReadUnconfirmed = randomUUID()
  const mCutoff = randomUUID()

  const convRun: Run = {
    id: 'conv-1',
    projectId: 'conv-proj',
    title: 'Conv',
    goal: 'Base order goal.',
    mode: 'offline',
    stage: 'planning',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    conversation: {
      revision: 1,
      closingCutoffSequence: 3,
      messages: [
        {
          id: mAnswered,
          runId: 'conv-1',
          revision: 1,
          sequence: 1,
          text: 'Background detail A',
          createdAt: 1,
          state: 'answered',
          delivery: 'delivered',
          reply: 'Noted A',
          repliedAt: 2,
        },
        {
          id: mReceived,
          runId: 'conv-1',
          revision: 1,
          sequence: 2,
          text: 'Pending detail B',
          createdAt: 2,
          state: 'received',
        },
        // Critical edge case: state === 'read' WITHOUT delivery === 'delivered' must have NO state gap!
        {
          id: mReadUnconfirmed,
          runId: 'conv-1',
          revision: 1,
          sequence: 3,
          text: 'Read but unconfirmed detail C',
          createdAt: 3,
          state: 'read',
        },
        {
          id: mCutoff,
          runId: 'conv-1',
          revision: 1,
          sequence: 4,
          text: 'Post-cutoff detail D',
          createdAt: 4,
          state: 'received',
          afterClosingCutoff: true,
        },
      ],
    },
  }
  records.put(convRun)

  // Duplicate mAnswered in memory to verify single-copy dedup as well.
  convRun.conversation!.messages.push({ ...convRun.conversation!.messages[0] })
  return { convRun, records, runtime, mAnswered, mReceived, mReadUnconfirmed, mCutoff }
}

test('read messages await delivery confirmation across compaction', async (t) => {
  const { convRun, records, mAnswered, mReceived, mReadUnconfirmed, mCutoff } = conversationFixture(t)
  const undelivered = undeliveredMessages(convRun)
  assert.deepEqual(
    undelivered.map((m) => m.id),
    [mReceived, mReadUnconfirmed],
    'undeliveredMessages must include state=read without delivery=delivered and exclude post-cutoff',
  )

  const rec = recipientMessages(convRun, records)
  assert.deepEqual(
    rec.delivered.map((m) => m.id),
    [mAnswered],
  )
  assert.deepEqual(
    rec.pendingConfirmation.map((m) => m.id),
    [mReceived, mReadUnconfirmed],
    'recipientMessages.pendingConfirmation must have no state gap for state=read without delivery=delivered',
  )
  assert.deepEqual(
    rec.unrepliedIds,
    [mReceived, mReadUnconfirmed],
    'recipientMessages.unrepliedIds must include both received and unconfirmed read messages',
  )

  // plannerCompaction reads live messages consistently, drops stale initial pendingMessages,
  // preserves state=read without delivery=delivered in pendingConfirmationIds & pendingReplyIds,
  // and drops answered/post-cutoff IDs.
  const liveMsgs = [
    {
      id: mAnswered,
      runId: 'conv-1',
      revision: 1,
      sequence: 1,
      text: 'First msg',
      createdAt: 1,
      state: 'received' as const,
      delivery: 'delivered' as const,
    },
    {
      id: mReadUnconfirmed,
      runId: 'conv-1',
      revision: 1,
      sequence: 2,
      text: 'Read unconfirmed msg',
      createdAt: 2,
      state: 'read' as const,
    },
    {
      id: mCutoff,
      runId: 'conv-1',
      revision: 1,
      sequence: 3,
      text: 'Cutoff msg',
      createdAt: 3,
      state: 'received' as const,
      afterClosingCutoff: true,
    },
  ]
  const comp = plannerCompaction({
    tools: [{ name: 'reply_to_user', description: 'reply', parameters: {} }],
    finish: 'finish',
    prompt: JSON.stringify({ goal: 'demo', pendingMessages: [{ messageId: mAnswered, text: 'stale' }] }),
    liveRun: { id: 'conv-1', conversation: { revision: 1, closingCutoffSequence: 2, messages: liveMsgs } },
    liveMessages: () => liveMsgs,
  })
  comp.completed('reply_to_user', { answered: true, messageId: mAnswered })
  const summaryAfterReply = JSON.parse(comp.summary())
  assert.equal(summaryAfterReply.task.pendingMessages, undefined, 'stale initial pendingMessages must never replay')
  assert.deepEqual(
    (summaryAfterReply.task.pendingConfirmationIds as { id: string }[]).map((m) => m.id),
    [mReadUnconfirmed],
  )
  assert.deepEqual(summaryAfterReply.task.pendingReplyIds, [mReadUnconfirmed])
})

test('continuation keeps each earlier message once across multiple hops', async (t) => {
  const { convRun, mReceived } = conversationFixture(t)
  const hop1 = continuation(convRun, [
    {
      id: mReceived,
      runId: 'conv-1',
      revision: 1,
      sequence: 2,
      text: 'Rule update 1',
      createdAt: 2,
      state: 'received',
    },
  ])
  const run2: Run = {
    ...convRun,
    id: 'conv-2',
    goal: hop1.goal,
    conversation: {
      revision: 2,
      messages: [
        {
          id: randomUUID(),
          runId: 'conv-2',
          revision: 2,
          sequence: 1,
          text: 'Background detail A',
          createdAt: 3,
          state: 'answered',
          delivery: 'delivered',
        },
      ],
    },
  }
  const hop2 = continuation(run2, [
    {
      id: randomUUID(),
      runId: 'conv-2',
      revision: 2,
      sequence: 2,
      text: 'Rule update 2',
      createdAt: 4,
      state: 'received',
    },
  ])
  const run3: Run = { ...run2, id: 'conv-3', goal: hop2.goal, conversation: { revision: 3, messages: [] } }
  const hop3 = continuation(run3, [
    {
      id: randomUUID(),
      runId: 'conv-3',
      revision: 3,
      sequence: 1,
      text: 'Rule update 1',
      createdAt: 5,
      state: 'received',
    },
  ])
  assert.equal(hop3.goal.split('Base order goal.').length - 1, 1, 'base goal must appear once')
  assert.equal(hop3.goal.split('用户补充（与之前的要求冲突时以本次说明为准）').length - 1, 1, 'update header must not stack')
  assert.ok(hop3.goal.endsWith('Rule update 1'), 're-stated newest update moves to the end without duplication')
})

test('the closing cutoff limits which messages can be answered', async (t) => {
  const { convRun, records, runtime, mReceived, mCutoff } = conversationFixture(t)
  const cutoffRun: Run = {
    ...convRun,
    id: 'cutoff-run',
    trial: 't1',
    expected: 't1 OK',
    exact: true,
    policy: 'specified',
    conversation: {
      revision: 1,
      closingCutoffSequence: 1,
      messages: [
        {
          id: mReceived,
          runId: 'cutoff-run',
          revision: 1,
          sequence: 1,
          text: 'Before cutoff',
          createdAt: 1,
          state: 'received',
        },
        {
          id: mCutoff,
          runId: 'cutoff-run',
          revision: 1,
          sequence: 2,
          text: 'After cutoff',
          createdAt: 2,
          state: 'received',
          afterClosingCutoff: true,
        },
      ],
    },
  }
  records.put(cutoffRun)
  await coordinate({
    run: cutoffRun,
    records,
    log() {},
    request: { model: runtime.planner, signal: t.signal },
    engines: {
      ...makeEngines(),
      session: async (session) => {
        const call = async (name: string, args: Record<string, unknown>) =>
          JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
        await call('prepare_trial', {})
        const rejected = await call('reply_to_user', { messageId: mCutoff, reply: 'Should reject post-cutoff' })
        assert.ok(rejected.error, 'reply_to_user must reject post-cutoff message')
        const accepted = await call('reply_to_user', { messageId: mReceived, reply: 'Replied to pre-cutoff' })
        assert.equal(accepted.answered, true)
        await call('finish', { candidate: 0, reason: 'Done', recommendation: 'keep' })
      },
    },
    tasks: {
      history: [],
      trial: async () => ({
        kind: 'development',
        source: 'user',
        check: { label: 't', purpose: 't', prompt: 't1', expected: 't1 OK', match: 'exact' },
      }),
      probe: async () => assert.fail('unexpected probe'),
    },
    original: async (c) => {
      c.original = { output: 't1 OK', durationMs: 1, skillRead: null }
      c.originalVerdict = { status: 'pass', reason: 'ok' }
    },
    candidate: async () => assert.fail('unexpected candidate'),
  })
  assert.equal(cutoffRun.conversation?.messages.find((m) => m.id === mCutoff)?.reply, undefined)
  assert.equal(cutoffRun.conversation?.messages.find((m) => m.id === mReceived)?.reply, 'Replied to pre-cutoff')
})

test('a pending user reply reaches the first turn after resume', async (t) => {
  const dir = tempDir(t, 'hg-turn1-')
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => records.close())
  const runtime = makeRuntime()

  const answerMsgId = randomUUID()
  const answerMsg = {
    id: answerMsgId,
    runId: 'turn1-run',
    revision: 1,
    sequence: 1,
    inReplyTo: 'When both flags appear, which wins?',
    text: 'Priority flag always wins over pickup.',
    createdAt: 10,
    state: 'received' as const,
    resolvesClarification: true,
  }
  const run: Run = {
    id: 'turn1-run',
    projectId: 'turn1-proj',
    title: 'Turn 1 Reply',
    goal: 'Route orders accurately',
    mode: 'offline',
    stage: 'planning',
    resumable: true,
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    executionEpoch: 2,
    createdAt: 1,
    updatedAt: 10,
    activities: [],
    conversation: {
      revision: 1,
      messages: [answerMsg],
    },
  }
  records.put(run)

  const baseInput = makeSessionInput(runtime, t.signal, {
    context: {
      goal: run.goal,
      pendingMessages: [messageForAgent(answerMsg)],
    },
  })

  // 1. resumeProjection preserves the pre-start undelivered user reply in context.pendingMessages.
  const projected = resumeProjection(run, 'author', baseInput, records)
  const projectedCtx = projected.context as Record<string, unknown>
  assert.deepEqual(
    (projectedCtx.pendingMessages as { messageId: string; text: string }[]).map((m) => [m.messageId, m.text]),
    [[answerMsgId, answerMsg.text]],
    'resumeProjection must preserve pre-start undelivered reply in context.pendingMessages',
  )
  assert.equal(projectedCtx.userSupplements, undefined, 'unconfirmed pre-start message must not be treated as already delivered')
  assert.deepEqual(
    (projectedCtx.pendingConfirmationIds as { id: string }[]).map((m) => m.id),
    [answerMsgId],
  )
  assert.deepEqual(projectedCtx.pendingReplyIds, [answerMsgId])

  // 2. plannerNotices emits mode: 'initial' with NO duplicate 'steer', and does NOT mark delivery='delivered' prematurely.
  const notices = plannerNotices(run, records, 'author', { ...baseInput, ...projected })
  t.after(() => notices.close())

  const emitted: PlannerNotice[] = []
  notices.bindings.subscribeNotices((notice) => emitted.push(notice))

  assert.equal(emitted.length, 1, 'must emit exactly one initial notice without duplicate steer')
  assert.equal(emitted[0]!.id, answerMsgId)
  assert.equal(emitted[0]!.mode, 'initial')
  assert.match(emitted[0]!.text, /Priority flag always wins over pickup/)

  // Even if another DB notification fires while in-flight, no duplicate steer is emitted.
  records.mutateRun(run.id, (live) => {
    live.activities.push({ at: 11, role: 'service', text: 'unrelated-watch-tick' })
    return { result: undefined, persist: true }
  })
  assert.equal(emitted.length, 1, 'in-flight initial notice must not duplicate as steer')

  // Crucially, delivery must NOT be marked 'delivered' before onNoticeDelivered runs!
  assert.equal(records.get(run.id)!.conversation?.messages[0]?.delivery, undefined)
  assert.equal(run.conversation!.messages[0]!.delivery, undefined)

  // 3. If resetUnconfirmed() runs before confirmation (e.g. first turn failed before sending),
  //    the message retries with mode: 'steer' and still waits for onNoticeDelivered!
  notices.resetUnconfirmed()
  assert.equal(emitted.length, 2)
  assert.equal(emitted[1]!.id, answerMsgId)
  assert.equal(emitted[1]!.mode, 'steer', 'unconfirmed initial notice must retry as steer after resetUnconfirmed()')
  assert.equal(records.get(run.id)!.conversation?.messages[0]?.delivery, undefined)

  // 4. Confirming delivery persists delivery: 'delivered' in DB and live run; subsequent resetUnconfirmed() does NOT re-emit.
  notices.bindings.onNoticeDelivered(answerMsgId)
  const storedAfter = records.get(run.id)!.conversation!.messages.find((m) => m.id === answerMsgId)!
  assert.equal(storedAfter.delivery, 'delivered')
  assert.equal(storedAfter.state, 'read')
  assert.ok(typeof storedAfter.deliveredAt === 'number')
  assert.equal(run.conversation!.messages.find((m) => m.id === answerMsgId)!.delivery, 'delivered')

  notices.resetUnconfirmed()
  assert.equal(emitted.length, 2, 'confirmed message must never re-emit after resetUnconfirmed()')

  // 5. A new mid-session message arriving later is emitted directly as mode: 'steer'.
  const midMsgId = randomUUID()
  records.mutateRun(run.id, (live) => {
    live.conversation!.messages.push({
      id: midMsgId,
      runId: run.id,
      revision: 1,
      sequence: 2,
      text: 'Mid-session clarification.',
      createdAt: 20,
      state: 'received',
    })
    return { result: undefined, persist: true }
  })
  assert.equal(emitted.length, 3)
  assert.equal(emitted[2]!.id, midMsgId)
  assert.equal(emitted[2]!.mode, 'steer')
})

test('peer discovery exposes usable inputs and prevents replay of external operations', async (t) => {
  const prevResearch = process.env.HG_CUSTOMIZATION_RESEARCH
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  t.after(() => {
    if (prevResearch === undefined) delete process.env.HG_CUSTOMIZATION_RESEARCH
    else process.env.HG_CUSTOMIZATION_RESEARCH = prevResearch
  })

  const dir = tempDir(t, 'hg-peer-tools-')
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => records.close())
  const runtime = makeRuntime()

  // Unrestricted run so discovery tools + external research tools + run_public_research + run_review_trial are all registered.
  const run: Run = {
    id: 'peer-tools-run',
    projectId: 'peer-tools-proj',
    title: 'Peer Tools',
    goal: 'Inspect peer tool schemas and replay safety',
    goalAllowOutboundSearch: true,
    mode: 'offline',
    stage: 'planning',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 1,
    activities: [],
    collaboration: { exchanges: [] },
    materialGroups: [
      {
        id: 'development-inputs',
        label: 'Dev',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: true,
        allowDistribution: true,
        caseCount: 0,
      },
    ],
    outboundPolicy: { remoteModel: true, toolNetwork: true, hostedSearch: true, updatedAt: 1 },
  }
  records.put(run)

  const catalog = new RunCatalog([], run.projectId, 'codex', undefined, records)
  const meter = defineExtension({ name: 'test-meter' })
  const channel = reviewChannel(
    {
      run,
      records,
      catalog,
      directory: join(dir, 'coop'),
      log() {},
      runTrial: async () => ({ prompt: 'p' }),
      rawSession: async () => {},
      request: { model: runtime.planner, signal: t.signal },
    },
    runtime.planner.apiKey,
    runtime.planner.model,
    meter,
    piThinking('default'),
    undefined,
    new Set(),
    t.signal,
  )
  t.after(() => channel.close())

  assert.equal(channel.restricted, false, 'run must be unrestricted so peer discovery and research tools are enabled')

  const reviewerTools = channel.reviewer.tools ?? []
  const byName = new Map(reviewerTools.map((tool) => [tool.name, tool]))

  for (const [name, field] of [
    ['search_plugins', 'query'],
    ['inspect_plugin', 'id'],
    ['import_plugin', 'inspectionId'],
  ]) {
    const tool = byName.get(name)
    assert.ok(tool, name)
    const schema = tool.parameters as { required?: string[]; properties?: Record<string, unknown> }
    assert.ok(schema.required?.includes(field), name)
    assert.ok(Object.hasOwn(schema.properties ?? {}, field), name)
  }
  const importParams = byName.get('import_plugin')!.parameters as {
    required?: string[]
    properties?: Record<string, unknown>
  }
  assert.ok(Object.hasOwn(importParams.properties ?? {}, 'subdirs'))
  const unsafeReplayTools = [
    'run_review_trial',
    'run_public_research',
    'record_review_finding',
    'recompute_records',
    'import_plugin',
    'search_plugins',
    'inspect_plugin',
    'search_web',
    'fetch_source',
    'download_source',
    'read_source',
    'analyze_python',
  ]
  for (const name of unsafeReplayTools) {
    const tool = byName.get(name) as { name: string; replay?: string } | undefined
    assert.ok(tool, `expected peer tool ${name} to be registered`)
    assert.notEqual(tool.replay, 'safe', `${name} must NOT set replay: 'safe'`)
  }
  const publicWeb = byName.get('search_public_web') as { replay?: string } | undefined
  if (publicWeb) assert.notEqual(publicWeb.replay, 'safe', 'search_public_web must NOT set replay: safe')
  assert.equal((byName.get('read_review_material') as { replay?: string })?.replay, 'safe')
})

test('delivery credits only complete records covered by verified byte ranges', () => {
  const delivery = new ToolDelivery()
  delivery.stage({ model: 'offline', stream: false, messages: [] }) // mark connected
  const rec1 = { cite: 'E1C', data: 'x'.repeat(120) }
  const rec2 = { cite: 'E2C', data: 'y'.repeat(120) }
  const fullPayload = modelJSON({ records: [rec1, rec2] })
  const fullBytes = Buffer.byteLength(fullPayload)
  const fullSha = createHash('sha256').update(fullPayload).digest('hex')
  const credited: string[] = []
  delivery.expect(rec1, () => credited.push('E1C'))
  delivery.expect(rec2, () => credited.push('E2C'))

  // Truncated output never credits delivery.
  delivery.stage({
    model: 'offline',
    stream: false,
    messages: [{ role: 'tool', tool_call_id: 'call-trunc', content: JSON.stringify({ ...rec1, truncated: true }) }],
  })
  delivery.finish(true)
  assert.deepEqual(credited, [])

  // Jump-read slice covering ONLY complete rec2 credits ONLY E2C (not partial E1C).
  const rec2Start = Buffer.byteLength(fullPayload.slice(0, fullPayload.indexOf('{"cite":"E2C"')))
  const jumpContent = Buffer.from(fullPayload, 'utf8').subarray(rec2Start).toString('utf8')
  const ref = randomUUID()
  delivery.stage({
    model: 'offline',
    stream: false,
    messages: [
      {
        role: 'tool',
        tool_call_id: 'call-jump',
        content: JSON.stringify({
          resultRef: ref,
          sourceTool: 'inspect_records',
          sha256: fullSha,
          offset: rec2Start,
          bytes: fullBytes,
          content: jumpContent,
        }),
      },
    ],
  })
  delivery.finish(true)
  assert.deepEqual(credited, ['E2C'])
  assert.deepEqual(delivery.deliveredRanges(ref, fullSha), [[rec2Start, fullBytes]])

  // Remaining prefix completes [0, fullBytes) with matching sha256 -> credits E1C too.
  const prefixContent = Buffer.from(fullPayload, 'utf8').subarray(0, rec2Start).toString('utf8')
  delivery.stage({
    model: 'offline',
    stream: false,
    messages: [
      {
        role: 'tool',
        tool_call_id: 'call-prefix',
        content: JSON.stringify({
          resultRef: ref,
          sourceTool: 'inspect_records',
          sha256: fullSha,
          offset: 0,
          nextOffset: rec2Start,
          bytes: fullBytes,
          content: prefixContent,
        }),
      },
    ],
  })
  delivery.finish(true)
  assert.deepEqual(credited, ['E2C', 'E1C'])
  assert.deepEqual(delivery.deliveredRanges(ref, fullSha), [[0, fullBytes]])

  // Tampered sha256 covering [0, bytes) never credits delivery.
  const deliveryBad = new ToolDelivery()
  deliveryBad.stage({ model: 'offline', stream: false, messages: [] })
  const recBad = { cite: 'E3C', data: 'z'.repeat(80) }
  const badPayload = modelJSON({ records: [recBad] })
  let badCredited = false
  deliveryBad.expect(recBad, () => {
    badCredited = true
  })
  deliveryBad.stage({
    model: 'offline',
    stream: false,
    messages: [
      {
        role: 'tool',
        tool_call_id: 'call-bad-sha',
        content: JSON.stringify({
          resultRef: randomUUID(),
          sourceTool: 'inspect_records',
          sha256: '0'.repeat(64),
          offset: 0,
          bytes: Buffer.byteLength(badPayload),
          content: badPayload,
        }),
      },
    ],
  })
  deliveryBad.finish(true)
  assert.equal(badCredited, false, 'mismatched sha256 on full byte range must never credit delivery')
})

test('paged reads bind public evidence, review materials and originals to their digest', async (t) => {
  const runtime = makeRuntime()
  const dir = tempDir(t, 'hg-digest-')
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => records.close())
  const reviewRun: Run = {
    id: 'rev-mat-run',
    projectId: 'rev-mat-proj',
    title: 'Review Material',
    goal: 'Review material digest test ' + 'A'.repeat(6500),
    mode: 'offline',
    stage: 'planning',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    conversation: { revision: 1, messages: [] },
    collaboration: { exchanges: [] },
    materialGroups: [
      {
        id: 'group-u',
        label: 'User Private',
        purpose: 'user_only',
        releaseTiming: 'explicit_user_share',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: false,
        caseCount: 1,
      },
    ],
  }
  const exId = '1/0/ex-digest'
  const exchange = {
    id: exId,
    revision: 1,
    candidate: 0,
    question: 'Check material',
    grants: [],
    responseGrants: [],
    requestedAt: 1,
    exchangeDigest: '',
  }
  exchange.exchangeDigest = exchangeDigest(reviewRun, exchange)
  reviewRun.collaboration!.exchanges.push(exchange)

  const shareId = 'share-orig-1'
  const longOutput = 'HEAD-' + 'B'.repeat(900) + '-TAIL-MARKER-99'
  reviewRun.sharedUserMaterials = [
    {
      id: shareId,
      sourceRunId: reviewRun.id,
      groupId: 'group-u',
      caseId: 'u-case-1',
      sharedAt: 5,
      sharedBy: 'user',
      includeResult: true,
      case: { prompt: 'Private check prompt', expected: 'OK', exact: true },
      originalAvailable: true,
    },
  ]
  records.put(reviewRun)
  records.saveSharedOriginal({
    shareId,
    sourceRunId: reviewRun.id,
    groupId: 'group-u',
    caseId: 'u-case-1',
    sharedAt: 5,
    sharedBy: 'user',
    includeResult: true,
    case: { prompt: 'Private check prompt', expected: 'OK', exact: true },
    result: {
      status: 'fail',
      reason: 'Mismatch at tail',
      method: 'deterministic',
      targetKind: 'candidate',
      targetCandidate: 1,
      checkedAt: 5,
      candidate: { output: longOutput, durationMs: 3, skillRead: true },
    },
  })

  const evidenceReader = publicEvidenceTool({ run: reviewRun, records, log() {} }, runtime.planner.apiKey)
  const page1 = (await evidenceReader.execute({ candidate: 0, offset: 0, length: 1000 })) as {
    next?: number
    digest?: string
  }
  assert.ok(page1.next && page1.digest)
  const badDigest = (await evidenceReader.execute({ candidate: 0, offset: page1.next, digest: '0'.repeat(64) })) as {
    error?: string
  }
  assert.ok(badDigest.error, 'read_public_evidence must reject mismatched digest')
  const goodPage2 = (await evidenceReader.execute({
    candidate: 0,
    offset: page1.next,
    digest: page1.digest,
    length: 1000,
  })) as {
    error?: string
    text?: string
  }
  assert.equal(goodPage2.error, undefined)
  assert.ok(goodPage2.text)

  const dummyMeter = defineExtension({ name: 'test-meter' })
  const channel = reviewChannel(
    { run: reviewRun, records, directory: join(dir, 'chan'), log() {} },
    runtime.planner.apiKey,
    runtime.planner.model,
    dummyMeter,
    piThinking('default'),
  )
  t.after(() => channel.close())
  const reviewTool = channel.reviewer.tools?.find((tool) => tool.name === 'read_review_material')
  assert.ok(reviewTool)
  const mockApi = {
    conversationId: 1,
    commit: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        doc: async () => ({ run: { inputs: [1] } }),
        submission: async () => ({ type: 'input', status: 'placed', requestId: exId }),
      }),
  }
  const rPage1 = await (reviewTool as { execute: Function }).execute({ offset: 0, length: 1000 }, mockApi, {})
  assert.equal(rPage1.isError, false)
  const parsedR1 = JSON.parse(rPage1.output[0].text) as { next: number; digest: string }
  const rBad = await (reviewTool as { execute: Function }).execute({ offset: parsedR1.next, digest: 'f'.repeat(64) }, mockApi, {})
  assert.equal(rBad.isError, true, 'read_review_material must reject mismatched digest')
  const rGood = await (reviewTool as { execute: Function }).execute({ offset: parsedR1.next, digest: parsedR1.digest, length: 1000 }, mockApi, {})
  assert.equal(rGood.isError, false)

  const sPage1 = readSharedOriginal(reviewRun, records, { shareId, part: 'output', offset: 0, length: 500 }, runtime.planner.apiKey)
  assert.equal(sPage1.ok, true)
  if (!sPage1.ok) assert.fail('expected page 1 ok')
  const sSha = String(sPage1.data.sha256)
  const sNext = Number(sPage1.data.next)
  assert.ok(sSha.length === 64 && sNext === 500)

  const sBad = readSharedOriginal(
    reviewRun,
    records,
    { shareId, part: 'output', offset: sNext, length: 600, digest: 'a'.repeat(64) },
    runtime.planner.apiKey,
  )
  assert.equal(sBad.ok, false)
  if (!sBad.ok) assert.equal(sBad.statusCode, 409, 'readSharedOriginal must reject mismatched digest with 409')

  const sGood = readSharedOriginal(reviewRun, records, { shareId, part: 'output', offset: sNext, length: 600, digest: sSha }, runtime.planner.apiKey)
  assert.equal(sGood.ok, true)
  if (sGood.ok) {
    assert.match(String(sGood.data.text), /TAIL-MARKER-99/, 'paginated readSharedOriginal must return exact tail')
    assert.equal(sGood.data.next, null)
  }
})

test('revoking a parent material changes child visibility, live access and resume state', async (t) => {
  const dir = tempDir(t, 'hg-prov-')
  const prevDir = process.env.HG_CUSTOMIZATION_DIR
  const prevProjLib = process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
  process.env.HG_CUSTOMIZATION_DIR = dir
  delete process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
  t.after(() => {
    if (prevDir === undefined) delete process.env.HG_CUSTOMIZATION_DIR
    else process.env.HG_CUSTOMIZATION_DIR = prevDir
    if (prevProjLib === undefined) delete process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
    else process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY = prevProjLib
  })

  const runtime = makeRuntime()
  const records = new Records(join(dir, 'customization.sqlite'))
  const msgId = randomUUID()
  const readyToRevise = Promise.withResolvers<void>()
  let sessionCount = 0
  const engines = makeEngines({
    session: async (session) => {
      const call = async (name: string, args: Record<string, unknown> = {}) =>
        JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
      if (++sessionCount === 1) {
        await readyToRevise.promise
        await call('request_revision', { messageIds: [msgId], reply: 'Advancing revision.' })
        return
      }
      await call('prepare_trial', {})
      await call('finish', { candidate: 0, reason: 'Done', recommendation: 'keep' })
    },
  })
  const flow = new Workflow(runtime, records, engines)
  t.after(async () => {
    await flow.close()
    records.close()
  })

  const parent = flow.start({
    goal: 'Carry-forward and cross-run live revocation test',
    policy: 'specified',
    trial: 't0',
    expected: 't0 OK',
    exact: true,
    materialGroups: [
      {
        id: 'group-a',
        label: 'Group A',
        purpose: 'user_only',
        cases: [{ prompt: 'UA-1', expected: 'OK', exact: true }],
      },
      {
        id: 'group-b',
        label: 'Group B',
        purpose: 'user_only',
        cases: [{ prompt: 'UB-1', expected: 'OK', exact: true }],
      },
    ],
  })
  const groupACases = records.userVerificationCases(parent.id).filter((c) => c.groupId === 'group-a')
  assert.equal(groupACases.length, 1)
  flow.updateRunControls(parent.id, {
    action: 'share_user_cases',
    caseIds: [groupACases[0]!.id],
    includeResult: false,
    note: 'Share UA-1 directly',
  })
  flow.message(parent.id, { operationId: msgId, text: 'Minor rule clarification for revision 2.' })
  readyToRevise.resolve()

  let settledParent = records.get(parent.id)!
  for (let i = 0; i < 100 && !settledParent.conversation?.nextRunId; i++) {
    await new Promise((r) => setTimeout(r, 20))
    settledParent = records.get(parent.id)!
  }
  const childId = settledParent.conversation?.nextRunId
  assert.ok(childId, 'request_revision must spawn child run')
  // Wait for child run to settle before mutating for field assembly test.
  for (let i = 0; i < 100 && !['ready', 'unchanged', 'failed', 'paused'].includes(records.get(childId)!.stage); i++) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const child = records.get(childId)!
  assert.equal(
    child.materialGroups?.some((g) => g.id === 'shared-user-materials'),
    false,
    'must never create synthetic shared-user-materials group',
  )
  assert.ok(
    child.developmentCases?.some(
      (d) => d.sharedFromUserVerification?.sourceRunId === parent.id && d.sharedFromUserVerification?.sourceGroupId === 'group-a',
    ),
    'shared case carries direct upstream provenance',
  )

  // Attach a sealed cross-run comparison referencing parent's unrevoked group-a onto a field-ready copy of child.
  const envRoot = tempDir(t, 'hg-obs-env-')
  const sharedCheck: Check = { label: 'shared-ua', purpose: 'shared', prompt: 'UA-1', match: 'exact', expected: 'OK' }
  const crossRow: Comparison = {
    kind: 'development',
    source: 'user',
    materialGroupId: 'group-a',
    sourceRunId: parent.id,
    check: sharedCheck,
  }
  const execVersion = digest(['candidate', sharedCheck.prompt])
  const savedWork = await runWorkspace(
    {
      root: envRoot,
      projectId: child.projectId!,
      version: execVersion,
      operationId: 'exec-x-1',
      attemptId: 'exec-x-1',
      prompt: sharedCheck.prompt,
    },
    () => ({ output: 'OK', skillRead: true }),
  )
  const crossAnswer: Answer = { ...savedWork.answer, durationMs: 2 }
  crossRow.candidate = crossAnswer
  crossRow.candidateVerdict = { status: 'pass', reason: 'ok' }
  crossRow.candidateOnly = true
  crossRow.executionIds = { candidate: 'exec-x-1' }

  const fieldChild: Run = {
    ...child,
    id: 'field-cross-child',
    stage: 'planning',
    skills: [demoSkill],
    selectedAttempt: 1,
    comparisons: [crossRow],
    executionHistory: [
      {
        id: 'exec-x-1',
        version: execVersion,
        side: 'candidate',
        receipt: savedWork.receipt,
        scope: 'development',
        revision: child.conversation?.revision ?? 1,
        input: taskInput(sharedCheck),
        task: sharedCheck.label,
        at: 1,
        environment: digest('env'),
        status: 'completed',
        components: digest([demoSkill].map(componentDigest)),
        answerDigest: digest(crossAnswer),
      },
    ],
  }
  records.put(fieldChild)

  // Unrevoked cross-run shared material MUST stay visible in assemble() (verifying no fail-closed regression!).
  const snapBefore = assemble(fieldChild, { root: envRoot, baseline: [], records })
  assert.equal(snapBefore.index.list[0]?.inspectable, true, 'unrevoked cross-run shared material must stay visible in assemble()')
  assert.equal(snapBefore.index.list[0]?.revoked, undefined)
  assert.equal(snapBefore.index.list[0]?.status, 'pass')
  const inspectedBefore = await snapBefore.inspect('E1C', ['input', 'answer'])
  assert.equal((inspectedBefore.answer as { output: string }).output, 'OK')

  // Checkpoint identity before revocation + live plannerSession beforeSend check.
  const projInput = makeSessionInput(runtime, t.signal)
  const cpBefore = resumeProjection(fieldChild, 'author', projInput, records)
  assert.ok(cpBefore.checkpoint?.identity)

  let midSessionBeforeSend: (() => void) | undefined
  const gateSession = Promise.withResolvers<void>()
  const sessionReady = Promise.withResolvers<void>()
  const wrappedSession = plannerSession(fieldChild, records, 'author', async (session) => {
    midSessionBeforeSend = session.beforeSend
    sessionReady.resolve()
    await gateSession.promise
  })
  const runningSession = wrappedSession(projInput)
  await sessionReady.promise
  assert.doesNotThrow(() => midSessionBeforeSend?.(), 'unrevoked upstream shared material must remain authorized mid-session')

  // NOW revoke upstream source group-a on parent!
  flow.updateRunControls(parent.id, { action: 'revoke_material', groupId: 'group-a', reason: 'upstream revoked' })

  const snapAfter = assemble(fieldChild, { root: envRoot, baseline: [], records })
  assert.equal(snapAfter.index.list[0]?.revoked, true, 'revoking upstream source run must immediately exclude material from assemble()')
  assert.equal(snapAfter.index.list[0]?.inspectable, false)
  assert.equal(snapAfter.index.list[0]?.status, 'unknown')

  const childViewAfterRevoke = consoleSnapshot(records.get(childId)!, runtime, records)
  assert.equal(
    childViewAfterRevoke.developmentCases?.some((d) => d.case.prompt === 'UA-1') ?? false,
    false,
    'live upstream revocation must hide carried shared case on child view',
  )

  const cpAfter = resumeProjection(fieldChild, 'author', projInput, records)
  assert.notEqual(cpAfter.checkpoint?.identity, cpBefore.checkpoint?.identity, 'upstream revocation must change resumeProjection checkpoint identity')
  assert.throws(() => midSessionBeforeSend?.(), PlannerAccessChanged, 'upstream revocation must trigger PlannerAccessChanged on live session')
  gateSession.resolve()
  await runningSession

  const parent2: Run = {
    ...records.get(parent.id)!,
    id: 'inherit-parent',
    projectId: 'inherit-proj',
    stage: 'unchanged',
    conversation: { revision: 1, messages: [] },
    materialGroups: [
      {
        id: 'development-inputs',
        label: 'Dev',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: true,
        caseCount: 1,
      },
      {
        id: 'group-a',
        label: 'Group A',
        purpose: 'user_only',
        releaseTiming: 'explicit_user_share',
        mandatory: true,
        allowOutboundSearch: false,
        allowDistribution: false,
        caseCount: 1,
      },
      {
        id: 'group-b',
        label: 'Group B',
        purpose: 'user_only',
        releaseTiming: 'explicit_user_share',
        mandatory: true,
        allowOutboundSearch: false,
        allowDistribution: false,
        caseCount: 1,
      },
    ],
  }
  records.enqueue(undefined, () => parent2, undefined, [
    {
      id: 'group-a#1',
      groupId: 'group-a',
      index: 1,
      mandatory: true,
      case: { prompt: 'OLD-A', expected: 'OK', exact: true },
    },
    {
      id: 'group-b#1',
      groupId: 'group-b',
      index: 2,
      mandatory: true,
      case: { prompt: 'KEEP-B', expected: 'OK', exact: true },
    },
  ])
  const contChild = flow.start({
    parentId: parent2.id,
    goal: 'Replace group-a only',
    policy: 'specified',
    trial: 't1',
    expected: 't1 OK',
    exact: true,
    materialGroups: [
      {
        id: 'group-a',
        label: 'Group A v2',
        purpose: 'user_only',
        cases: [{ prompt: 'NEW-A', expected: 'OK', exact: true }],
      },
    ],
  })
  assert.deepEqual(
    records.userVerificationCases(contChild.id).map((c) => [c.groupId, c.case.prompt]),
    [
      ['group-a', 'NEW-A'],
      ['group-b', 'KEEP-B'],
    ],
  )
  await flow.pause(contChild.id)
})

function provenanceStore(t: TestContext) {
  const dir = tempDir(t, 'hg-prov-')
  const prevDir = process.env.HG_CUSTOMIZATION_DIR
  const prevProjLib = process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
  process.env.HG_CUSTOMIZATION_DIR = dir
  delete process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
  t.after(() => {
    if (prevDir === undefined) delete process.env.HG_CUSTOMIZATION_DIR
    else process.env.HG_CUSTOMIZATION_DIR = prevDir
    if (prevProjLib === undefined) delete process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
    else process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY = prevProjLib
  })

  const runtime = makeRuntime()
  const records = new Records(join(dir, 'customization.sqlite'))
  t.after(() => records.close())
  return { dir, records, runtime }
}

async function registrySource(t: TestContext) {
  const { dir, records, runtime } = provenanceStore(t)
  const archive = await deliverBundle([demoSkill], '1.0.0', t.signal, async () => {}, { harness: 'codex' })
  const sha = createHash('sha256').update(archive).digest('hex')
  const sourceRun: Run = {
    id: 'reg-src-run',
    projectId: 'reg-proj',
    title: 'Reg Source',
    goal: 'Publish skill',
    mode: 'offline',
    stage: 'ready',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    skill: demoSkill,
    skills: [demoSkill],
    delivery: {
      status: 'ready',
      archiveSha256: sha,
      install: 'pass',
      smoke: 'pass',
      remove: 'pass',
      report: passingDeliveryReport(sha),
    },
    materialGroups: [
      {
        id: 'development-inputs',
        label: 'Dev',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: true,
        caseCount: 1,
      },
    ],
  }
  return { dir, records, runtime, sourceRun, archive, sha }
}

test('revocation takes effect in the catalog, registry and project memory', async (t) => {
  const { records, runtime, sourceRun, archive, sha } = await registrySource(t)
  const flow = new Workflow(runtime, records, makeEngines())
  try {
    const consumerRun: Run = {
      ...sourceRun,
      id: 'reg-consumer-run',
      stage: 'planning',
      delivery: undefined,
      skill: undefined,
      skills: undefined,
    }
    records.put(sourceRun, archive)
    records.put(consumerRun)

    const reg = new Registry(records)
    t.after(() => reg.close())
    const [draftKey] = reg.draft(
      { kind: 'run', source: sourceRun.id, scope: 'private' },
      [
        {
          skill: demoSkill,
          source: sourceRun.id,
          sha256: sha,
          componentSha256: componentDigest(demoSkill),
          author: 'tester',
          license: 'MIT',
        },
      ],
      'reg-proj',
      'reg-proj',
    )
    assert.ok(draftKey)
    assert.equal(reg.change(draftKey, 'published', 'reg-proj'), true)
    const publishedEntry = reg.get(draftKey, 'reg-proj', records)!.entry
    const publishedId = publishedEntry.id

    assert.equal(checkEntrySourcePermission(publishedEntry, records, 'private').allowed, true)
    const initialEntries = registryCatalog('reg-proj', { records })
    assert.ok(initialEntries.some((e) => e.id === publishedId))
    const runCatalog = new RunCatalog(initialEntries, 'reg-proj', 'codex', undefined, records)
    assert.equal(runCatalog.read(publishedId).name, demoSkill.name)
    assert.equal(
      recallProject(consumerRun, records, { runId: sourceRun.id }).records.length,
      1,
      'unrevoked completed source run must be visible in project memory',
    )

    // Revoke source run's development-inputs -> Registry, RunCatalog, and project-memory block immediately!
    flow.updateRunControls(sourceRun.id, {
      action: 'revoke_material',
      groupId: 'development-inputs',
      reason: 'revoked source',
    })
    assert.equal(checkEntrySourcePermission(publishedEntry, records, 'private').allowed, false)
    assert.equal(
      registryCatalog('reg-proj', { records }).some((e) => e.id === publishedId),
      false,
    )
    assert.equal(
      runCatalog.entries().some((e) => e.id === publishedId),
      false,
    )
    assert.throws(() => runCatalog.read(publishedId))
    assert.equal(
      recallProject(consumerRun, records, { runId: sourceRun.id }).records.length,
      0,
      'revoked source run must be excluded immediately from project-memory recallProject',
    )
  } finally {
    await flow.close()
  }
})

test('release respects licenses on both the source and derived components', async (t) => {
  const { sourceRun } = await registrySource(t)
  const makeShareRun = (skill: Skill): Run => ({
    ...sourceRun,
    id: 'license-run',
    materialGroups: [
      {
        id: 'development-inputs',
        label: 'Dev',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: true,
        allowDistribution: true,
        caseCount: 0,
      },
    ],
    skill,
    skills: [skill],
  })
  const permissiveOrigin = {
    id: 'local/order-router@1.0.0',
    version: '1.0.0',
    author: 'author',
    source: 'https://example.invalid/local',
    license: 'MIT',
  }
  const allowedDual = makeShareRun({
    ...demoSkill,
    origin: permissiveOrigin,
    derivedFrom: {
      id: 'upstream/base@1.0.0',
      version: '1.0.0',
      author: 'upstream',
      source: 'https://example.invalid/upstream',
      license: 'Apache-2.0',
    },
  })
  assert.equal(canShareOrRelease(allowedDual, undefined, 'project').allowed, true)
  assert.equal(canShareOrRelease(allowedDual, undefined, 'public').allowed, true)

  for (const [label, derivedFrom] of [
    ['restrictive derivedFrom license', { id: 'up/r@1', version: '1', author: 'u', source: 'https://example.invalid/r', license: 'proprietary' }],
    ['unknown derivedFrom license', { id: 'up/u@1', version: '1', author: 'u', source: 'https://example.invalid/u', license: 'unknown' }],
    ['missing derivedFrom license', { id: 'up/m@1', version: '1', author: 'u', source: 'https://example.invalid/m' }],
    [
      'trialOnly derivedFrom',
      {
        id: 'up/t@1',
        version: '1',
        author: 'u',
        source: 'https://example.invalid/t',
        license: 'MIT',
        trialOnly: true as const,
      },
    ],
  ] as const) {
    const blocked = makeShareRun({
      ...demoSkill,
      origin: permissiveOrigin,
      derivedFrom: { ...derivedFrom },
    })
    assert.equal(canShareOrRelease(blocked, undefined, 'project').allowed, false, `${label} must block project sharing`)
    assert.equal(canShareOrRelease(blocked, undefined, 'public').allowed, false, `${label} must block public release`)
    if (derivedFrom.trialOnly) {
      assert.equal(canSelfDownload(blocked, undefined).allowed, false, 'trialOnly derivedFrom must also block selfDownload')
    }
  }
})

test('a trial-only component remains restricted after registry export', async (t) => {
  const { records } = await registrySource(t)
  const reg = new Registry(records)
  const trialOnlySkill: Skill = {
    ...demoSkill,
    name: 'trial-plugin',
    markdown: '---\nname: trial-plugin\ndescription: Trial only plugin.\n---\nTrial body.\n',
    origin: {
      id: 'remote-trial/trial-plugin@1.0.0',
      version: '1.0.0',
      author: 'vendor',
      source: 'https://example.invalid/trial-plugin',
      trialOnly: true,
    },
  }
  const [trialPrivateKey] = reg.draft(
    { kind: 'local', source: 'local-trial', scope: 'private' },
    [
      {
        skill: trialOnlySkill,
        source: 'local-trial',
        sha256: createHash('sha256').update(trialOnlySkill.markdown).digest('hex'),
        componentSha256: componentDigest(trialOnlySkill),
        author: 'vendor',
        license: 'MIT',
      },
    ],
    'reg-proj',
  )
  assert.ok(trialPrivateKey)
  const trialDetail = reg.get(trialPrivateKey, 'reg-proj', records)!
  assert.equal(trialDetail.entry.trialOnly, true)
  assert.equal(trialDetail.skill.origin?.trialOnly, true, 'portable() must preserve trialOnly: true on stored skill origin')
  assert.equal(checkEntrySourcePermission(trialDetail.entry, records, 'project').allowed, false, 'trialOnly must block project scope')
  assert.equal(checkEntrySourcePermission(trialDetail.entry, records, 'public').allowed, false, 'trialOnly must block public scope')
  assert.equal(reg.change(trialPrivateKey, 'published', 'reg-proj'), true)
  const privateCatalogEntry = registryCatalog('reg-proj', { records }).find((e) => e.id === trialDetail.entry.id)
  assert.equal(privateCatalogEntry?.trialOnly, true, 'portable() must preserve trialOnly: true in published CatalogEntry')

  const [trialProjectKey] = reg.draft(
    { kind: 'local', source: 'local-trial-proj', scope: 'project' },
    [
      {
        skill: trialOnlySkill,
        source: 'local-trial-proj',
        sha256: createHash('sha256').update(trialOnlySkill.markdown).digest('hex'),
        componentSha256: componentDigest(trialOnlySkill),
        author: 'vendor',
        license: 'MIT',
      },
    ],
    'reg-proj',
  )
  assert.ok(trialProjectKey)
  const trialProjDetail = reg.get(trialProjectKey, 'reg-proj', records)!
  assert.equal(trialProjDetail.entry.availability?.status, 'blocked', 'trialOnly project-scoped draft must be blocked')
  assert.equal(reg.change(trialProjectKey, 'published', 'reg-proj'), false, 'trialOnly entry must not publish to project scope')
})

test('cross-run evidence is available only while its source permits reuse', async (t) => {
  const { records, runtime } = provenanceStore(t)
  const priorRun: Run = {
    id: 'prior-receipt-run',
    projectId: 'proj-receipts',
    title: 'Prior',
    goal: 'Route orders',
    mode: 'offline',
    stage: 'ready',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    conversation: { revision: 1, messages: [] },
    comparisons: [],
    executionHistory: [],
  }
  const receiptRow: Comparison = {
    caseId: 'cross-rec-1',
    kind: 'development',
    source: 'user',
    sourceRunId: priorRun.id,
    materialGroupId: 'development-inputs',
    check: { label: 'cross', purpose: 'cross', prompt: 'cross-receipt-prompt', expected: 'OK', match: 'exact' },
  }
  const activeRun: Run = {
    ...priorRun,
    id: 'active-receipt-run',
    parentId: priorRun.id,
    deliveryReview: true,
    skills: [demoSkill],
    selectedAttempt: 1,
    conversation: { revision: 2, messages: [] },
    materialGroups: [
      {
        id: 'development-inputs',
        purpose: 'development',
        label: 'dev',
        allowOutboundSearch: false,
        allowDistribution: true,
        releaseTiming: 'immediate',
        mandatory: false,
        caseCount: 1,
      },
    ],
    comparisons: [receiptRow],
    executionHistory: [],
    acceptance: {
      id: 'acc-rec',
      candidate: 1,
      startedAt: 1,
      updatedAt: 2,
      status: 'running',
      conditions: [],
      proofs: [],
      cases: [],
      notes: [],
      field: {},
    },
  }
  const origTicket = execution(priorRun, runtime, receiptRow, 'original', [])
  const origSaved = await runWorkspace(
    {
      root: records.environmentRoot,
      projectId: priorRun.projectId!,
      version: origTicket.version,
      operationId: origTicket.id,
      attemptId: origTicket.id,
      prompt: receiptRow.check.prompt,
    },
    () => ({ output: 'OLD', skillRead: false }),
  )
  const origAnswer: Answer = { ...origSaved.answer, durationMs: 1 }
  priorRun.executionHistory!.push({
    ...origTicket,
    status: 'completed',
    receipt: origSaved.receipt,
    answerDigest: digest(origAnswer),
  })

  const candTicket = execution(activeRun, runtime, receiptRow, 'candidate', [demoSkill])
  const candSaved = await runWorkspace(
    {
      root: records.environmentRoot,
      projectId: activeRun.projectId!,
      version: candTicket.version,
      operationId: candTicket.id,
      attemptId: candTicket.id,
      prompt: receiptRow.check.prompt,
    },
    () => ({ output: 'OK', skillRead: true }),
  )
  const candAnswer: Answer = { ...candSaved.answer, durationMs: 2 }
  // Persist candidate ticket as 'interrupted' (simulating crash after seal, recovered locally via reusedExecutions).
  activeRun.executionHistory!.push({ ...candTicket, status: 'interrupted' })

  receiptRow.original = origAnswer
  receiptRow.originalVerdict = { status: 'fail', reason: 'mismatch' }
  receiptRow.candidate = candAnswer
  receiptRow.candidateVerdict = { status: 'pass', reason: 'match' }
  receiptRow.executionIds = { original: origTicket.id, candidate: candTicket.id }
  receiptRow.reusedExecutions = {
    original: {
      sourceRunId: priorRun.id,
      executionId: origTicket.id,
      reusedAt: 10,
      conditions: { inputDigest: origTicket.input },
    },
    candidate: {
      sourceRunId: activeRun.id,
      executionId: candTicket.id,
      reusedAt: 11,
      conditions: { inputDigest: candTicket.input },
    },
  }
  const priorArchive = Buffer.from('prior-receipt-zip')
  const activeArchive = Buffer.from('active-receipt-zip')
  priorRun.delivery = { status: 'ready', archiveSha256: createHash('sha256').update(priorArchive).digest('hex') }
  activeRun.delivery = { status: 'ready', archiveSha256: createHash('sha256').update(activeArchive).digest('hex') }
  records.put(priorRun, priorArchive)
  records.put(activeRun, activeArchive)

  const assembled = assemble(activeRun, { root: records.environmentRoot, baseline: [], records })
  assert.equal(assembled.index.paired.length, 1, 'cross-run original + locally recovered candidate must pair cleanly in assemble()')
  assert.equal(assembled.index.list.find((item) => item.cite === 'E1O')?.status, 'fail')
  assert.equal(assembled.index.list.find((item) => item.cite === 'E1C')?.status, 'pass')
  const inspected = await assembled.inspect('E1O', ['answer'])
  assert.match(JSON.stringify(inspected), /OLD/)

  // diagnosis.ts publicTrialExecutionView passes records so unrevoked cross-run shared executions stay inspectable.
  activeRun.comparisons![0]!.sourceRunId = priorRun.id
  const diagExec = {
    ...candTicket,
    status: 'completed' as const,
    receipt: candSaved.receipt,
    answerDigest: digest(candAnswer),
  }
  activeRun.executionHistory = [diagExec]
  const diagView = publicTrialExecutionView(activeRun, [receiptRow], [], { execution: diagExec.id }, records.environmentRoot, records) as {
    execution?: string
  }
  assert.equal(diagView.execution, diagExec.id)
})

test('public text and outbound requests preserve technical examples and withhold credentials', () => {
  for (const secret of ['Bearer abcdefgh123456', '-----BEGIN PRIVATE KEY-----', 'password=RealP@ssw0rd2026!']) {
    assert.equal(publicText(secret), undefined)
    assert.equal(safeOutbound(secret), false)
  }
  for (const prose of ['token: 512', 'password: required', '/tmp/out.csv', '<think>reasoning step</think>']) {
    assert.equal(publicText(prose), prose)
    assert.equal(safeOutbound(prose), true)
  }
})
