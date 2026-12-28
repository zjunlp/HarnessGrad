import { nativeFixture, withLocalCodex } from './native-fixture.ts'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { text as streamText } from 'node:stream/consumers'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Answer, Comparison, Run, Skill } from '../contract.ts'
import { api } from '../src/api.ts'
import { resolveDefaultBaseline } from '../src/baseline.ts'
import { commissionSummary } from '../src/decision.ts'
import {
  canCallModelDestination,
  canDeliverRun,
  canRunIsolatedUse,
  canSelfDownload,
  canUseAsBaseline,
  checkSessionOutboundSearch,
  hasRestrictedSessionMaterial,
  hostedSearchPermitted,
  outboundAuthorizedContext,
  resolveComparisonSource,
} from '../src/controls.ts'
import { fixtureOrigin } from './discovery-fixture.ts'
import { runCleanOutboundResearch } from '../src/clean-research.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { safeText } from '../src/field/publication.ts'
import { lockClosingCutoff } from '../src/conversation.ts'
import { grade as realGrade } from '../src/checks.ts'
import { designTool } from '../src/designer.ts'
import { deliverBundle } from '../src/delivery.ts'
import { digest, executionVersion, taskInput } from '../src/execution.ts'
import { authorizedReview, knowledgeTools } from '../src/knowledge.ts'
import { knowledgeStore } from '../src/knowledge-store.ts'
import { publicReviewData } from '../src/public-evidence.ts'
import { Records, StaleEpochError } from '../src/records.ts'
import { appendEvaluation } from '../src/supplemental-evaluation.ts'
import { bindComparisonSample } from '../src/sample-operations.ts'
import { formats } from '../src/store-schema.ts'
import { Workflow, type Engines } from '../src/workflow.ts'
import type { Runtime } from '../src/config.ts'
import { componentDigest } from '../src/components.ts'
import type { Execution } from '../src/project-contract.ts'

const backupScript = resolve(import.meta.dirname, '../src/backup.ts')
const cliScript = resolve(import.meta.dirname, '../src/cli.ts')
const sampleSkill: Skill = {
  name: 'order-router',
  kind: 'skill',
  summary: 'Route orders',
  markdown: '---\nname: order-router\ndescription: Route orders cleanly.\n---\n\n# Order Router\nRoute R and P cleanly.\n',
}

function makeRuntime(overrides: Partial<Runtime> = {}): Runtime {
  return {
    timeoutMs: 30_000,
    modelRoute: 'offline-fixture',
    planner: {
      model: 'offline-planner',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'fixture-planner-secret-key',
      wireApi: 'openai-completions',
    },
    actor: {
      model: 'offline-actor',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'fixture-actor-secret-key',
      wireApi: 'openai-responses',
    },
    status: {
      mode: 'offline',
      available: true,
      planner: 'offline-planner',
      actor: 'offline-actor',
      harnesses: [{ id: 'codex', versions: ['test-1.0'], wireApis: ['openai-responses'] }],
      example: { goal: '', trial: '' },
    },
    ...overrides,
  }
}

function makeEngines(
  overrides: Partial<Engines> & {
    answer?: (input: { prompt: string; skills?: Skill[] }) => Promise<Answer>
  } = {},
): Engines {
  const { answer, ...rest } = overrides
  const answerFn =
    answer ??
    (async ({ prompt, skills }: { prompt: string; skills?: Skill[] }) => ({
      output: skills?.length ? `${prompt.split(' ')[0]} P` : 'wrong',
      durationMs: 5,
      skillRead: Boolean(skills?.length),
    }))
  return {
    designChecks: async () => ({
      development: { label: 'dev', prompt: '001', expected: '001 P', purpose: 'test', match: 'exact' as const },
      criteria: ['Route accurately'],
    }),
    designTool,
    session: async (ctx) =>
      new Promise<void>((_resolve, reject) => {
        if (ctx.signal.aborted) return reject(ctx.signal.reason)
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true })
      }),
    createTask: async () => {
      throw new Error('unexpected createTask')
    },
    reviewTask: async () => ({ status: 'accept', reason: 'ok' }),
    grade: realGrade,
    actors: {
      codex: {
        answer: async (input) => {
          const { durationMs: _d, ...body } = await answerFn({ prompt: input.prompt, skills: input.skills })
          return body
        },
        verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
      },
    },
    ...rest,
  }
}

function openStack(t: TestContext, dir: string, runtime = makeRuntime(), engines = makeEngines()) {
  const records = new Records(join(dir, 'customization.sqlite'))
  const flow = new Workflow(runtime, records, engines)
  const app = api(flow)
  t.after(async () => {
    await app.close()
    await flow.close()
    records.close()
  })
  return { records, flow, app }
}

async function buildTestZip(signal: AbortSignal): Promise<Uint8Array> {
  return deliverBundle(
    [sampleSkill],
    'test-1.0',
    signal,
    Object.assign(async () => {}, { verifyRemoved: async () => {} }),
    { harness: 'codex' },
  )
}

function makeTicket(
  overrides: Partial<Execution> & Pick<Execution, 'id' | 'side' | 'input' | 'version'>,
): Execution {
  return {
    at: Date.now(),
    status: 'completed',
    scope: 'development',
    revision: 1,
    task: 'test task',
    environment: 'env-1',
    components: componentDigest(sampleSkill),
    ...overrides,
  }
}

function tempDir(t: TestContext, prefix = 'hg-e2e-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('only explicitly authorized goal, messages and material groups enter the outbound research context', async (t) => {
  const { app, records } = openStack(t, tempDir(t))
  for (const grant of ['none', 'goal', 'materials']) {
    const res = await app.inject({
      method: 'POST', url: '/api/customization/runs',
      payload: {
        policy: 'specified', goal: 'Public policy', dailyRequest: 'Staff request',
        trial: 'Example request', expected: 'Example answer', exact: true, reference: 'Staff handbook',
        fileTask: { inputs: { 'input.txt': 'Public clue from file' }, outputs: { 'hidden.txt': 'Hidden answer' }, reply: 'required' },
        ...(grant === 'goal' && { goalAllowOutboundSearch: true }),
        ...(grant === 'materials' && {
          materialGroups: [{ id: 'development-inputs', purpose: 'development', searchInputs: [
            { field: 'dailyRequest' }, { field: 'reference' }, { field: 'trial' }, { field: 'input', file: 'input.txt' },
          ] }],
        }),
      },
    })
    assert.equal(res.statusCode, 202, res.body)
    const { id } = res.json()
    for (const [text, allowOutboundSearch] of [['Internal supplement', false], ['Public clue', true]] as const) {
      const message = await app.inject({
        method: 'POST', url: '/api/customization/runs/' + id + '/messages',
        payload: { operationId: randomUUID(), text, allowOutboundSearch },
      })
      assert.equal(message.statusCode, 202, message.body)
    }
    const run = records.get(id)!
    assert.equal(hasRestrictedSessionMaterial(run, records), true)
    const result = await runCleanOutboundResearch({
      run, records, signal: t.signal, log() {},
      request: { model: makeRuntime().planner!, signal: t.signal },
      session: async (session) => {
        session.beforeSend?.()
        const { messages, attachments, ...clues } = (session.context as { authorizedForOutbound: {
          attachments?: { id: string; name: string }[],
          messages: { text: string }[], goal?: string, dailyRequest?: string, trial?: string, reference?: string,
        } }).authorizedForOutbound
        assert.deepEqual(messages.map(m => m.text), ['Public clue'])
        const read = session.tools.find(tool => tool.name === 'read_search_attachment')
        if (grant === 'materials') {
          assert.deepEqual(attachments?.map(file => file.name), ['input.txt'])
          assert.partialDeepStrictEqual(await read!.execute({ id: attachments![0].id }), { content: 'Public clue from file' })
        } else {
          assert.equal(attachments, undefined)
          assert.equal(read, undefined)
        }
        assert.deepEqual(clues, grant === 'goal' ? { goal: run.goal } : grant === 'materials'
          ? { dailyRequest: run.dailyRequest, trial: run.trial, reference: run.reference } : {})
        await session.tools.find(tool => tool.name === 'finish_public_research')!.execute({ summary: 'Done' })
      },
    })
    assert.equal(result.ok, true, JSON.stringify(result))
  }
})

test('development groups retain their separate permissions through continuation', async (t) => {
  const dir = tempDir(t)
  const { records, flow } = openStack(t, dir)

  const mixedRun = flow.start({
    goal: '混合材料分组测试',
    policy: 'specified',
    trial: '001 自取',
    expected: '001 P',
    exact: true,
    materialGroups: [
      { id: 'development-inputs', purpose: 'development', allowOutboundSearch: false, allowDistribution: true },
      {
        id: 'dev-extra',
        label: '研发共享用例组',
        purpose: 'development',
        allowOutboundSearch: true,
        cases: [{ prompt: '003 研发共享', expected: '003 O', exact: true }],
      },
    ],
  })
  assert.equal(mixedRun.developmentCases?.length, 1)
  assert.equal(mixedRun.developmentCases?.[0].case.prompt, '003 研发共享')
  assert.equal(mixedRun.materialReceipt?.groups.find((g) => g.groupId === 'dev-extra')?.purpose, 'development')
  assert.equal(mixedRun.materialGroups?.find((g) => g.id === 'development-inputs')?.allowOutboundSearch, false)

  // Continuation inherits restricted outbound search without silently widening
  await flow.pause(mixedRun.id)
  const pausedMixed = records.get(mixedRun.id)!
  pausedMixed.stage = 'unchanged'
  records.put(pausedMixed)
  const continued = flow.start({
    parentId: mixedRun.id,
    goal: '混合材料分组续作',
    policy: 'specified',
    trial: '005 新试用',
    expected: '005 P',
    exact: true,
  })
  assert.equal(continued.materialGroups?.find((g) => g.id === 'development-inputs')?.allowOutboundSearch, false)
})

test('live direct controls apply immediately with auth_changed, enforce session outbound taint, and require allowWiden to relax', async (t) => {
  const dir = tempDir(t)
  const { records, flow, app } = openStack(t, dir)

  const run = flow.start({
    goal: '内部财务规则处理',
    policy: 'specified',
    trial: '内部样例',
    expected: 'OK',
    exact: true,
    goalAllowOutboundSearch: true,
    materialGroups: [
      { id: 'internal-policy', label: '内部资料', purpose: 'development', allowOutboundSearch: false },
    ],
    outboundPolicy: {
      remoteModel: true,
      toolNetwork: true,
      hostedSearch: true,
    },
  })

  // Session taint blocks ALL direct search & hosted search (no approvedQueries bypass per Plan §4.2 & §7.2),
  // while isolated clean research can still use the explicitly authorized goal.
  assert.equal(hostedSearchPermitted(run, records), false)
  assert.equal(checkSessionOutboundSearch(run, records).allowed, false)
  const cleanCtx = outboundAuthorizedContext(run, records)
  assert.equal(cleanCtx.allowed, true)
  if (cleanCtx.allowed) assert.equal(cleanCtx.goal, '内部财务规则处理')

  // Listen for auth_changed notifications
  const authEvents: number[] = []
  const stopWatch = records.watchAuth((meta) => authEvents.push(meta.authGeneration))
  t.after(stopWatch)

  // Direct service-level outbound restriction works immediately (no settings write lock)
  const tightenSvc = await app.inject({
    method: 'POST',
    url: '/api/customization/controls/outbound',
    payload: { toolNetwork: false, hostedSearch: false },
  })
  assert.equal(tightenSvc.statusCode, 200)
  assert.equal(tightenSvc.json().outboundPolicy.toolNetwork, false)
  assert.equal(checkSessionOutboundSearch(run, records).allowed, false)
  assert.equal(outboundAuthorizedContext(run, records).allowed, false)

  // Widening without allowWiden is rejected
  const widenRejected = await app.inject({
    method: 'POST',
    url: '/api/customization/controls/outbound',
    payload: { toolNetwork: true },
  })
  assert.equal(widenRejected.statusCode, 400)

  // Per-run remoteModel restriction blocks remote model URLs while allowing loopback
  const tightenRun = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${run.id}/controls`,
    payload: { action: 'restrict_outbound', outboundPolicy: { remoteModel: false } },
  })
  assert.equal(tightenRun.statusCode, 200)
  const updatedRun = records.get(run.id)!
  assert.equal(canCallModelDestination('https://api.example.invalid/v1', updatedRun.outboundPolicy!).allowed, false)
  assert.equal(canCallModelDestination('http://127.0.0.1:9999/v1', updatedRun.outboundPolicy!).allowed, true)
  assert.ok(authEvents.length >= 2)
})

test('closing message cutoff preserves post-cutoff messages as follow-ups while direct controls stay active, and epoch fencing blocks stale workers', async (t) => {
  const dir = tempDir(t)
  const { records, flow, app } = openStack(t, dir)

  const created = flow.start({
    goal: '测试消息截止与执行代次',
    policy: 'trial',
    trial: '001',
  })
  // Workflow claims run and advances executionEpoch to 1
  const claimed = records.get(created.id)!
  assert.equal(claimed.executionEpoch, 1)

  // Pre-cutoff message gets sequence 1
  const preMsg = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${created.id}/messages`,
    payload: { operationId: randomUUID(), text: '截止前消息' },
  })
  assert.equal(preMsg.statusCode, 202)
  const withPre = records.get(created.id)!
  assert.equal(withPre.conversation?.messages[0]?.sequence, 1)

  // A normal lock must not race an admission between worker read and commit.
  assert.equal(lockClosingCutoff(claimed), 0)
  assert.throws(() => records.put(claimed, undefined, 1), StaleEpochError)
  assert.equal(records.get(created.id)?.conversation?.closingCutoffSequence, undefined)
  // A message must be handled before a normal cutoff can be committed.
  assert.throws(() => lockClosingCutoff(withPre), /未处理/)
  Object.assign(withPre.conversation!.messages[0], { state: 'applied', delivery: 'delivered', influencedDecision: '核对范围' })
  const cutoff = lockClosingCutoff(withPre)
  assert.equal(cutoff, 1)
  records.put(withPre, undefined, 1)

  // Post-cutoff ordinary message is saved as follow-up and does NOT shift cutoff
  const postMsg = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${created.id}/messages`,
    payload: { operationId: randomUUID(), text: '截止后普通消息' },
  })
  assert.equal(postMsg.statusCode, 202)
  const afterPost = records.get(created.id)!
  assert.equal(afterPost.conversation?.closingCutoffSequence, 1)
  const lastMsg = afterPost.conversation!.messages.at(-1)!
  assert.equal(lastMsg.afterClosingCutoff, true)
  assert.equal(lastMsg.state, 'received')
  assert.equal(lastMsg.reply, undefined)

  // Direct control (block_publication) STILL takes effect after closing cutoff
  const blocked = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${created.id}/controls`,
    payload: { action: 'block_publication', reason: '结案期发现合规问题' },
  })
  assert.equal(blocked.statusCode, 200)
  assert.equal(records.get(created.id)?.publicationBlocked?.reason, '结案期发现合规问题')

  // Epoch fencing: pause bumps epoch (1 -> 2) and claimResume bumps epoch (2 -> 3) -> stale writes throw StaleEpochError
  const paused = await flow.pause(created.id)
  assert.equal(paused.stage, 'paused', paused.error)
  assert.equal(paused.executionEpoch, 2)
  const queued = { ...records.get(created.id)!, stage: 'queued' as const }
  assert.equal(records.claimResume(queued, 'paused', paused.updatedAt), true)
  const epoch3 = records.get(created.id)!
  assert.equal(epoch3.executionEpoch, 3)

  assert.throws(() => records.put({ ...epoch3, error: 'stale-overwrite' }, undefined, 1), StaleEpochError)
  assert.throws(() => records.put({ ...epoch3, error: 'stale-overwrite' }, undefined, 2), StaleEpochError)
  // Late execution receipt is safely attributed without changing current decision
  records.recordLateExecution(
    created.id,
    makeTicket({
      id: 'late-exec-1',
      status: 'interrupted',
      side: 'candidate',
      input: '001',
      version: 'v1',
      reason: '旧执行者迟到回执',
    }),
  )
  assert.ok(records.get(created.id)?.executionHistory?.some((e) => e.id === 'late-exec-1'))
})

function sharedDevelopmentRun(): Run {
  return {
    id: 'dev-run',
    projectId: 'dev-proj',
    title: '研发共享',
    goal: '保留原始编号和金额明细',
    stage: 'ready',
    mode: 'offline',
    planner: 'p',
    actor: 'a',
    harnessVersion: 'test-1.0',
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    materialGroups: [
      {
        id: 'dev-shared',
        label: '研发共享材料',
        purpose: 'development',
        mandatory: false,
        allowOutboundSearch: true,
        allowDistribution: true,
        caseCount: 1,
      },
    ],
    comparisons: [
      {
        kind: 'development',
        source: 'user',
        publicCase: { example: 1, id: 'dev-1', revision: 1 },
        materialGroupId: 'dev-shared',
        check: { label: 'D1', prompt: '原题正文', expected: '期望答案', purpose: '检查', match: 'exact' },
        candidate: { output: '实际答卷', durationMs: 2, skillRead: true },
        candidateVerdict: { status: 'fail', reason: '不匹配' },
      },
    ],
  }
}

test('authorized review prose can discuss the expected answer without exposing credentials', async (t) => {
  const dir = tempDir(t)
  const { records } = openStack(t, dir)
  const devRun = sharedDevelopmentRun()
  const rt = makeRuntime()
  assert.equal(safeText('结论：原题正文与期望答案中金额明细不一致，需保留原始编号。', undefined, rt), true)
  assert.equal(safeText('泄露凭据：' + rt.planner.apiKey, undefined, rt), false)
  const parsedReview = JSON.parse(publicReviewData(devRun, 1, undefined, [], 'fixture-key', records))
  assert.equal(parsedReview.cases.length, 1)
})

test('attaching a criterion after inspection records that the grading was not blind', async (t) => {
  const check = { label: 'P1', prompt: '分析输入文件', expected: '', purpose: '先观察行为', match: 'exact' as const }
  const answer: Answer = { output: 'RESULT-42', durationMs: 3, skillRead: true }
  const ticket = makeTicket({
    id: 'obs-exec-1',
    at: 10,
    side: 'candidate',
    input: taskInput(check),
    version: '',
    components: digest([sampleSkill]),
    answerDigest: digest(answer),
  })
  ticket.version = executionVersion(check, ticket)
  const obsRow: Comparison = {
    kind: 'development',
    source: 'agent',
    observeOnly: true,
    check,
    candidate: answer,
    executionIds: { candidate: ticket.id },
  }
  bindComparisonSample(obsRow, { committedAt: 10, scored: false })
  assert.equal(obsRow.sample?.scored, false)

  const obsRun: Run = { ...sharedDevelopmentRun(), id: 'obs-run', executionHistory: [ticket], comparisons: [obsRow] }
  const attached = await appendEvaluation({
    run: obsRun,
    row: obsRow,
    reason: '验收 Agent 查看观察答卷后按约定的 RESULT-42 格式补判。',
    expected: 'RESULT-42',
    match: 'exact',
    priorInspectedAt: 20,
    grading: { model: makeRuntime().planner, signal: t.signal, grade: makeEngines().grade },
  })
  assert.deepEqual(attached.reusedAnswers, ['candidate'])
  assert.equal(attached.verdicts.candidate?.status, 'pass')
  assert.equal(attached.postHocEvaluation.priorBlind, false)
  assert.equal(attached.postHocEvaluation.priorInspectedAt, 20)
  assert.equal(obsRow.sample?.scored, false)
  assert.equal(obsRow.observeOnly, true)
  assert.equal(obsRun.observationAssessments?.[0].execution, ticket.id)
})

test('outbound research sees only the authorized case in a mixed commission', async (t) => {
  const dir = tempDir(t)
  const { records } = openStack(t, dir)
  const rt = makeRuntime()
  const mixedCleanRun: Run = {
    ...sharedDevelopmentRun(),
    id: 'clean-research-run',
    goal: '支持公共规范 PDF 提取',
    reference: 'CONFIDENTIAL-RESTRICTED-REF',
    trial: 'CONFIDENTIAL-TRIAL',
    materialGroups: [
      {
        id: 'development-inputs',
        label: '受限内部材料',
        purpose: 'development',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: true,
        caseCount: 1,
      },
      {
        id: 'public-materials',
        label: '获准联网材料',
        purpose: 'development',
        mandatory: false,
        allowOutboundSearch: true,
        allowDistribution: true,
        caseCount: 1,
      },
    ],
    developmentCases: [
      { id: 'pub-1', groupId: 'public-materials', case: { prompt: '公开规格样例', expected: 'OK' } },
      { id: 'priv-1', groupId: 'development-inputs', case: { prompt: 'INTERNAL-SECRET-CASE', expected: 'NO' } },
    ],
  }
  const cleanCtx = outboundAuthorizedContext(mixedCleanRun, records)
  assert.ok(cleanCtx.allowed, 'mixed run with outbound-allowed materials can run clean research')
  // Since development-inputs has allowOutboundSearch=false, goal/reference/trial are excluded too!
  assert.equal(cleanCtx.goal, undefined)
  assert.equal(JSON.stringify(cleanCtx).includes('CONFIDENTIAL'), false)
  assert.equal(JSON.stringify(cleanCtx).includes('INTERNAL-SECRET-CASE'), false)
  assert.equal(cleanCtx.cases.length, 1)
  assert.equal(cleanCtx.cases[0].prompt, '公开规格样例')
  let capturedCleanContext: unknown
  const cleanRes = await runCleanOutboundResearch({
    run: mixedCleanRun,
    records,
    catalog: new RunCatalog([], 'dev-proj', 'codex'),
    signal: t.signal,
    request: { model: rt.planner, signal: t.signal },
    log: () => {},
    session: async (input) => {
      capturedCleanContext = input.context
      assert.equal(input.tools.some((tool) => tool.name === 'finish_public_research'), true)
      await input.tools.find((tool) => tool.name === 'finish_public_research')!.execute({
        summary: '已完成公开资料与插件检索。',
      })
    },
  })
  assert.equal(cleanRes.ok, true)
  assert.equal(JSON.stringify(capturedCleanContext).includes('CONFIDENTIAL'), false)
  assert.equal(JSON.stringify(capturedCleanContext).includes('INTERNAL-SECRET-CASE'), false)
})

test('deactivation preserves existing knowledge grants until explicitly revoked', async (t) => {
  const dir = tempDir(t)
  const { records, flow, app } = openStack(t, dir)
  const runA = flow.start({ goal: '项目A规则', policy: 'trial', trial: '001' })
  const runB = flow.start({ goal: '项目B规则', policy: 'trial', trial: '002' })
  const createdKnowledge = await app.inject({
    method: 'POST',
    url: '/api/customization/knowledge',
    payload: {
      runId: runA.id,
      kind: 'method',
      title: '格式化方法',
      body: '先规范日期再排序',
      basis: '公开试用总结',
      appliesTo: 'rules',
    },
  })
  assert.equal(createdKnowledge.statusCode, 200)
  const item = createdKnowledge.json()
  const shared = await app.inject({
    method: 'POST',
    url: `/api/customization/knowledge/${item.id}/share`,
    payload: { version: 1, shared: true, targetProjectId: runB.projectId ?? runB.id },
  })
  assert.equal(shared.statusCode, 200)

  // Capture review grant via knowledgeTools read permission check
  const store = knowledgeStore(records)
  const currentB = records.get(runB.id)!
  // Confirm rule compatibility in proj-b so state becomes 'active', then verify deactivation vs explicit revocation
  store.control(currentB, item.id, 1, 'review', true)
  const toolList = knowledgeTools(currentB, records)
  const readTool = toolList.find((tool) => tool.name === 'read_knowledge')!
  const readVal = await readTool.execute({ id: item.id })
  assert.ok(readVal && typeof readVal === 'object' && !('error' in readVal))
  const listItem = store.catalog(currentB, item.id)[0]!
  assert.equal(listItem.state, 'active')
  const authBefore = records.currentViewMeta().authGeneration

  // Mark item pending review / deactivated via rule review (state != 'active') -> existing grant stays valid (Section 4.3)
  store.control(currentB, item.id, 1, 'review', false)
  const staleItem = store.catalog(currentB, item.id)[0]!
  assert.notEqual(staleItem.state, 'active')

  // Explicit unshare revokes permission and increments authGeneration
  const unshared = await app.inject({
    method: 'POST',
    url: `/api/customization/knowledge/${item.id}/share`,
    payload: { version: 1, shared: false, targetProjectId: runB.projectId ?? runB.id },
  })
  assert.equal(unshared.statusCode, 200)
  assert.ok(records.currentViewMeta().authGeneration > authBefore)
  assert.equal(store.catalog(currentB, item.id).length, 0)

  // Deletion returns explicit deletionScope receipt naming removed/preserved/unhandledCopies
  const deleted = await app.inject({
    method: 'POST',
    url: `/api/customization/knowledge/${item.id}/delete`,
    payload: { version: 1 },
  })
  assert.equal(deleted.statusCode, 200)
  const delBody = deleted.json()
  assert.equal(delBody.ok, true)
  assert.ok(delBody.deletionScope.removed.includes('knowledge_entry_content'))
  assert.ok(delBody.deletionScope.preserved.includes('retired_usage_receipts'))
  assert.ok(delBody.deletionScope.unhandledCopies.includes('offline_backups'))
  assert.equal(authorizedReview(currentB, records, ['nonexistent@1:deadbeef']), false)
})

test('ZIP stays immutable across opinion revisions; optimistic selection conflict returns diff; download checks permissions & emits SHA-256 + scope', async (t) => {
  const dir = tempDir(t)
  const { records, flow, app } = openStack(t, dir)

  const makeReadyRun = async (goal: string, parentId?: string) => {
    const started = flow.start({ goal, parentId, policy: 'independent', trial: '001' })
    await flow.pause(started.id)
    const r = records.get(started.id)!
    const zip = await buildTestZip(t.signal)
    const sha = createHash('sha256').update(zip).digest('hex')
    r.stage = 'ready'
    r.restored = true
    r.skills = [sampleSkill]
    r.skill = sampleSkill
    r.selectedAttempt = 1
    r.selectionRationale = { at: 2, decision: 'adopt', revision: 1, candidate: 1, reason: '初审通过' }
    r.conclusion = '初审通过'
    r.downloadUrl = `/api/customization/runs/${r.id}/download`
    r.delivery = {
      candidate: 1,
      status: 'ready',
      install: 'pass',
      smoke: 'pass',
      remove: 'pass',
      archiveSha256: sha,
      trialLinks: [{ sample: 1, caseId: 'case-1', repetition: 1, originalExecutionId: 'dev-1', reinstallExecutionId: 'reinstall-1' }],
      report: {
        format: 'lightweight',
        archiveSha256: sha,
        target: { harness: 'codex', version: 'test-1.0', platform: 'linux', arch: 'x64' },
        formats: [{ format: 'lightweight', available: true, reason: 'ok' }],
        build: { status: 'pass', detail: 'ok' },
        install: { status: 'pass', detail: 'ok' },
        terminal: { status: 'pass', detail: 'ok' },
        permissions: { status: 'pass', detail: 'ok' },
        tools: { status: 'pass', detail: 'ok' },
        task: { status: 'pass', detail: 'ok' },
        remove: { status: 'pass', detail: 'ok' },
        entries: [
          {
            component: 'order-router',
            kind: 'python',
            entry: 'scripts/route.py',
            required: true,
            invocation: { status: 'pass', detail: 'ok' },
            tool: { status: 'pass', detail: 'ok' },
            permissions: { status: 'pass', detail: 'ok' },
          },
        ],
      },
    }
    records.put(r, zip)
    return { run: records.get(r.id)!, zip, sha }
  }

  const first = await makeReadyRun('第一版')
  const second = await makeReadyRun('第二版', first.run.id)

  // Verify ZIP contains NO mutable decision/scores/limitations
  const zipEntries = unzipSync(first.zip)
  const zipManifest = JSON.parse(strFromU8(zipEntries['manifest.json']))
  assert.equal(zipManifest.decision, undefined)
  assert.equal(zipManifest.checked, undefined)
  assert.equal(zipManifest.passed, undefined)
  assert.equal(zipManifest.limitations, undefined)

  // Download returns exact X-HarnessGrad-SHA256, format, viewMeta, and scope headers
  const dl1 = await app.inject({ method: 'GET', url: `/api/customization/runs/${first.run.id}/download` })
  assert.equal(dl1.statusCode, 200)
  assert.equal(dl1.headers['x-harnessgrad-sha256'], first.sha)
  assert.equal(dl1.headers['x-harnessgrad-delivery-format'], 'lightweight')
  assert.ok(dl1.headers['x-harnessgrad-view-source'])
  assert.ok(dl1.headers['x-harnessgrad-view-seq'])
  assert.ok(dl1.headers['x-harnessgrad-scope'])

  // A comment is visible without changing the package or interrupting selection.
  const initial = records.selectionReview(first.run)!.fingerprint
  const opRes = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${first.run.id}/opinions`,
    payload: {
      author: 'user',
      audience: 'shared',
      basis: '新增反证需限定适用范围',
      target: { kind: 'candidate', candidate: 1 },
      limitations: ['不适用于跨境多币种订单'],
    },
  })
  assert.equal(opRes.statusCode, 200)
  assert.equal(opRes.json().run.selectionReview.fingerprint, initial)
  const reportRes = await app.inject({
    method: 'GET',
    url: `/api/customization/runs/${first.run.id}/download?format=report`,
  })
  assert.equal(reportRes.statusCode, 200)
  const reportJson = reportRes.json()
  assert.equal(reportJson.archiveSha256, first.sha)
  assert.ok(reportJson.opinions.some((op: { decision?: string }) => op.decision === 'adopt'))
  assert.equal(reportJson.opinions.at(-1).author, 'user')
  assert.ok(reportJson.opinions.at(-1).limitations.includes('不适用于跨境多币种订单'))
  assert.equal(reportJson.opinionRevisions, undefined)
  assert.equal(reportJson.trialLinks[0].originalExecutionId, 'dev-1')
  const dl2 = await app.inject({ method: 'GET', url: `/api/customization/runs/${first.run.id}/download` })
  assert.equal(dl2.headers['x-harnessgrad-sha256'], first.sha, 'opinion revision must never alter ZIP digest')

  // Optimistic selection succeeds with expectedSelection: null, then stale second attempt returns 409 diff
  const sel1 = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${first.run.id}/activate`,
    payload: { expectedSelection: null, expectedArchiveSha256: first.sha, expectedReview: opRes.json().run.selectionReview.fingerprint },
  })
  assert.equal(sel1.statusCode, 200)
  const selConflict = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${second.run.id}/activate`,
    payload: { expectedSelection: null },
  })
  assert.equal(selConflict.statusCode, 409)
  assert.equal(selConflict.json().conflict, true)
  assert.equal(selConflict.json().currentSelection, first.run.id)

  // Incompatible baseline is NOT silently substituted
  const compat = resolveDefaultBaseline(
    { ...second.run, projectSelection: { id: first.run.id, bare: false, harness: 'codex', harnessVersion: 'test-1.0' } },
    'pi',
    '1.11.0',
  )
  assert.equal(compat.baselineId, undefined)
  assert.ok(compat.incompatibleReason)

  // Block publication -> download immediately refused (409) and downloadUrl stripped
  await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${first.run.id}/controls`,
    payload: { action: 'block_publication', reason: '撤回对外发布许可' },
  })
  const blockedView = (await app.inject({ method: 'GET', url: `/api/customization/runs/${first.run.id}` })).json()
  assert.equal(blockedView.downloadUrl, undefined)
  const blockedDl = await app.inject({ method: 'GET', url: `/api/customization/runs/${first.run.id}/download` })
  assert.equal(blockedDl.statusCode, 409)
  const blockedRun = records.get(first.run.id)!
  assert.equal(canSelfDownload(blockedRun, records).allowed, false)
  assert.equal(canRunIsolatedUse(blockedRun, records).allowed, true)
})

test('backup v2 manifest records explicit scope and snapshot restore archives queued work as read-only', async (t) => {
  const root = tempDir(t, 'hg-bak-e2e-')
  const home = join(root, 'home')
  const snapshot = join(root, 'snap')
  const restored = join(root, 'restored')
  mkdirSync(home, { mode: 0o700 })

  const records = new Records(join(home, 'customization.sqlite'))
  const queuedRun: Run = {
    id: 'queued-snap-1',
    title: '待派发任务',
    goal: '待派发任务',
    policy: 'trial',
    trial: '001',
    stage: 'queued',
    mode: 'offline',
    planner: 'offline-planner',
    actor: 'offline-actor',
    harness: 'codex',
    harnessVersion: 'test-1.0',
    resumable: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    activities: [],
  }
  records.enqueue(undefined, () => queuedRun)
  assert.equal(records.get(queuedRun.id)?.stage, 'queued')
  records.close()

  const env = { ...process.env, HG_CUSTOMIZATION_DIR: home, HOME: root }
  const created = spawnSync(process.execPath, [backupScript, 'create', snapshot], { env, encoding: 'utf8' })
  assert.equal(created.status, 0, created.stderr)
  const manifest = JSON.parse(readFileSync(join(snapshot, 'manifest.json'), 'utf8'))
  assert.equal(manifest.format, 'harnessgrad-customization-v2')
  assert.ok(manifest.backupId)
  assert.ok(manifest.createdAt)
  assert.ok(manifest.sourceInstanceId)
  assert.ok(manifest.scope.excluded.includes('workbenches'))
  assert.ok(manifest.scope.excluded.includes('tryouts'))
  assert.ok(manifest.scope.externalDependencies.length > 0)

  const rest = spawnSync(process.execPath, [backupScript, 'restore', snapshot, restored, '--mode', 'snapshot'], {
    env,
    encoding: 'utf8',
  })
  assert.equal(rest.status, 0, rest.stderr)

  // Opening restored snapshot DB pauses queued run and treats it as a read-only archive
  const reopened = new Records(join(restored, 'customization.sqlite'))
  const restoredFlow = new Workflow(makeRuntime(), reopened, makeEngines())
  t.after(async () => {
    await restoredFlow.close()
    reopened.close()
  })
  const restoredRun = reopened.get(queuedRun.id)!
  assert.equal(restoredRun.stage, 'queued', 'snapshot restore must preserve original stage as read-only')
  assert.deepEqual(reopened.queuedIds(), [], 'snapshot restore must clear pending_runs instead of auto-dispatching')
  assert.equal(restoredRun.restoreContinuity?.mode, 'snapshot')
  assert.equal(restoredRun.restoreContinuity?.archived, true)
  assert.equal(checkSessionOutboundSearch(restoredRun, reopened).allowed, false)
  assert.equal(outboundAuthorizedContext(restoredRun, reopened).allowed, false)
  assert.equal(canUseAsBaseline(restoredRun, reopened, { explicit: false }).allowed, false)
  assert.throws(() => restoredFlow.resume(queuedRun.id), { statusCode: 409 })
  assert.deepEqual(reopened.queuedIds(), [])
  // Archived snapshot remains explicitly readable for user inspection without per-run unlock.
  assert.equal(reopened.get(queuedRun.id)?.goal, queuedRun.goal)
})

test('CLI follows a development commission, downloads a separate package and report and respects live controls', nativeFixture('codex'), async (t) => {
  const root = tempDir(t, 'hg-cli-e2e-')
  const home = join(root, 'home')
  mkdirSync(home, { mode: 0o700 })
  const socket = join(home, 'service.sock')
  const descriptor = join(home, 'service.json')

  const runtime = withLocalCodex(makeRuntime())
  const records = new Records(join(home, 'customization.sqlite'))

  const engines = makeEngines({
    session: async ({ tools }) => {
      const prepare = tools.find((tool) => tool.name === 'prepare_trial')!
      const propose = tools.find((tool) => tool.name === 'propose_candidate')!
      const finishTool = tools.find((tool) => tool.name === 'finish')!
      await prepare.execute({ baseline: true })
      const proposed = await propose.execute({
        reason: '添加订单分流技能',
        hypothesis: {
          candidate: 0,
          examples: [1],
          cause: '缺少订单分流规则',
          prediction: '补寄输出 R，自取输出 P。',
        },
        author: [
          {
            name: 'order-router',
            description: 'Route orders cleanly.',
            summary: 'Route orders',
            body: '# Order Router\nRoute R and P cleanly.',
          },
        ],
      })
      assert.equal((proposed as { error?: string }).error, undefined, JSON.stringify(proposed))
      const done = await finishTool.execute({ candidate: 1, reason: '公开试用通过，提交检验。' })
      assert.equal((done as { error?: string }).error, undefined, JSON.stringify(done))
    },
    answer: async ({ prompt, skills }) => ({
      output: skills?.length
        ? prompt.includes('补寄')
          ? `${prompt.split(' ')[0]} R`
          : `${prompt.split(' ')[0]} P`
        : 'WRONG',
      durationMs: 5,
      skillRead: Boolean(skills?.length),
    }),
  })
  const flow = new Workflow(runtime, records, engines)
  const app = api(flow)
  await app.listen({ path: socket })
  writeFileSync(
    descriptor,
    JSON.stringify({ socket, pid: process.pid, formatVersion: formats.runs, viewSource: records.viewSource }),
    { mode: 0o600 },
  )
  t.after(async () => {
    await app.close()
    await flow.close()
    records.close()
  })

  async function runCli(args: string[], input = '') {
    const child = spawn(process.execPath, [cliScript, ...args], {
      cwd: root,
      env: { HOME: root, HG_CUSTOMIZATION_DIR: home },
    })
    child.stdin.on('error', () => {}).end(input)
    const [[code], stdout, stderr] = await Promise.all([
      once(child, 'close'),
      streamText(child.stdout),
      streamText(child.stderr),
    ])
    return { code, stdout, stderr }
  }

  const reqBody = JSON.stringify({
    goal: '按订单类型分流，补寄输出 R，自取输出 P',
    policy: 'specified',
    trial: '001 自取',
    installationTrials: [{}],
    expected: '001 P',
    exact: true,
    materialGroups: [
      {
        id: 'dev-group',
        label: '研发共享题',
        purpose: 'development',
        cases: [{ prompt: '002 补寄', expected: '002 R', exact: true }],
      },
    ],
  })
  const started = await runCli(['start', '--input', '-', '--follow', '--json'], reqBody)
  assert.equal(started.code, 0, started.stderr)
  const frames = started.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Run)
  const finalRun = frames.at(-1)!
  assert.equal(finalRun.stage, 'ready')
  assert.ok(finalRun.viewMeta?.source)
  assert.ok(finalRun.conversation?.closingCutoffSequence !== undefined)
  assert.ok(finalRun.delivery?.trialLinks?.length)
  assert.ok(finalRun.comparisons?.some((c) => c.kind === 'development' && c.check.prompt === '002 补寄'))

  // Download verified ZIP + separate JSON report via CLI
  const zipDest = join(root, 'delivered.zip')
  const reportDest = join(root, 'report.json')
  const dlZip = await runCli(['download', finalRun.id, zipDest, '--json'])
  assert.equal(dlZip.code, 0, dlZip.stderr)
  const dlZipJson = JSON.parse(dlZip.stdout)
  assert.equal(dlZipJson.sha256, finalRun.delivery?.archiveSha256)
  const dlReport = await runCli(['download', finalRun.id, reportDest, '--format', 'report', '--json'])
  assert.equal(dlReport.code, 0, dlReport.stderr)
  const reportObj = JSON.parse(readFileSync(reportDest, 'utf8'))
  assert.equal(reportObj.archiveSha256, dlZipJson.sha256)
  assert.ok(Array.isArray(reportObj.trialLinks) && reportObj.trialLinks.length >= 1)

  const review = finalRun.selectionReview!
  assert.match(review.fingerprint, /^[a-f0-9]{64}$/)
  const sel = await runCli([
    'select',
    finalRun.id,
    '--expected-review',
    review.fingerprint,
    '--expected-selection',
    'none',
    '--expected-sha256',
    dlZipJson.sha256,
    '--json',
  ])
  assert.equal(sel.code, 0, sel.stderr)
  assert.equal(JSON.parse(sel.stdout).active, true)

  // Live direct controls via CLI: restrict-outbound + block-publish blocks subsequent downloads
  const restrict = await runCli(['restrict-outbound', '--tool-network', 'off', '--hosted-search', 'off', '--json'])
  assert.equal(restrict.code, 0, restrict.stderr)
  assert.equal(JSON.parse(restrict.stdout).outboundPolicy.toolNetwork, false)

  const block = await runCli(['block-publish', finalRun.id, '--reason', 'CLI直接禁发', '--json'])
  assert.equal(block.code, 0, block.stderr)
  assert.equal(JSON.parse(block.stdout).publicationBlocked.reason, 'CLI直接禁发')

  const dlBlocked = await runCli(['download', finalRun.id, join(root, 'blocked.zip')])
  assert.equal(dlBlocked.code, 1)
})

test('a commissioned development group reaches the author and executes via POST', async (t) => {
  const dir = tempDir(t, 'hg-real-mixed-')
  const authorContexts: Record<string, unknown>[] = []
  const engines = makeEngines({
    session: async ({ context, tools }) => {
      authorContexts.push(context as Record<string, unknown>)
      const prepare = tools.find((tool) => tool.name === 'prepare_trial')!
      const propose = tools.find((tool) => tool.name === 'propose_candidate')!
      const finishTool = tools.find((tool) => tool.name === 'finish')!
      await prepare.execute({ baseline: true })
      const proposed = await propose.execute({
        reason: '基于研发材料与示例生成分流插件',
        hypothesis: {
          candidate: 0,
          examples: [1],
          cause: '缺少分流规则',
          prediction: '命中补寄输出 R，自取输出 P。',
        },
        author: [
          {
            name: 'order-router',
            description: 'Route orders cleanly.',
            summary: 'Route orders',
            body: '# Order Router\nRoute R and P cleanly.',
          },
        ],
      })
      assert.equal((proposed as { error?: string }).error, undefined, JSON.stringify(proposed))
      await finishTool.execute({ candidate: 1, reason: '提交验证。', recommendation: 'adopt' })
    },
    reviewTask: async () => ({ status: 'accept', reason: 'ok' }),
    grade: async (input) => realGrade(input),
    answer: async ({ prompt, skills }) => {
      const code = prompt.includes('补寄') ? 'R' : 'P'
      return {
        output: skills?.length ? `${prompt.split(' ')[0]} ${code}` : 'WRONG',
        durationMs: 4,
        skillRead: Boolean(skills?.length),
      }
    },
  })
  const { records, app } = openStack(t, dir, makeRuntime(), engines)

  const mixedPost = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '混合分组真实入口测试',
      policy: 'specified',
      trial: '001 自取',
      expected: '001 P',
      exact: true,
      materialGroups: [
        {
          id: 'dev-extra',
          label: '研发附加样例',
          purpose: 'development',
          cases: [{ prompt: '002 补寄', expected: '002 R', exact: true }],
        },
      ],
    },
  })
  assert.equal(mixedPost.statusCode, 202, mixedPost.body)
  const mixedId = mixedPost.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(mixedId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const done = records.get(mixedId)!
  assert.equal(done.stage, 'ready', done.error)
  assert.equal(done.selectionRationale?.decision, 'adopt')
  assert.equal(done.comparisons?.length, 2)
  assert.equal(done.developmentCases?.[0].case.prompt, '002 补寄')

  // Development extra case reached author context AND executed
  assert.ok(
    authorContexts.some((ctx) => JSON.stringify(ctx.developmentMaterials ?? []).includes('002 补寄')),
    'developmentMaterials from mixed group must reach author context',
  )
  const extra = done.comparisons?.find(c => c.kind === 'development' && c.check.prompt === '002 补寄')
  assert.equal(extra?.candidateVerdict?.status, 'pass')
})

test('a continuation inherits active development cases and keeps revoked groups revoked', async (t) => {
  const dir = tempDir(t, 'hg-real-cont-')
  const engines = makeEngines({
    session: async ({ tools }) => {
      const prepare = tools.find((tool) => tool.name === 'prepare_trial')!
      const finishTool = tools.find((tool) => tool.name === 'finish')!
      await prepare.execute({ baseline: true })
      await finishTool.execute({ candidate: 0, reason: '保留原版。' })
    },
    answer: async ({ prompt }) => ({ output: `${prompt.split(' ')[0]} P`, durationMs: 2, skillRead: null }),
  })
  const { records, app } = openStack(t, dir, makeRuntime(), engines)

  const parentRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '续作权限继承测试',
      policy: 'specified',
      trial: '001 自取',
      expected: '001 P',
      exact: true,
      materialGroups: [{ id: 'routing', purpose: 'development', cases: [{ prompt: '002 自取', expected: '002 P', exact: true }] }],
    },
  })
  assert.equal(parentRes.statusCode, 202, parentRes.body)
  const parentId = parentRes.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(parentId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(records.get(parentId)?.stage, 'unchanged', records.get(parentId)?.error)

  const unrevokedChildRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId,
      goal: '续作继承研发材料',
      policy: 'specified',
      trial: '003 自取',
      expected: '003 P',
      exact: true,
    },
  })
  assert.equal(unrevokedChildRes.statusCode, 202, unrevokedChildRes.body)
  const unrevokedChildId = unrevokedChildRes.json().id as string
  const unrevokedChild = records.get(unrevokedChildId)!
  assert.equal(unrevokedChild.developmentCases?.[0]?.case.prompt, '002 自取')
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(unrevokedChildId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }

  // Revoke routing on parent via real HTTP controls endpoint
  const revokeRes = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${parentId}/controls`,
    payload: { action: 'revoke_material', groupId: 'routing', reason: '用户撤回该组材料授权' },
  })
  assert.equal(revokeRes.statusCode, 200, revokeRes.body)

  // An explicit request to reuse a revoked group fails. A new submission is independent.
  const blockedRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId,
      goal: '续作重用已撤权分组应拒绝',
      materialGroups: [{ id: 'routing', purpose: 'development' }],
    },
  })
  assert.equal(blockedRes.statusCode, 409, blockedRes.body)
  assert.match(blockedRes.body, /撤回.*routing/)

  // Submitting new checks under a distinct fresh materialGroup succeeds and keeps the revoked group revoked.
  const childRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId,
      goal: '续作新样例测试',
      policy: 'specified',
      trial: '003 自取',
      expected: '003 P',
      exact: true,
      materialGroups: [
        {
          id: 'fresh-examples',
          label: '新的研发样例',
          purpose: 'development',
          cases: [{ prompt: '004 新样例', expected: '004 P', exact: true }],
        },
      ],
    },
  })
  assert.equal(childRes.statusCode, 202, childRes.body)
  const childId = childRes.json().id as string
  const child = records.get(childId)!
  assert.deepEqual(child.developmentCases?.map(c => c.case.prompt), ['004 新样例'])
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(childId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
})

test('direct controls return strict 4xx on missing/invalid fields, natural defaults on omitted optional reasons, enforce live revocation on public readback, and work via CLI', async (t) => {
  const root = tempDir(t, 'hg-real-controls-')
  const home = join(root, 'home')
  mkdirSync(home, { mode: 0o700 })
  const socket = join(home, 'service.sock')
  const descriptor = join(home, 'service.json')

  const records = new Records(join(home, 'customization.sqlite'))
  records.claimNext = () => undefined
  const flow = new Workflow(makeRuntime(), records, makeEngines())
  const app = api(flow)
  await app.listen({ path: socket })
  writeFileSync(
    descriptor,
    JSON.stringify({ socket, pid: process.pid, formatVersion: formats.runs, viewSource: records.viewSource }),
    { mode: 0o600 },
  )
  t.after(async () => {
    await app.close()
    await flow.close()
    records.close()
  })

  const groups = [0, 1].map(i => ({
    id: `set-${i}`,
    purpose: 'development',
    cases: [{ prompt: `Sample ${i + 1}`, expected: `Ans ${i + 1}`, exact: true }],
  }))
  const created = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: 'Count boxes in inventory',
      trial: 'How many boxes in 2 rows of 7?',
      expected: '14',
      exact: true,
      policy: 'specified',
      materialGroups: groups,
    },
  })
  assert.equal(created.statusCode, 202, created.body)
  const id = created.json().id as string

  // Service-level outbound control rejects empty patch (400), accepts tightening (200), rejects silent widen (400)
  assert.equal((await app.inject({ method: 'POST', url: '/api/customization/controls/outbound', payload: {} })).statusCode, 400)
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/customization/controls/outbound', payload: { hostedSearch: false } })).statusCode,
    200,
  )
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/customization/controls/outbound', payload: { hostedSearch: true } })).statusCode,
    400,
  )

  // Per-run direct controls: ZERO 500s across missing required fields, optional omitted reasons, mismatched params, and conflicts
  const ctl = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/customization/runs/${id}/controls`, payload })

  assert.equal((await ctl({ action: 'restrict_outbound' })).statusCode, 400)
  assert.equal((await ctl({ action: 'restrict_outbound', outboundPolicy: {} })).statusCode, 400)
  assert.equal((await ctl({ action: 'restrict_outbound', outboundPolicy: { remoteModel: false }, groupId: 'set-0' })).statusCode, 400)
  assert.equal((await ctl({ action: 'restrict_outbound', outboundPolicy: { remoteModel: false } })).statusCode, 200)
  assert.equal(records.get(id)?.outboundPolicy?.remoteModel, false)
  assert.equal((await ctl({ action: 'restrict_outbound', outboundPolicy: { remoteModel: true } })).statusCode, 400)
  assert.equal((await ctl({ action: 'restrict_outbound', outboundPolicy: { remoteModel: true }, allowWiden: true })).statusCode, 200)
  assert.equal(records.get(id)?.outboundPolicy?.remoteModel, true)

  assert.equal((await ctl({ action: 'revoke_material' })).statusCode, 400)
  assert.equal((await ctl({ action: 'revoke_material', groupId: '   ' })).statusCode, 400)
  assert.equal((await ctl({ action: 'revoke_material', groupId: 'nonexistent-group' })).statusCode, 404)
  // Omitting optional reason succeeds with natural default (200, NEVER 500)
  const revoked = await ctl({ action: 'revoke_material', groupId: 'set-0' })
  assert.equal(revoked.statusCode, 200, revoked.body)
  assert.ok(records.get(id)?.materialGroups?.find((g) => g.id === 'set-0')?.revokedAt)
  assert.ok(records.get(id)?.materialGroups?.find((g) => g.id === 'set-0')?.revokedReason)
  // Obsolete open_material action is rejected (400)
  assert.equal((await ctl({ action: 'open_material', groupId: 'set-0' })).statusCode, 400)
  // Obsolete reconcile_restore action is rejected (400)
  assert.equal((await ctl({ action: 'reconcile_restore' })).statusCode, 400)
  // Block publication with omitted optional reason succeeds with natural default (200, NEVER 500)
  const blocked = await ctl({ action: 'block_publication' })
  assert.equal(blocked.statusCode, 200, blocked.body)
  assert.ok(records.get(id)?.publicationBlocked?.reason)

  // Real CLI commands over Unix socket: omit --reason on revoke-material & block-publish, inspect-seal, add-opinion
  async function runCli(args: string[]) {
    const child = spawn(process.execPath, [cliScript, ...args], {
      cwd: root,
      env: { HOME: root, HG_CUSTOMIZATION_DIR: home },
    })
    child.stdin.end()
    const [[code], stdout, stderr] = await Promise.all([
      once(child, 'close'),
      streamText(child.stdout),
      streamText(child.stderr),
    ])
    return { code, stdout, stderr }
  }

  const cliRevoke = await runCli(['revoke-material', id, '--group', 'set-1', '--json'])
  assert.equal(cliRevoke.code, 0, cliRevoke.stderr)
  assert.ok(JSON.parse(cliRevoke.stdout).materialGroups.find((g: { id: string; revokedAt?: number }) => g.id === 'set-1')?.revokedAt)

  const cliBlock = await runCli(['block-publish', id, '--json'])
  assert.equal(cliBlock.code, 0, cliBlock.stderr)
  assert.ok(JSON.parse(cliBlock.stdout).publicationBlocked?.reason)

  // Mark run unchanged and verify CLI add-opinion end-to-end
  const stored = records.get(id)!
  stored.stage = 'unchanged'
  records.put(stored)
  const cliOpinion = await runCli(['add-opinion', id, '--basis', '人工复核补证', '--json'])
  assert.equal(cliOpinion.code, 0, cliOpinion.stderr)
  assert.equal(JSON.parse(cliOpinion.stdout).revision.basis, '人工复核补证')
  assert.equal(JSON.parse(cliOpinion.stdout).revision.audience, 'private')
})

test('explicit deliveryReview vs ordinary commission, priorDeliveryReview on unreviewed continuation, and fixed reused bundle deliveryReview', async (t) => {
  const dir = tempDir(t, 'hg-real-collab-')
  let deliveryReviewCalls = 0
  const engines = makeEngines({
    session: async ({ tools }) => {
      const prepare = tools.find((tool) => tool.name === 'prepare_trial')!
      const propose = tools.find((tool) => tool.name === 'propose_candidate')!
      const finishTool = tools.find((tool) => tool.name === 'finish')!
      await prepare.execute({ baseline: true })
      await propose.execute({
        reason: '构造分流技能并验证交付版独立复核触发边界',
        hypothesis: { candidate: 0, examples: [1], cause: '缺少规则', prediction: '补寄 R 自取 P' },
        author: [{ name: 'order-router', description: 'Route', summary: 'Route', body: '# Route\nR/P' }],
      })
      await finishTool.execute({ candidate: 1, reason: '完成本版研发。' })
    },
    acceptanceSession: async ({ tools, finish, instructions }) => {
      deliveryReviewCalls++
      if (deliveryReviewCalls === 2) assert.match(instructions, /由你答复选版建议.*defer/)
      const submit = tools.find((tool) => tool.name === finish)
      assert.ok(submit, 'delivery review session must expose finish tool')
      const res = (await submit.execute({
        findings: deliveryReviewCalls === 2
          ? [{ area: 'reuse', action: 'defer', text: '仅核对了单份输入，尚不能判断能否日常复用。' }]
          : [{ area: 'replacement', action: 'replace', text: '建议采用候选。' }],
        limitations: ['离线单次交付版独立意见测试'],
        disputes: [],
      })) as { error?: string }
      assert.equal(res.error, undefined, JSON.stringify(res))
    },
    answer: async ({ prompt, skills }) => ({
      output: skills?.length ? `${prompt.split(' ')[0]} ${prompt.includes('补寄') ? 'R' : 'P'}` : 'BASE-WRONG',
      durationMs: 3,
      skillRead: Boolean(skills?.length),
    }),
  })
  const { records, app } = openStack(t, dir, makeRuntime(), engines)

  // Ordinary commission (deliveryReview omitted, policy omitted): autonomous collaboration works,
  //    NO automatic delivery-version independent review!
  const ordRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '按订单类型分流',
      trial: '001 自取',
      expected: '001 P',
      exact: true,
    },
  })
  assert.equal(ordRes.statusCode, 202, ordRes.body)
  const ordId = ordRes.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(ordId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const ordDone = records.get(ordId)!
  assert.equal(ordDone.stage, 'ready', `${ordDone.error} :: ${JSON.stringify(ordDone.activities.slice(-8))}`)
  assert.equal(ordDone.deliveryReview, false)
  assert.equal(deliveryReviewCalls, 0, 'Ordinary commission must NOT trigger delivery-version independent review')

  // Explicit deliveryReview: true triggers ONCE in fresh independent context (even after consultation)
  const revRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '按订单类型分流',
      trial: '001 自取',
      expected: '001 P',
      exact: true,
      deliveryReview: true,
      recommendationRequest: 'required',
    },
  })
  assert.equal(revRes.statusCode, 202, revRes.body)
  const revId = revRes.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(revId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const revDone = records.get(revId)!
  assert.equal(revDone.stage, 'ready', revDone.error)
  assert.equal(revDone.deliveryReview, true)
  assert.ok(revDone.limitations?.some(note => note.includes('主 Agent 尚未给出建议')),
    'An independent opinion cannot fill in a missing lead recommendation')
  const unable = structuredClone(revDone)
  unable.selectionRationale!.decision = 'no_selection'
  unable.selectionRationale!.reason = '没有足够证据判断。'
  assert.doesNotMatch(commissionSummary(unable).limitations.join(' '), /尚未给出建议/)
  assert.equal(deliveryReviewCalls, 1, 'Explicit deliveryReview must run ONCE in fresh context without forced rework loop')

  // Continuation from reviewed run WITHOUT deliveryReview explicitly distinguishes old reviewed vs new unreviewed!
  const contRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId: revId,
      goal: '按订单类型分流（补充规则）',
      trial: '001 自取',
      expected: '001 P',
      exact: true,
      deliveryReview: false,
    },
  })
  assert.equal(contRes.statusCode, 202, contRes.body)
  const contId = contRes.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(contId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const contDone = records.get(contId)!
  assert.equal(contDone.stage, 'ready', contDone.error)
  assert.equal(contDone.priorDeliveryReview?.runId, revId)
  assert.equal(deliveryReviewCalls, 1, 'Unreviewed continuation must not run delivery review')
  assert.ok(contDone.limitations?.some((l) => l.includes('尚未经独立交付复核')))

  const fixed = { parentId: contId, reuseSkill: true }
  for (const variant of [undefined, { bare: true }]) {
    const rejected = await app.inject({
      method: 'POST', url: '/api/customization/runs',
      payload: { ...fixed, variant, recommendationRequest: 'required' },
    })
    assert.equal(rejected.statusCode, 400, rejected.body)
    assert.match(rejected.body, variant ? /组件对照.*选版建议/ : /没有主 Agent.*复核 Agent/)
  }
  // No implicit transfer of a parent's required recommendation to a new fixed run.
  assert.equal(contDone.recommendationRequest, 'required')
  const plain = await app.inject({ method: 'POST', url: '/api/customization/runs', payload: fixed })
  assert.equal(plain.statusCode, 202, plain.body)
  const plainId = plain.json().id
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(plainId)?.stage ?? '')) {
    await new Promise(r => setTimeout(r, 20))
  }
  const plainDone = records.get(plainId)!
  assert.equal(plainDone.stage, 'ready', plainDone.error)
  assert.equal(plainDone.recommendationRequest, 'optional')
  assert.equal(plainDone.deliveryReview, false)
  assert.equal(deliveryReviewCalls, 1)

  // Fixed reused bundle (reuseSkill: true) ALSO supports explicit deliveryReview: true without modifying the bundle!
  const reuseRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId: contId,
      goal: '按订单类型分流（补充规则）',
      trial: '001 自取',
      expected: '001 P',
      exact: true,
      reuseSkill: true,
      deliveryReview: true,
      recommendationRequest: 'required',
    },
  })
  assert.equal(reuseRes.statusCode, 202, reuseRes.body)
  const reuseId = reuseRes.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(reuseId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const reuseDone = records.get(reuseId)!
  assert.equal(reuseDone.stage, 'ready', reuseDone.error)
  assert.equal(reuseDone.deliveryReview, true)
  assert.equal(reuseDone.selectionRationale, undefined)
  assert.ok(!reuseDone.limitations?.some(note => note.includes('尚未给出建议')))
  const report = await app.inject({ method: 'GET', url: '/api/customization/runs/' + reuseId + '/download?format=report' })
  assert.equal(report.statusCode, 200, report.body)
  const { opinions, recommendationAuthor, limitations } = report.json()
  assert.equal(recommendationAuthor, 'reviewer')
  assert.equal(opinions.length, 1)
  assert.partialDeepStrictEqual(opinions[0], { author: 'reviewer', action: 'defer', text: '仅核对了单份输入，尚不能判断能否日常复用。' })
  assert.doesNotMatch(JSON.stringify(limitations), /尚未给出建议/)
  const corrected = structuredClone(reuseDone)
  const findings = corrected.acceptance!.field!.report!.findings
  findings.push({ id: 'revision', area: 'batch', text: '撤回前述建议，只报告本批表现。', links: [], supersedes: findings[0].id })
  assert.match(commissionSummary(corrected).limitations.join(' '), /复核 Agent 尚未给出建议/)
  assert.equal(deliveryReviewCalls, 2, 'Fixed reused bundle with deliveryReview: true must run independent review ONCE')
})

test('research can import public plugins without carrying restricted materials and stops on revocation', async (t) => {
  const dir = tempDir(t, 'hg-research-')
  const records = new Records(join(dir, 'db.sqlite'))
  t.after(() => records.close())
  records.saveDiscoverySettings({ enabled: ['skills-sh'], marketplaces: [] })
  const goalOnlyRun: Run = {
    id: 'goal-only',
    title: 'Internal goal',
    goal: 'Handle internal worksheet rules',
    mode: 'offline',
    stage: 'planning',
    planner: 'offline',
    actor: 'offline',
    harnessVersion: '1',
    activities: [],
    createdAt: 1,
    updatedAt: 1,
    materialGroups: [
      {
        id: 'development-inputs',
        label: '研发默认',
        purpose: 'development',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: true,
        caseCount: 0,
      },
    ],
  }
  records.put(goalOnlyRun)
  assert.equal(hasRestrictedSessionMaterial(goalOnlyRun), true)
  assert.equal(outboundAuthorizedContext(goalOnlyRun, records).allowed, false)
  const blockedClean = await runCleanOutboundResearch({
    run: goalOnlyRun,
    records,
    signal: t.signal,
    request: { model: { model: 'offline', baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture-only' }, signal: t.signal },
    session: async () => assert.fail('must not open session without authorized outbound context'),
    log: () => {},
  })
  assert.equal(blockedClean.ok, false)
  assert.equal(blockedClean.blocked, true)

  // Mixed-permission clean outbound research searches/inspects/imports plugin from offline transport
  //    without inheriting tainted sources/findings/evidence/cache, and stops on live revocation
  const mixedRun: Run = {
    ...goalOnlyRun,
    id: 'mixed-clean',
    goal: 'Parse tabular worksheets', goalAllowOutboundSearch: true,
    sources: [{ id: 'tainted-src', title: 'SECRET-TAINTED-SOURCE', url: 'https://tainted.invalid', excerpt: 'SECRET' }],
    findings: [{ id: 'f1', claim: 'TAINTED-FINDING', rationale: 'TAINTED', relation: 'supports', evidenceId: 'tainted-ev', at: 1 }],
    evidence: [{ id: 'tainted-ev', kind: 'analysis', title: 'TAINTED-EVIDENCE', at: 1, excerpt: 'SECRET' }],
    researchCache: { owner: 'mixed-clean', results: [{ job: { id: 'j1', tool: 'search_web', status: 'done', startedAt: 1 }, result: { results: [] } }] },
    materialGroups: [
      {
        id: 'development-inputs',
        label: '公开目标',
        purpose: 'development',
        mandatory: false,
        allowOutboundSearch: true,
        allowDistribution: true,
        caseCount: 0,
      },
      {
        id: 'restricted-local',
        label: '受限研发样例',
        purpose: 'development',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: true,
        caseCount: 1,
      },
    ],
    developmentCases: [
      { id: 'restricted-local#1', groupId: 'restricted-local', case: { prompt: 'INTERNAL-ONLY-OBS' } },
    ],
  }
  records.put(mixedRun)
  // Ordinary tainted session cannot search directly
  assert.equal(checkSessionOutboundSearch(mixedRun, records).allowed, false)
  const remote = fixtureOrigin()
  const catalog = new RunCatalog([], mixedRun.id, 'codex')
  const cleanResult = await runCleanOutboundResearch({
    run: mixedRun,
    records,
    catalog,
    signal: t.signal,
    request: { model: { model: 'offline', baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture-only' }, signal: t.signal },
    transport: () => remote.io,
    log: () => {},
    session: async (s) => {
      assert.doesNotMatch(JSON.stringify(s.context), /INTERNAL-ONLY-OBS|TAINTED/)
      const call = (name: string, args: Record<string, unknown>) =>
        s.tools.find((tool) => tool.name === name)!.execute(args) as Promise<Record<string, any>>
      // Clean session must NOT see tainted sources from parent run
      const listed = await call('list_sources', {})
      assert.doesNotMatch(JSON.stringify(listed), /tainted-src|TAINTED/)
      const search = await call('search_plugins', { query: 'Parse tabular worksheets' })
      assert.equal(search.error, undefined, JSON.stringify(search))
      assert.equal(search.total, 1)
      const inspect = await call('inspect_plugin', { id: search.candidates[0].id })
      assert.equal(inspect.error, undefined, JSON.stringify(inspect))
      const imp = await call('import_plugin', { inspectionId: inspect.inspectionId, subdirs: ['skills/sample-table'] })
      assert.equal(imp.error, undefined, JSON.stringify(imp))
      assert.equal(imp.components.length, 1)
      await call('finish_public_research', { summary: 'Imported sample-table cleanly.' })
    },
  })
  assert.equal(cleanResult.ok, true)
  assert.equal(mixedRun.discoveries?.length, 1)
  assert.equal(cleanResult.importedPlugins?.length, 1)

  assert.equal(mixedRun.pluginSearches?.['skills-sh']?.searches, 1)
  // A public goal remaining available must not authorize re-sending a withdrawn case.
  const partial = structuredClone(mixedRun)
  partial.id = 'partial-withdrawal'
  partial.materialGroups![1].allowOutboundSearch = true
  records.put(partial)
  const withdrawn = await runCleanOutboundResearch({
    run: partial, records, signal: t.signal,
    request: { model: { model: 'offline', baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture-only' }, signal: t.signal },
    log: () => {},
    session: async s => {
      assert.match(JSON.stringify(s.context), /INTERNAL-ONLY-OBS/)
      partial.materialGroups![1].revokedAt = Date.now()
      records.put(partial)
      assert.equal(checkSessionOutboundSearch(partial, records).allowed, false)
      assert.equal(outboundAuthorizedContext(partial, records).allowed, true)
      s.beforeSend!()
    },
  })
  assert.equal(withdrawn.blocked, true)

  // Live revocation mid-session blocks import and returns ok: false, blocked: true
  const revokedClean = await runCleanOutboundResearch({
    run: mixedRun,
    records,
    catalog: new RunCatalog([], mixedRun.id, 'codex'),
    signal: t.signal,
    request: { model: { model: 'offline', baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture-only' }, signal: t.signal },
    transport: () => fixtureOrigin().io,
    log: () => {},
    session: async (s) => {
      const call = (name: string, args: Record<string, unknown>) =>
        s.tools.find((tool) => tool.name === name)!.execute(args) as Promise<Record<string, any>>
      const search = await call('search_plugins', { query: 'tabular tools' })
      assert.equal(search.total, 1)
      // Simulate live restrict_outbound mid-flight
      records.saveServiceOutboundPolicy({
        remoteModel: true,
        toolNetwork: false,
        hostedSearch: false,
        updatedAt: Date.now(),
        updatedBy: 'user_control',
      })
      const inspect = await call('inspect_plugin', { id: search.candidates[0].id })
      assert.equal(inspect.blocked, true)
      await call('finish_public_research', { summary: 'Stopped after revocation.' })
    },
  })
  assert.equal(revokedClean.ok, false)
  assert.equal(revokedClean.blocked, true)
})

test('live upstream lineage revocation and strict default baseline', nativeFixture('codex'), async (t) => {
  const { launchGovernanceBlocked } = await import('../src/delivery-launch.ts')
  const multiVerRt = withLocalCodex(makeRuntime(), ['test-2.0'])
  const stackDir = tempDir(t, 'hg-integration-e2e-')
  const prevHome = process.env.HG_CUSTOMIZATION_DIR
  process.env.HG_CUSTOMIZATION_DIR = stackDir
  t.after(() => {
    if (prevHome === undefined) delete process.env.HG_CUSTOMIZATION_DIR
    else process.env.HG_CUSTOMIZATION_DIR = prevHome
  })
  const stack = openStack(
    t,
    stackDir,
    multiVerRt,
    makeEngines({
      answer: async ({ skills }) => {
        return { output: skills?.length ? 'OK' : 'OLD', durationMs: 2, skillRead: Boolean(skills?.length) }
      },
      session: async (session) => {
        const propose = session.tools.find((tool) => tool.name === 'propose_candidate')!
        const prep = session.tools.find((tool) => tool.name === 'prepare_trial')!
        const check = session.tools.find((tool) => tool.name === 'check_candidate')!
        const fin = session.tools.find((tool) => tool.name === 'finish')!
        const ctx = session.context as Record<string, unknown>
        const goal = String(ctx.goal ?? '')
        const skillName = goal.includes('独立全新') ? 'independent-skill' : 'lineage-skill'
        await prep.execute({ baseline: true })
        await propose.execute({
          reason: 'draft ' + skillName,
          hypothesis: { candidate: 0, examples: [1], cause: '缺规则', prediction: '返回 OK' },
          author: [{ name: skillName, description: skillName, body: 'Rule for ' + skillName, summary: skillName }],
        })
        await check.execute({ candidate: 1 })
        await fin.execute({ candidate: 1, reason: 'ready ' + skillName, recommendation: 'adopt' })
      },
    }),
  )

  const waitTerminal = async (id: string) => {
    while (!['ready', 'unchanged', 'failed', 'paused'].includes(stack.records.get(id)?.stage ?? '')) {
      await new Promise((r) => setTimeout(r, 20))
    }
    return stack.records.get(id)!
  }

  // Build Run A with two development cases.
  const resA = await stack.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '血缘与撤权集成验证',
      policy: 'specified',
      trial: 'dev-case-1',
      expected: 'OK',
      exact: true,
      materialGroups: [
        {
          id: 'dev-extra',
          label: '附加研发',
          purpose: 'development',
          allowDistribution: true,
          cases: [{ prompt: 'dev-case-2', expected: 'OK', exact: true }],
        },
      ],
    },
  })
  assert.equal(resA.statusCode, 202, resA.body)
  const runA = await waitTerminal(resA.json().id)
  assert.equal(runA.stage, 'ready', runA.error)
  assert.equal((await stack.app.inject({ method: 'POST', url: `/api/customization/runs/${runA.id}/activate`, payload: { expectedSelection: null, expectedReview: stack.records.selectionReview(runA)?.fingerprint } })).statusCode, 200)

  // An incompatible installed harness must not silently replace the selected baseline.
  const incompatCont = await stack.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId: runA.id,
      goal: '不同版本续作',
      policy: 'specified',
      trial: 'dev-case-3',
      expected: 'OK',
      exact: true,
      harnessVersion: 'test-2.0',
    },
  })
  assert.equal(incompatCont.statusCode, 409, incompatCont.body)
  assert.match(incompatCont.json().message, /裸底座|baselineId/)

  // B reuses A's authorized skill. C starts fresh on the bare baseline.
  const resB = await stack.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId: runA.id,
      reuseSkill: true,
      goal: runA.goal,
      policy: 'specified',
      trial: 'reuse-trial-1',
      expected: 'OK',
      exact: true,
    },
  })
  assert.equal(resB.statusCode, 202, resB.body)
  const runB = await waitTerminal(resB.json().id)
  assert.equal(runB.stage, 'ready', runB.error)

  const resC = await stack.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId: runA.id,
      baselineId: null, // explicit bare!
      goal: '独立全新任务',
      policy: 'specified',
      trial: 'indep-trial-1',
      materialGroups: [{ id: 'dev-extra', purpose: 'development', cases: [] }],
      expected: 'OK',
      exact: true,
    },
  })
  assert.equal(resC.statusCode, 202, resC.body)
  const runC = await waitTerminal(resC.json().id)
  assert.equal(runC.stage, 'ready', runC.error)

  // Import Run B into project library BEFORE revoking A
  const imported = await stack.app.inject({
    method: 'POST',
    url: `/api/customization/library/import?projectId=${runA.id}`,
    payload: { kind: 'run', scope: 'project', source: runB.id },
  })
  assert.equal(imported.statusCode, 200, imported.body)
  const draftKey = imported.json().created[0] as string
  assert.equal(typeof draftKey, 'string')
  assert.ok(draftKey.length > 0)

  assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${runA.id}/download` })).statusCode, 200)
  assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${runB.id}/download` })).statusCode, 200)
  assert.equal(launchGovernanceBlocked(stack.records.get(runB.id)!, stack.records), false)

  // Removing an example does not withdraw permissions on the component.
  const revokeDev = await stack.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runA.id}/controls`,
    payload: { action: 'revoke_material', groupId: 'dev-extra', reason: '撤回上游研发来源' },
  })
  assert.equal(revokeDev.statusCode, 200, revokeDev.body)
  for (const { id } of [runA, runB]) {
    assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${id}/download` })).statusCode, 200)
    assert.equal(launchGovernanceBlocked(stack.records.get(id)!, stack.records), false)
  }
  const block = await stack.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runA.id}/controls`,
    payload: { action: 'block_publication', reason: '阻止带走整版' },
  })
  assert.equal(block.statusCode, 200, block.body)
  for (const { id } of [runA, runB]) {
    assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${id}/download` })).statusCode, 409)
    assert.equal(launchGovernanceBlocked(stack.records.get(id)!, stack.records), false)
  }
  assert.equal(
    (await stack.app.inject({
      method: 'POST',
      url: `/api/customization/library/${encodeURIComponent(draftKey)}/publish?projectId=${runA.id}`,
      payload: { reviewed: true },
    })).statusCode,
    409,
  )
  // Explicit baselineId: null STILL succeeds!
  const explicitBare = await stack.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: { parentId: runC.id, baselineId: null, goal: '显式裸底座续作', policy: 'specified', trial: 'explicit-bare-ok', expected: 'OK', exact: true },
  })
  assert.equal(explicitBare.statusCode, 202, explicitBare.body)
  await waitTerminal(explicitBare.json().id)

  // Independent Run C (never reused A's bundle, never shared A's revoked material) stays downloadable & selectable!
  assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${runC.id}/download` })).statusCode, 200)
  assert.equal(
    (await stack.app.inject({ method: 'POST', url: `/api/customization/runs/${runC.id}/activate`, payload: { expectedSelection: runA.id, expectedReview: stack.records.selectionReview(runC)?.fingerprint } })).statusCode,
    200,
  )
})

for (const variant of ['allowed', 'internal', 'withheld', 'revoked'] as const) {
  test('cross-run access follows source permissions without restricting unrelated work: ' + variant, async (t) => {
    const dir = tempDir(t, `hg-hist-${variant}-`)
    let transportCalls = 0
    const actorPrompts: string[] = []
    let childObservedPrep = ''
    let childObservedRecall = ''
    let childObservedPrompt = ''
    let childSearchOutcome: Record<string, unknown> | undefined
    let runCount = 0

    const stack = openStack(
      t,
      dir,
      makeRuntime(),
      makeEngines({
        discoveryTransport: () => ({
          async read() {
            transportCalls++
            return JSON.stringify({
              skills: [
                {
                  id: 'org/repo/public-helper',
                  skillId: 'public-helper',
                  name: 'public-helper',
                  source: 'org/repo',
                  installs: 12,
                },
              ],
            })
          },
          async bytes() {
            transportCalls++
            return Buffer.from('')
          },
          async git() {
            throw new Error('git unused in offline search test')
          },
        }),
        actors: {
          codex: {
            verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
            async answer({ prompt, skills }) {
              actorPrompts.push(prompt)
              const hasSkill = Boolean(skills?.length)
              if (prompt.includes('special-probe-case')) {
                return { output: hasSkill ? 'SPEC-SECRET-99' : 'WRONG', skillRead: hasSkill }
              }
              return { output: hasSkill ? 'OK' : 'BASE', skillRead: hasSkill }
            },
          },
        },
        session: async (session) => {
          const idx = ++runCount
          const call = async (name: string, args: Record<string, unknown> = {}) =>
            (await session.tools.find((tool) => tool.name === name)!.execute(args)) as Record<string, unknown>
          if (idx === 1) {
            await call('prepare_trial', { baseline: true, include: [{ groupId: 'domain-extra', caseId: 'probe' }] })
            const prop = await call('propose_candidate', {
              reason: 'Author first plugin',
              hypothesis: { candidate: 0, examples: [1], cause: '缺规则', prediction: '返回预期答案' },
              author: [
                {
                  name: 'wrapup-skill',
                  description: 'wrapup helper',
                  body: 'Handle domain tasks.',
                  summary: 'Public test plugin',
                },
              ],
            })
            assert.equal(prop.error, undefined, String(prop.error))
            const chk = await call('check_candidate', { candidate: prop.candidate })
            assert.equal(chk.error, undefined, String(chk.error))
            const fin = await call('finish', { candidate: prop.candidate, reason: 'Ready candidate', recommendation: 'adopt' })
            assert.equal(fin.error, undefined, String(fin.error))
            return
          }
          childObservedPrompt = JSON.stringify(session.context)
          const prep = await call('prepare_trial', { baseline: true })
          childObservedPrep = JSON.stringify(prep)
          const recall = await call('recall_project', { runId: parentId })
          childObservedRecall = JSON.stringify(recall)
          const searchTool = session.tools.find((tool) => tool.name === 'search_plugins')
          childSearchOutcome = searchTool
            ? ((await searchTool.execute({ query: 'public helper', providers: ['skills-sh'] })) as Record<string, unknown>)
            : { blocked: true, unmounted: true, hasCleanResearch: session.tools.some((t) => t.name === 'run_public_research') }
          const fin = await call('finish', { candidate: 0, reason: 'Checked bare baseline only' })
          assert.equal(fin.error, undefined, String(fin.error))
        },
      }),
    )

    const allowOutboundSearch = variant === 'allowed'
    const allowDistribution = variant === 'allowed' || variant === 'withheld'
    const createA = await stack.app.inject({
      method: 'POST',
      url: '/api/customization/runs',
      payload: {
        goal: 'SHARED-PUBLIC-GOAL',
        policy: 'specified',
        trial: 'baseline-public-case',
        expected: 'OK',
        exact: true,
        goalAllowOutboundSearch: true,
        materialGroups: [
          { id: 'development-inputs', purpose: 'development', allowOutboundSearch: true },
          {
            id: 'domain-extra',
            label: '附加研发样例',
            purpose: 'development',
            mandatory: false,
            allowOutboundSearch,
            allowDistribution,
            cases: [{ id: 'probe', prompt: 'special-probe-case', expected: 'SPEC-SECRET-99', exact: true }],
          },
        ],
      },
    })
    assert.equal(createA.statusCode, 202, createA.body)
    const parentId = createA.json().id as string
    const waitTerminal = async (id: string) => {
      for (let i = 0; i < 160; i++) {
        const cur = stack.records.get(id)
        if (cur && (cur.stage === 'ready' || cur.stage === 'unchanged' || cur.stage === 'failed' || cur.stage === 'paused')) {
          return cur
        }
        await new Promise((r) => setTimeout(r, 20))
      }
      throw new Error(`timeout waiting for ${id}`)
    }
    const runA = await waitTerminal(parentId)
    assert.equal(runA.stage, 'ready', runA.error)

    if (variant === 'revoked') {
      const rev = await stack.app.inject({
        method: 'POST',
        url: `/api/customization/runs/${parentId}/controls`,
        payload: { action: 'revoke_material', groupId: 'domain-extra', reason: '撤回附加研发组' },
      })
      assert.equal(rev.statusCode, 200, rev.body)
    }

    const actorsBeforeB = actorPrompts.length
    const createB = await stack.app.inject({
      method: 'POST',
      url: '/api/customization/runs',
      payload: {
        parentId,
        baselineId: null,
        reuseSkill: false,
        goal: 'SHARED-PUBLIC-GOAL',
        policy: 'specified',
        trial: 'independent-child-case',
        goalAllowOutboundSearch: true,
        materialGroups: [
          { id: 'development-inputs', purpose: 'development', allowOutboundSearch: true },
          ...(variant === 'allowed' ? [{ id: 'domain-extra', purpose: 'development', mandatory: true }] : []),
        ],
        expected: 'OK',
        exact: true,
      },
    })
    assert.equal(createB.statusCode, 202, createB.body)
    const runB = await waitTerminal(createB.json().id as string)
    assert.equal(runB.stage, 'unchanged', runB.error)
    const childActors = actorPrompts.slice(actorsBeforeB)

    // In ALL 4 variants, the fresh ordinary same-project child keeps independent outbound search!
    assert.equal(transportCalls, 1, `${variant}: fresh bare child must not be over-blocked from outbound search`)
    assert.equal(childSearchOutcome?.blocked, undefined, `${variant}: search_plugins should succeed`)

    if (variant === 'allowed') {
      // Unrestricted parent material flows cleanly into prepare_trial & recall_project with provenance
      assert.match(childObservedPrep, /special-probe-case/)
      assert.match(childObservedPrep, /SPEC-SECRET-99/)
      assert.match(childObservedRecall, /special-probe-case/)
      const regRow = runB.comparisons?.find((c) => c.check.prompt === 'special-probe-case')
      assert.ok(regRow)
      assert.equal(resolveComparisonSource(runB, regRow, stack.records).sourceRunId, parentId)
      assert.ok(childActors.includes('special-probe-case') || regRow.reusedExecutions?.original?.sourceRunId === parentId,
        'the check must use a fresh invocation or the original receipt')
      assert.equal(regRow?.materialGroupId, 'domain-extra')
      // Revoking the source blocks this comparison while the parent package stays available.
      const postRev = await stack.app.inject({
        method: 'POST',
        url: `/api/customization/runs/${parentId}/controls`,
        payload: { action: 'revoke_material', groupId: 'domain-extra', reason: '事后撤回' },
      })
      assert.equal(postRev.statusCode, 200, postRev.body)
      const latestB = stack.records.get(runB.id)!
      assert.equal(resolveComparisonSource(latestB, regRow!, stack.records).usable, false)
      assert.equal(canDeliverRun(stack.records.get(parentId)!, stack.records).allowed, true)
    } else {
      // internal / withheld / revoked: NEVER leak restricted parent prompt, expected, skill draft, or actor regression into clean child!
      assert.doesNotMatch(childObservedPrep, /special-probe-case|SPEC-SECRET-99/, `${variant}: prepare_trial leaked restricted parent case`)
      assert.doesNotMatch(childObservedRecall, /special-probe-case|SPEC-SECRET-99/, `${variant}: recall_project leaked restricted parent case`)
      assert.doesNotMatch(childObservedPrompt, /wrapup-skill/, `${variant}: restricted parent skill leaked into bare child initialDraft`)
      assert.equal(childActors.includes('special-probe-case'), false, `${variant}: child actor executed restricted parent case`)
      if (variant === 'internal') {
        // Contrast: a child that EXPLICITLY includes the restricted group sees its cases AND has direct outbound search blocked!
        const callsBeforeB2 = transportCalls
        const createB2 = await stack.app.inject({
          method: 'POST',
          url: '/api/customization/runs',
          payload: {
            parentId,
            baselineId: null,
            reuseSkill: false,
            goal: 'SHARED-PUBLIC-GOAL',
            policy: 'specified',
            trial: 'restricted-child-case',
            expected: 'OK',
            exact: true,
            materialGroups: [
              {
                id: 'domain-extra',
                mandatory: true,
                label: '附加研发样例',
                purpose: 'development',
                allowOutboundSearch: false,
                allowDistribution: false,
              },
            ],
          },
        })
        assert.equal(createB2.statusCode, 202, createB2.body)
        const runB2 = await waitTerminal(createB2.json().id as string)
        assert.equal(runB2.stage, 'unchanged', runB2.error)
        assert.equal(transportCalls, callsBeforeB2, 'restricted child must NOT reach outbound transport')
        assert.equal(childSearchOutcome?.blocked, true, 'restricted child direct search_plugins must be blocked')
        assert.match(childObservedPrep, /special-probe-case/, 'explicitly authorized restricted child receives its group cases')
        assert.match(childObservedRecall, /special-probe-case/, 'explicitly authorized restricted child can recall its group history')
      }
    }
  })
}
