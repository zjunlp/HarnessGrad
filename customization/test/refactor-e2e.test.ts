import { nativeFixture, withLocalCodex } from './native-fixture.ts'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { text as streamText } from 'node:stream/consumers'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Answer, Comparison, Run, Skill } from '../contract.ts'
import { api } from '../src/api.ts'
import { resolveDefaultBaseline } from '../src/baseline.ts'
import {
  canCallModelDestination,
  canDeliverRun,
  canRegradeComparison,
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
import type { DeliverySupplement } from '../src/delivery-contract.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import type { ScoringPlan } from '../src/evaluation/types.ts'
import { regradeScopedCriterion } from '../src/evaluation/regrade.ts'
import { digest, executionVersion, taskInput } from '../src/execution.ts'
import { authorizedReview, knowledgeTools } from '../src/knowledge.ts'
import { knowledgeStore } from '../src/knowledge-store.ts'
import { publicReviewData } from '../src/public-evidence.ts'
import { Records, StaleEpochError } from '../src/records.ts'
import { attachCriterionToObservation, bindComparisonSample } from '../src/sample-operations.ts'
import { formats } from '../src/store-schema.ts'
import { runUserVerification } from '../src/user-verification.ts'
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
        ...(grant === 'goal' && { goalAllowOutboundSearch: true }),
        ...(grant === 'materials' && {
          materialGroups: [{ id: 'development-inputs', purpose: 'development', allowOutboundSearch: true }],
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
        const { messages, ...clues } = (session.context as { authorizedForOutbound: {
          messages: { text: string }[], goal?: string, dailyRequest?: string, trial?: string, reference?: string,
        } }).authorizedForOutbound
        assert.deepEqual(messages.map(m => m.text), ['Public clue'])
        assert.deepEqual(clues, grant === 'goal' ? { goal: run.goal } : grant === 'materials'
          ? { dailyRequest: run.dailyRequest, trial: run.trial, reference: run.reference } : {})
        await session.tools.find(tool => tool.name === 'finish_public_research')!.execute({ summary: 'Done' })
      },
    })
    assert.equal(result.ok, true, JSON.stringify(result))
  }
})

test('separately submitted checks default to user_only, mixed materialGroups work in one commission, and continuations do not widen permissions', async (t) => {
  const dir = tempDir(t)
  const { records, flow } = openStack(t, dir)

  // Default validation without validationPurpose -> user_only (never enters run.validation)
  const defaultRun = flow.start({
    goal: '按规则处理订单',
    policy: 'specified',
    trial: '001 自取',
    expected: '001 P',
    exact: true,
    validation: { prompt: '002 补寄', expected: '002 R', exact: true },
  })
  assert.equal(defaultRun.validation, undefined, 'default validation must stay isolated as user_only')
  assert.equal(records.userVerificationCases(defaultRun.id).length, 1)
  assert.equal(defaultRun.materialReceipt?.groups.find((g) => g.groupId === 'validation-cases')?.purpose, 'user_only')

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
      {
        id: 'strict-user-only',
        label: '严格用户核验组',
        purpose: 'user_only',
        cases: [
          { prompt: '004 仅用户核验 A', expected: '004 U', exact: true },
          { prompt: '005 仅用户核验 B', expected: '005 U', exact: true },
        ],
      },
    ],
  })
  assert.equal(mixedRun.validation, undefined)
  assert.equal(mixedRun.developmentCases?.length, 1)
  assert.equal(mixedRun.developmentCases?.[0].case.prompt, '003 研发共享')
  const userCases = records.userVerificationCases(mixedRun.id)
  assert.equal(userCases.length, 2)
  assert.equal(mixedRun.materialReceipt?.groups.find((g) => g.groupId === 'dev-extra')?.releaseTiming, 'immediate')
  assert.equal(mixedRun.materialReceipt?.groups.find((g) => g.groupId === 'strict-user-only')?.releaseTiming, 'explicit_user_share')
  assert.equal(mixedRun.materialGroups?.find((g) => g.id === 'development-inputs')?.allowOutboundSearch, false)

  // Explicit selective sharing: share ONLY case 1 of strict-user-only; case 2 remains isolated!
  const sharedRun = flow.updateRunControls(mixedRun.id, {
    action: 'share_user_cases',
    caseIds: [userCases[0].id],
    includeResult: false,
    note: '仅分享第一条供研发复现',
  })
  assert.equal(sharedRun.sharedUserMaterials?.length, 1)
  assert.equal(sharedRun.sharedUserMaterials?.[0].caseId, userCases[0].id)
  assert.equal(sharedRun.developmentCases?.some((c) => c.case.prompt === '004 仅用户核验 A'), true)
  assert.equal(sharedRun.developmentCases?.some((c) => c.case.prompt === '005 仅用户核验 B'), false)
  assert.deepEqual(
    sharedRun.materialGroups?.find((g) => g.id === 'strict-user-only')?.sharedCaseIds,
    [userCases[0].id],
  )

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

  // Lock closing cutoff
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

test('isolated user_only deterministic verification runs without acceptance model session and constrains recommendation without rework or leakage', async (t) => {
  const dir = tempDir(t)
  let acceptanceModelCalls = 0
  const engines = makeEngines({
    acceptanceSession: async () => {
      acceptanceModelCalls++
      throw new Error('user_only deterministic verification must never start an acceptance model session')
    },
    answer: async ({ prompt, skills }) => ({
      // Candidate passes public trial "001 自取" -> "001 P", but FAILS user_only "SECRET-999"
      output: prompt.includes('SECRET-999') ? 'WRONG-OUTPUT' : skills?.length ? '001 P' : 'orig',
      durationMs: 4,
      skillRead: Boolean(skills?.length),
    }),
  })
  const runtime = makeRuntime()
  const { records, flow, app } = openStack(t, dir, runtime, engines)

  const run = flow.start({
    goal: '订单分流',
    policy: 'specified',
    trial: '001 自取',
    expected: '001 P',
    exact: true,
    validation: { prompt: 'SECRET-999 补寄', expected: 'SECRET-999 R', exact: true },
  })
  await flow.pause(run.id)

  // Lock run as packaged ready with an adoption recommendation
  const archive = await buildTestZip(t.signal)
  const archiveSha = createHash('sha256').update(archive).digest('hex')
  const stored = records.get(run.id)!
  stored.stage = 'ready'
  stored.restored = true
  stored.skills = [sampleSkill]
  stored.skill = sampleSkill
  stored.selectedAttempt = 1
  stored.decision = 'adopt'
  stored.conclusion = '公开核验通过，建议采用。'
  stored.delivery = {
    candidate: 1,
    status: 'ready',
    install: 'pass',
    smoke: 'pass',
    remove: 'pass',
    archiveSha256: archiveSha,
  }
  stored.collaboration = { exchanges: [] }
  records.put(stored, archive)

  // Execute isolated user_only verification directly on the delivered ZIP
  const report = await runUserVerification({
    run: records.get(run.id)!,
    runtime,
    records,
    engines,
    targetKind: 'candidate',
    targetCandidate: 1,
    skills: [sampleSkill],
    baseline: [],
    archiveBytes: archive,
    archiveSha256: archiveSha,
    signal: t.signal,
  })

  assert.equal(acceptanceModelCalls, 0, 'deterministic user_only check must not invoke acceptance model session')
  assert.ok(report)
  assert.equal(report.status, 'failed')
  assert.equal(report.mandatoryFailed, 1)
  assert.equal(report.recommendationConstrained, true)
  assert.equal(report.results[0].method, 'deterministic')

  // Authorized user-facing snapshot constrains recommendation without triggering rework or leaking into ZIP/author notes
  const view = (await app.inject({ method: 'GET', url: `/api/customization/runs/${run.id}` })).json()
  assert.equal(view.stage, 'ready', 'user_only failure must never trigger rework')
  assert.equal(view.decision, 'no_selection', 'mandatory user_only failure must constrain adopt recommendation')
  assert.equal(view.userVerification.status, 'failed')
  assert.doesNotMatch(JSON.stringify(view.collaboration ?? {}), /SECRET-999/)
  assert.doesNotMatch(JSON.stringify(view.comparisons ?? []), /SECRET-999/)
  const zipFiles = unzipSync(records.archive(run.id)!)
  for (const bytes of Object.values(zipFiles)) {
    assert.doesNotMatch(strFromU8(bytes), /SECRET-999|WRONG-OUTPUT/)
  }

  // Verify remote actor destination block cleanly reports status='blocked' without dispatch
  const remoteRun = flow.start({
    goal: '远端受限核验',
    policy: 'specified',
    trial: '001 自取',
    expected: '001 P',
    exact: true,
    validation: { prompt: 'REMOTE-CHECK', expected: 'OK', exact: true },
    outboundPolicy: { remoteModel: false },
  })
  const remoteRuntime = makeRuntime({
    actor: { ...runtime.actor, baseUrl: 'https://remote.example.invalid/v1' },
  })
  const blockedReport = await runUserVerification({
    run: records.get(remoteRun.id)!,
    runtime: remoteRuntime,
    records,
    engines,
    targetKind: 'baseline',
    skills: [],
    baseline: [],
    signal: t.signal,
  })
  assert.equal(blockedReport?.status, 'blocked')
  assert.equal(blockedReport?.results[0].blockReason, 'actor_destination_blocked')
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
        releaseTiming: 'immediate',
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
        publicCase: { example: 1, id: 'dev-1', revision: 1, round: 0 },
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
  const parsedReview = JSON.parse(publicReviewData(devRun, 1, undefined, [], 0, 'fixture-key', records))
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
    planId: 'P1',
    check,
    candidate: answer,
    executionIds: { candidate: ticket.id },
  }
  bindComparisonSample(obsRow, { planId: 'P1', planVersion: 1, committedAt: 10, scored: false })
  assert.equal(obsRow.sample?.scored, false)

  const obsRun: Run = { ...sharedDevelopmentRun(), id: 'obs-run', executionHistory: [ticket], comparisons: [obsRow] }
  const attached = await attachCriterionToObservation({
    run: obsRun,
    row: obsRow,
    reason: '用户审阅观察答卷后确认标准格式应为 RESULT-42',
    expected: 'RESULT-42',
    match: 'exact',
    priorInspectedAt: 20,
    grading: { model: makeRuntime().planner, signal: t.signal, grade: makeEngines().grade },
  })
  assert.deepEqual(attached.reusedAnswers, ['candidate'])
  assert.equal(attached.verdicts.candidate?.status, 'pass')
  assert.equal(attached.postHocEvaluation.priorBlind, false)
  assert.equal(attached.postHocEvaluation.priorInspectedAt, 20)
  assert.equal(obsRow.sample?.scored, true)
  assert.equal(obsRow.sample?.postHoc, true)
  assert.equal(obsRow.observeOnly, undefined)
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
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: true,
        caseCount: 1,
      },
      {
        id: 'public-materials',
        label: '获准联网材料',
        purpose: 'development',
        releaseTiming: 'immediate',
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

test('a partial scoped regrade saves completed pairs and suspends unresolved cases', async (t) => {
  const check = { label: 'R1', prompt: '格式检查', expected: 'A1', purpose: '核验', match: 'exact' as const }
  const origAns: Answer = { output: 'A0', durationMs: 2, skillRead: false }
  const candAns: Answer = { output: 'A2', durationMs: 2, skillRead: true }
  const repOrig: Answer = { output: 'A0', durationMs: 2, skillRead: false }
  const repCand: Answer = { output: 'A2', durationMs: 2, skillRead: true }
  const mkTicket = (id: string, side: 'original' | 'candidate', ans: Answer) =>
    makeTicket({
      id,
      at: 1,
      side,
      input: taskInput(check),
      version: 'v1',
      answerDigest: digest(ans),
    })
  const receipts = [
    mkTicket('e-o1', 'original', origAns),
    mkTicket('e-c1', 'candidate', candAns),
    mkTicket('e-o2', 'original', repOrig),
    mkTicket('e-c2', 'candidate', repCand),
  ]
  const ctx = { model: makeRuntime().planner, signal: t.signal, grade: makeEngines().grade, receipts }
  const repeat: Comparison = {
    kind: 'development',
    source: 'user',
    check,
    original: repOrig,
    candidate: repCand,
    executionIds: { original: 'e-o2', candidate: 'e-c2' },
  }
  const row: Comparison = {
    kind: 'development',
    source: 'user',
    check,
    original: origAns,
    candidate: candAns,
    executionIds: { original: 'e-o1', candidate: 'e-c1' },
    repetitions: [repeat],
  }
  row.grading = await prepareGrading(row, ctx)
  const [ov, cv] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
  row.originalVerdict = ov
  row.candidateVerdict = cv
  repeat.grading = row.grading
  const [rov, rcv] = await evaluateAnswers(repeat, ['original', 'candidate'], ctx)
  repeat.originalVerdict = rov
  repeat.candidateVerdict = rcv

  const newScoring = {
    criteria: [{ id: 'c1', kind: 'text' as const, requirement: '输出应为 A2', expected: 'A2' }],
    tests: [
      { name: 'pass', output: 'A2', expected: { c1: 'pass' as const } },
      { name: 'fail', output: 'A0', expected: { c1: 'fail' as const } },
    ],
  }
  // Scoped regrade over row 0 (valid) + row 1 (missing -> partial failure suspends)
  const partial = await regradeScopedCriterion([row], [0, 1], { reason: '更正共享判据', scoring: newScoring }, ctx)
  assert.equal(partial.complete, false)
  assert.equal(partial.suspended, true)
  assert.deepEqual(partial.updatedIndices, [0])
  assert.equal(partial.failedIndices.length, 1)
  assert.equal(row.candidateVerdict?.status, 'pass')
  assert.equal(row.originalVerdict?.status, 'fail')
  assert.equal(row.repetitions![0].candidateVerdict?.status, 'pass')
  assert.equal(row.repetitions![0].originalVerdict?.status, 'fail')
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

test('ZIP stays immutable across opinion revisions; supplement failure restricts availability & blocks selection; optimistic selection conflict returns diff; download checks permissions & emits SHA-256 + scope', async (t) => {
  const dir = tempDir(t)
  const { records, flow, app } = openStack(t, dir)

  const makeReadyRun = async (goal: string, parentId?: string) => {
    const started = flow.start({ goal, parentId, policy: 'trial', trial: '001' })
    await flow.pause(started.id)
    const r = records.get(started.id)!
    const zip = await buildTestZip(t.signal)
    const sha = createHash('sha256').update(zip).digest('hex')
    r.stage = 'ready'
    r.restored = true
    r.skills = [sampleSkill]
    r.skill = sampleSkill
    r.selectedAttempt = 1
    r.decision = 'adopt'
    r.conclusion = '初审通过'
    r.downloadUrl = `/api/customization/runs/${r.id}/download`
    r.delivery = {
      candidate: 1,
      status: 'ready',
      install: 'pass',
      smoke: 'pass',
      remove: 'pass',
      archiveSha256: sha,
      trialLinks: [{ sample: 1, originalExecutionId: 'dev-1', reinstallExecutionId: 'reinstall-1' }],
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

  // Formal opinion revision updates report & view WITHOUT changing ZIP SHA-256
  const opRes = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${first.run.id}/opinions`,
    payload: {
      author: 'reviewer',
      basis: '新增反证需限定适用范围',
      decision: 'no_selection',
      limitations: ['不适用于跨境多币种订单'],
      trigger: 'manual_review',
    },
  })
  assert.equal(opRes.statusCode, 200)
  const reportRes = await app.inject({
    method: 'GET',
    url: `/api/customization/runs/${first.run.id}/download?format=report`,
  })
  assert.equal(reportRes.statusCode, 200)
  const reportJson = reportRes.json()
  assert.equal(reportJson.archiveSha256, first.sha)
  assert.equal(reportJson.decision, 'no_selection')
  assert.ok(reportJson.limitations.includes('不适用于跨境多币种订单'))
  assert.equal(reportJson.opinionRevisions.length, 1)
  assert.equal(reportJson.trialLinks[0].originalExecutionId, 'dev-1')
  const dl2 = await app.inject({ method: 'GET', url: `/api/customization/runs/${first.run.id}/download` })
  assert.equal(dl2.headers['x-harnessgrad-sha256'], first.sha, 'opinion revision must never alter ZIP digest')

  // Optimistic selection succeeds with expectedSelection: null, then stale second attempt returns 409 diff
  const sel1 = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${first.run.id}/activate`,
    payload: { expectedSelection: null, expectedArchiveSha256: first.sha },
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

  // Required-entry delivery supplement failure immediately restricts availability, withdraws adopt, blocks select
  const failedSupplement: DeliverySupplement = {
    archiveSha256: second.sha,
    at: Date.now(),
    status: 'fail',
    report: {
      ...second.run.delivery!.report!,
      tools: { status: 'fail', detail: 'route.py returned wrong exit code' },
      entries: [
        {
          component: 'order-router',
          kind: 'python',
          entry: 'scripts/route.py',
          required: true,
          tool: { status: 'fail', detail: 'non-zero exit' },
          permissions: { status: 'pass', detail: 'ok' },
        },
      ],
    },
  }
  records.recordSupplement(second.run.id, failedSupplement)
  const restrictedView = (await app.inject({ method: 'GET', url: `/api/customization/runs/${second.run.id}` })).json()
  assert.equal(restrictedView.decision, 'no_selection')
  assert.ok(restrictedView.delivery.supplementRestriction)
  assert.deepEqual(restrictedView.delivery.supplementRestriction.failedEntries, ['order-router:scripts/route.py'])
  // Original historical report stays intact
  assert.equal(restrictedView.delivery.report.tools.status, 'pass')
  // Selection blocked on broken required entry
  const selBroken = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${second.run.id}/activate`,
    payload: { expectedSelection: first.run.id },
  })
  assert.equal(selBroken.statusCode, 409)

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
  // block_publication NEVER blocks authorized internal regrade or isolated tryout/workbench!
  assert.equal(canRegradeComparison(blockedRun, blockedRun.comparisons ?? [], records).allowed, true)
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
  assert.equal(restoredRun.restoreContinuity?.unverifiedIndependence, true)
  assert.equal(checkSessionOutboundSearch(restoredRun, reopened).allowed, false)
  assert.equal(outboundAuthorizedContext(restoredRun, reopened).allowed, false)
  assert.equal(canUseAsBaseline(restoredRun, reopened, { explicit: false }).allowed, false)
  assert.throws(() => restoredFlow.resume(queuedRun.id), /只能继续已暂停或中断的任务|历史时点快照/)
  // Archived snapshot remains explicitly readable for user inspection without per-run unlock.
  assert.equal(reopened.get(queuedRun.id)?.goal, queuedRun.goal)
})

test('CLI verifies a mixed commission, downloads a separate package and report and respects live controls', nativeFixture('codex'), async (t) => {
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
      await prepare.execute({})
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

  // Start via CLI with mixed development + user_only materialGroups and --follow
  const reqBody = JSON.stringify({
    goal: '按订单类型分流，补寄输出 R，自取输出 P',
    policy: 'specified',
    trial: '001 自取',
    expected: '001 P',
    exact: true,
    materialGroups: [
      {
        id: 'dev-group',
        label: '研发共享题',
        purpose: 'development',
        cases: [{ prompt: '002 补寄', expected: '002 R', exact: true }],
      },
      {
        id: 'user-only-group',
        label: '用户独有核验题',
        purpose: 'user_only',
        cases: [{ prompt: '003 补寄', expected: '003 R', exact: true }],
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
  assert.equal(finalRun.userVerification?.status, 'passed')
  assert.equal(finalRun.userVerification?.mandatoryPassed, 1)
  assert.ok(finalRun.comparisons?.some((c) => c.kind === 'development' && c.check.prompt === '002 补寄'))
  // user_only case never leaked into run.comparisons
  assert.doesNotMatch(JSON.stringify(finalRun.comparisons ?? []), /003 补寄/)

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

  // Optimistic select via CLI succeeds with --expected-selection none
  const sel = await runCli([
    'select',
    finalRun.id,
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

test('mixed materialGroups (development + user_only), selective sharing, and validationPurpose=development execute end-to-end via POST', async (t) => {
  const dir = tempDir(t, 'hg-real-mixed-')
  const authorContexts: Record<string, unknown>[] = []
  const answerPrompts: string[] = []
  const engines = makeEngines({
    session: async ({ context, tools }) => {
      authorContexts.push(context as Record<string, unknown>)
      const prepare = tools.find((tool) => tool.name === 'prepare_trial')!
      const propose = tools.find((tool) => tool.name === 'propose_candidate')!
      const finishTool = tools.find((tool) => tool.name === 'finish')!
      await prepare.execute({})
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
      await finishTool.execute({ candidate: 1, reason: '提交验证。' })
    },
    reviewTask: async () => ({ status: 'accept', reason: 'ok' }),
    grade: async (input) => realGrade(input),
    answer: async ({ prompt, skills }) => {
      answerPrompts.push(prompt)
      const code = prompt.includes('补寄') ? 'R' : 'P'
      return {
        output: skills?.length ? `${prompt.split(' ')[0]} ${code}` : 'WRONG',
        durationMs: 4,
        skillRead: Boolean(skills?.length),
      }
    },
  })
  const { records, app } = openStack(t, dir, makeRuntime(), engines)

  // An unknown purpose must fail before a run is created.
  const invalidPurpose = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '分流测试',
      policy: 'specified',
      trial: '001 自取',
      expected: '001 P',
      exact: true,
      validation: { prompt: '002 补寄', expected: '002 R', exact: true },
      validationPurpose: 'unsupported-purpose',
    },
  })
  assert.equal(invalidPurpose.statusCode, 400)

  // Accept validationPurpose=development via real POST (preserves developmentCases, NOT just count)
  const devOnlyPost = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '研发附加例测试',
      policy: 'specified',
      trial: '001 自取',
      expected: '001 P',
      exact: true,
      validation: { prompt: '010 补寄', expected: '010 R', exact: true },
      validationPurpose: 'development',
    },
  })
  assert.equal(devOnlyPost.statusCode, 202, devOnlyPost.body)
  const devOnlyId = devOnlyPost.json().id as string
  const devStored = records.get(devOnlyId)!
  assert.equal(devStored.developmentCases?.length, 1)
  assert.equal(devStored.developmentCases?.[0].case.prompt, '010 补寄')
  assert.equal(devStored.validation, undefined)
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(devOnlyId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(records.get(devOnlyId)?.stage, 'ready', records.get(devOnlyId)?.error)
  assert.ok(
    records.get(devOnlyId)?.comparisons?.some((c) => c.kind === 'development' && c.check.prompt === '010 补寄'),
    'developmentCases must actually execute in comparisons',
  )

  // Mixed materialGroups via real POST: development + user_only (overlapping trial + distinct case)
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
        {
          id: 'user-overlap',
          label: '用户单独核验组',
          purpose: 'user_only',
          cases: [
            { prompt: '001 自取', expected: '001 P', exact: true },
            { prompt: '009 私密未分享', expected: '009 P', exact: true },
          ],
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

  // Development extra case reached author context AND executed
  assert.ok(
    authorContexts.some((ctx) => JSON.stringify(ctx.developmentMaterials ?? []).includes('002 补寄')),
    'developmentMaterials from mixed group must reach author context',
  )
  assert.ok(done.comparisons?.some((c) => c.kind === 'development' && c.check.prompt === '002 补寄'))
  // Neither user_only case leaked to author or comparisons
  assert.equal(authorContexts.some((ctx) => JSON.stringify(ctx).includes('009 私密未分享')), false)

  // User verification ran cleanly in isolation
  const uv = records.userVerificationReport(mixedId)
  assert.ok(uv)
  assert.equal(uv.status, 'passed')
  assert.equal(uv.results.length, 2)

  // Explicit selective sharing via HTTP control shares ONLY chosen case + result
  const uvCasesRes = await app.inject({ method: 'GET', url: `/api/customization/runs/${mixedId}/user-verification` })
  assert.equal(uvCasesRes.statusCode, 200)
  const uvCases = uvCasesRes.json().cases as { id: string; prompt: string }[]
  assert.equal(uvCases.length, 2)
  const shareRes = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${mixedId}/controls`,
    payload: { action: 'share_user_cases', caseIds: [uvCases[0].id], includeResult: true, note: '仅分享第一条结果' },
  })
  assert.equal(shareRes.statusCode, 200, shareRes.body)
  const afterShare = shareRes.json() as Run
  assert.equal(afterShare.sharedUserMaterials?.length, 1)
  assert.equal(afterShare.sharedUserMaterials?.[0].caseId, uvCases[0].id)
  assert.equal(afterShare.sharedUserMaterials?.[0].sharedResult?.status, 'pass')
  assert.equal(afterShare.developmentCases?.some((c) => c.case.prompt === '009 私密未分享'), false)
})

test('continuation never inherits old development validationPurpose onto new retained checks and keeps revoked groups revoked', async (t) => {
  const dir = tempDir(t, 'hg-real-cont-')
  const engines = makeEngines({
    session: async ({ tools }) => {
      const prepare = tools.find((tool) => tool.name === 'prepare_trial')!
      const finishTool = tools.find((tool) => tool.name === 'finish')!
      await prepare.execute({})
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
      validation: { prompt: '002 自取', expected: '002 P', exact: true },
      validationPurpose: 'development',
    },
  })
  assert.equal(parentRes.statusCode, 202, parentRes.body)
  const parentId = parentRes.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(parentId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(records.get(parentId)?.stage, 'unchanged', records.get(parentId)?.error)

  // Before revocation: continuation with brand-new validation and NO validationPurpose MUST default to user_only!
  const unrevokedChildRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId,
      goal: '续作新保留题默认user_only测试',
      policy: 'specified',
      trial: '003 自取',
      expected: '003 P',
      exact: true,
      validation: { prompt: '004 新保留题', expected: '004 P', exact: true },
    },
  })
  assert.equal(unrevokedChildRes.statusCode, 202, unrevokedChildRes.body)
  const unrevokedChildId = unrevokedChildRes.json().id as string
  const unrevokedChild = records.get(unrevokedChildId)!
  assert.equal(unrevokedChild.validation, undefined)
  assert.equal(records.userVerificationCases(unrevokedChildId).length, 1)
  assert.equal(records.userVerificationCases(unrevokedChildId)[0].case.prompt, '004 新保留题')
  assert.equal(unrevokedChild.materialGroups?.find((g) => g.id === 'validation-cases')?.purpose, 'user_only')
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(unrevokedChildId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }

  // Revoke validation-cases on parent via real HTTP controls endpoint
  const revokeRes = await app.inject({
    method: 'POST',
    url: `/api/customization/runs/${parentId}/controls`,
    payload: { action: 'revoke_material', groupId: 'validation-cases', reason: '用户撤回该组材料授权' },
  })
  assert.equal(revokeRes.statusCode, 200, revokeRes.body)

  // Reusing the revoked default group id `validation-cases` on a continuation is strictly rejected (400).
  const blockedRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId,
      goal: '续作重用已撤权分组应拒绝',
      policy: 'specified',
      trial: '003 自取',
      expected: '003 P',
      exact: true,
      validation: { prompt: '004 新保留题', expected: '004 P', exact: true },
    },
  })
  assert.equal(blockedRes.statusCode, 400, blockedRes.body)
  assert.match(blockedRes.body, /validation-cases.*撤权/)

  // Submitting new checks under a distinct fresh materialGroup succeeds and keeps the revoked group revoked.
  const childRes = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId,
      goal: '续作新保留题测试',
      policy: 'specified',
      trial: '003 自取',
      expected: '003 P',
      exact: true,
      materialGroups: [
        {
          id: 'fresh-user-checks',
          label: '新用户核验组',
          purpose: 'user_only',
          cases: [{ prompt: '004 新保留题', expected: '004 P', exact: true }],
        },
      ],
    },
  })
  assert.equal(childRes.statusCode, 202, childRes.body)
  const childId = childRes.json().id as string
  const child = records.get(childId)!
  assert.equal(child.validation, undefined)
  assert.equal(records.userVerificationCases(childId).length, 1)
  assert.equal(records.userVerificationCases(childId)[0].case.prompt, '004 新保留题')
  assert.equal(child.materialGroups?.find((g) => g.id === 'fresh-user-checks')?.purpose, 'user_only')
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(childId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
})

test('user_only registers pre-dispatch running ticket, blocks unknown_in_flight without silent replay, and never leaks failure back to author or Q&A', async (t) => {
  const dir = tempDir(t, 'hg-real-uv-')
  let sawRunningTicketBeforeResolve = false
  let userOnlyDispatchCount = 0
  const dbPath = join(dir, 'customization.sqlite')

  const engines = makeEngines({
    session: async ({ tools }) => {
      const prepare = tools.find((tool) => tool.name === 'prepare_trial')!
      const propose = tools.find((tool) => tool.name === 'propose_candidate')!
      const finishTool = tools.find((tool) => tool.name === 'finish')!
      await prepare.execute({})
      await propose.execute({
        reason: '添加订单分流插件',
        hypothesis: { candidate: 0, examples: [1], cause: '缺规则', prediction: '公开例通过' },
        author: [{ name: 'order-router', description: 'Route', summary: 'Route', body: '# Route\nOutput P.' }],
      })
      await finishTool.execute({ candidate: 1, recommendation: 'adopt', reason: '提交验收' })
    },
    answer: async ({ prompt, skills }) => {
      if (prompt.includes('SECRET-UV-ONLY')) {
        userOnlyDispatchCount++
        // Verify pre-dispatch durable 'running' ticket is ALREADY persisted in SQLite BEFORE actor finishes
        const ro = new DatabaseSync(dbPath, { readOnly: true })
        try {
          const rows = ro.prepare('SELECT data FROM user_verification_executions').all() as { data: string }[]
          if (rows.some((r) => (JSON.parse(r.data) as Execution).status === 'running')) {
            sawRunningTicketBeforeResolve = true
          }
        } finally {
          ro.close()
        }
        return { output: 'WRONG-USER-ONLY', durationMs: 5, skillRead: true }
      }
      return { output: skills?.length ? `${prompt.split(' ')[0]} P` : 'WRONG', durationMs: 3, skillRead: Boolean(skills?.length) }
    },
  })
  const runtime = makeRuntime()
  const { records, app } = openStack(t, dir, runtime, engines)

  const posted = await app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '用户核验隔离与在途防重放',
      policy: 'specified',
      trial: '001 自取',
      expected: '001 P',
      exact: true,
      materialGroups: [
        {
          id: 'dev-pass',
          label: '研发共享通过组',
          purpose: 'development',
          cases: [{ prompt: '002 自取', expected: '002 P', exact: true }],
        },
        {
          id: 'uv-fail',
          label: '仅供用户核验失败组',
          purpose: 'user_only',
          cases: [{ prompt: 'SECRET-UV-ONLY', expected: 'SECRET-UV-ONLY P', exact: true }],
        },
      ],
    },
  })
  assert.equal(posted.statusCode, 202, posted.body)
  const runId = posted.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(runId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }

  assert.equal(sawRunningTicketBeforeResolve, true, 'running ticket must be persisted before actor dispatch')
  assert.equal(userOnlyDispatchCount, 1)

  // Persisted run decision is NOT mutated; ONLY user-facing view constrains recommendation
  const stored = records.get(runId)!
  assert.equal(stored.stage, 'ready', stored.error)
  assert.equal(stored.delivery?.assessment?.decision, 'adopt', 'user_only must not modify the original recommendation')
  assert.equal(stored.delivery?.status, 'unverified')
  assert.equal(stored.decision, 'no_selection', 'the offline adapter did not verify the installed terminal')
  assert.doesNotMatch(JSON.stringify(stored.comparisons ?? []), /SECRET-UV-ONLY|WRONG-USER-ONLY/)

  const userView = (await app.inject({ method: 'GET', url: `/api/customization/runs/${runId}` })).json()
  assert.equal(userView.decision, 'no_selection', 'user-facing view must constrain adopt on mandatory user_only failure')
  assert.equal(userView.userVerification?.status, 'failed')
  assert.equal(userView.userVerification?.recommendationConstrained, true)

  // Case A: Crash AFTER actor wrote sealed submission to disk -> reconciles from sealed receipt without re-dispatching actor
  const rw = new DatabaseSync(dbPath)
  let savedRow!: { run_id: string; case_id: string; side: string; target_key: string; data: string }
  try {
    const existing = rw
      .prepare('SELECT run_id, case_id, side, target_key, data FROM user_verification_executions WHERE run_id=?')
      .get(runId) as { run_id: string; case_id: string; side: string; target_key: string; data: string } | undefined
    assert.ok(existing, 'completed user_verification_execution row must exist')
    savedRow = existing
    const parsed = JSON.parse(existing.data) as Execution
    parsed.status = 'running'
    delete parsed.answerDigest
    delete parsed.endedAt
    rw.prepare(
      'UPDATE user_verification_executions SET data=? WHERE run_id=? AND case_id=? AND side=? AND target_key=?',
    ).run(JSON.stringify(parsed), existing.run_id, existing.case_id, existing.side, existing.target_key)
  } finally {
    rw.close()
  }
  const callsBeforeA = userOnlyDispatchCount
  const reconciled = await runUserVerification({
    run: stored,
    runtime,
    records,
    engines,
    targetKind: 'candidate',
    targetCandidate: 1,
    skills: stored.skills ?? [sampleSkill],
    baseline: [],
    archiveSha256: stored.delivery?.archiveSha256,
    signal: t.signal,
  })
  assert.equal(userOnlyDispatchCount, callsBeforeA, 'reconciled sealed receipt must NOT replay actor')
  assert.equal(reconciled?.status, 'failed')

  // Case B: True mid-flight crash (running ticket with NO sealed submission on disk) -> MUST block (unknown_in_flight) with 0 replay
  const rw2 = new DatabaseSync(dbPath)
  try {
    const parsed = JSON.parse(savedRow.data) as Execution
    parsed.id = 'inflight-unsealed-' + randomUUID()
    parsed.status = 'running'
    delete parsed.receipt
    delete parsed.answerDigest
    delete parsed.endedAt
    rw2.prepare(
      'UPDATE user_verification_executions SET data=? WHERE run_id=? AND case_id=? AND side=? AND target_key=?',
    ).run(JSON.stringify(parsed), savedRow.run_id, savedRow.case_id, savedRow.side, savedRow.target_key)
  } finally {
    rw2.close()
  }
  const callsBeforeB = userOnlyDispatchCount
  const blocked = await runUserVerification({
    run: stored,
    runtime,
    records,
    engines,
    targetKind: 'candidate',
    targetCandidate: 1,
    skills: stored.skills ?? [sampleSkill],
    baseline: [],
    archiveSha256: stored.delivery?.archiveSha256,
    signal: t.signal,
  })
  assert.equal(userOnlyDispatchCount, callsBeforeB, 'unknown in-flight execution must NEVER silently replay')
  assert.equal(blocked?.status, 'blocked')
  assert.equal(blocked?.results[0].blockReason, 'unknown_in_flight')
})

test('live mid-run restrict_outbound and /regrade-scoped work through real HTTP routes', async (t) => {
  const dir = tempDir(t, 'hg-real-gates-')
  let appRef!: ReturnType<typeof api>
  let runIdRef = ''

  const engines = makeEngines({
    session: async ({ tools }) => {
      const prepare = tools.find((tool) => tool.name === 'prepare_trial')!
      const propose = tools.find((tool) => tool.name === 'propose_candidate')!
      const finishTool = tools.find((tool) => tool.name === 'finish')!
      await prepare.execute({})
      await propose.execute({
        reason: '生成插件',
        hypothesis: { candidate: 0, examples: [1], cause: '缺规则', prediction: '通过' },
        author: [{ name: 'order-router', description: 'Route', summary: 'Route', body: '# Route\nOutput P.' }],
      })
      await finishTool.execute({ candidate: 1, recommendation: 'adopt', reason: '提交' })
    },
    answer: async ({ prompt, skills }) => ({
      output: skills?.length ? `${prompt.split(' ')[0]} P` : 'WRONG',
      durationMs: 3,
      skillRead: Boolean(skills?.length),
    }),
  })
  const { records, app } = openStack(t, dir, makeRuntime(), engines)
  appRef = app

  const posted = await appRef.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '范围重判与发布拦截实测',
      policy: 'specified',
      trial: '001 自取',
      expected: '001 P',
      exact: true,
      validation: { prompt: '002 自取', expected: '002 P', exact: true },
      validationPurpose: 'development',
    },
  })
  assert.equal(posted.statusCode, 202, posted.body)
  runIdRef = posted.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(records.get(runIdRef)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const doneRun = records.get(runIdRef)!
  assert.equal(doneRun.stage, 'ready', doneRun.error)
  assert.equal(doneRun.delivery?.assessment?.decision, 'adopt')
  assert.equal(doneRun.regradeSuspension, undefined)
  assert.equal(doneRun.comparisons?.length, 2)

  // Out-of-range comparison index returns 400
  const newScoring = {
    criteria: [{ id: 'c1', kind: 'text', requirement: '输出 001 P', expected: '001 P' }],
    tests: [
      { name: 'pass', output: '001 P', expected: { c1: 'pass' } },
      { name: 'fail', output: 'WRONG', expected: { c1: 'fail' } },
    ],
  }
  const invalidIdx = await appRef.inject({
    method: 'POST',
    url: `/api/customization/runs/${runIdRef}/regrade-scoped`,
    payload: { comparisons: [1, 99], reason: '无效索引检查', scoring: newScoring },
  })
  assert.equal(invalidIdx.statusCode, 400)

  // Real HTTP /regrade-scoped with partial failure (comparison 2 missing saved answer/receipt) suspends adopt decision
  const withMissingAnswer = records.get(runIdRef)!
  const savedCandidate2 = structuredClone(withMissingAnswer.comparisons![1].candidate)
  delete withMissingAnswer.comparisons![1].candidate
  records.put(withMissingAnswer, records.archive(runIdRef)!)
  const partialRegrade = await appRef.inject({
    method: 'POST',
    url: `/api/customization/runs/${runIdRef}/regrade-scoped`,
    payload: {
      comparisons: [1, 2],
      reason: '共同判据更正（含缺失答卷以验证部分失败暂停）',
      scoring: newScoring,
    },
  })
  assert.equal(partialRegrade.statusCode, 200, partialRegrade.body)
  const partialJson = partialRegrade.json()
  assert.equal(partialJson.suspended, true)
  assert.equal(partialJson.complete, false)
  const suspendedView = (await appRef.inject({ method: 'GET', url: `/api/customization/runs/${runIdRef}` })).json()
  assert.equal(suspendedView.decision, 'no_selection', 'partial regrade failure must suspend adopt recommendation')
  assert.ok(suspendedView.regradeSuspension)

  // Clean scoped regrade on [1] updates #1 while KEEPING #2 suspended until #2 is also resolved
  const updatedScoring = {
    criteria: [{ id: 'c1', kind: 'text', requirement: '明确核对输出为 001 P（修正版）', expected: '001 P' }],
    tests: [
      { name: 'pass', output: '001 P', expected: { c1: 'pass' } },
      { name: 'fail', output: 'WRONG', expected: { c1: 'fail' } },
    ],
  }
  const cleanRegrade1 = await appRef.inject({
    method: 'POST',
    url: `/api/customization/runs/${runIdRef}/regrade-scoped`,
    payload: {
      comparisons: [1],
      reason: '仅重判案例 #1，案例 #2 仍待补齐核实',
      scoring: updatedScoring,
    },
  })
  assert.equal(cleanRegrade1.statusCode, 200, cleanRegrade1.body)
  assert.equal(cleanRegrade1.json().suspended, false)
  const stillSuspended = (await appRef.inject({ method: 'GET', url: `/api/customization/runs/${runIdRef}` })).json()
  assert.equal(stillSuspended.decision, 'no_selection', 'unrelated #1 success must not clear pending suspension on #2')
  assert.deepEqual(stillSuspended.regradeSuspension?.affectedComparisons, [2])
  assert.deepEqual(stillSuspended.regradeSuspension?.failedComparisons?.map((f: { comparison: number }) => f.comparison), [2])

  // Restoring #2's sealed answer and resolving [2] clears the remaining suspension cleanly
  const restored = records.get(runIdRef)!
  restored.comparisons![1].candidate = savedCandidate2
  records.put(restored, records.archive(runIdRef)!)
  const cleanRegrade2 = await appRef.inject({
    method: 'POST',
    url: `/api/customization/runs/${runIdRef}/regrade-scoped`,
    payload: {
      comparisons: [2],
      reason: '完成剩余受影响样本 #2 重判',
      scoring: updatedScoring,
    },
  })
  assert.equal(cleanRegrade2.statusCode, 200, cleanRegrade2.body)
  assert.equal(cleanRegrade2.json().suspended, false)
  assert.equal(records.get(runIdRef)?.regradeSuspension, undefined)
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

  const groups = ['development', 'user_only'].map((purpose, i) => ({
    id: `set-${i}`,
    purpose,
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
  // Selective share_user_cases rejects missing/unknown caseIds (400/404)
  assert.equal((await ctl({ action: 'share_user_cases' })).statusCode, 400)
  assert.equal((await ctl({ action: 'share_user_cases', caseIds: ['nonexistent-case'] })).statusCode, 404)
  // Selective sharing of a user_only case succeeds (200) and moves ONLY that case into developmentCases
  const uvList = records.userVerificationCases(id)
  assert.equal(uvList.length, 1)
  const sharedUv = await ctl({ action: 'share_user_cases', caseIds: [uvList[0].id], note: '显式分享该条核验例' })
  assert.equal(sharedUv.statusCode, 200, sharedUv.body)
  assert.ok(records.get(id)?.developmentCases?.some((entry) => entry.id === uvList[0].id))
  assert.ok(records.get(id)?.sharedUserMaterials?.some((entry) => entry.caseId === uvList[0].id))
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
  const cliOpinion = await runCli(['add-opinion', id, '--decision', 'no_selection', '--basis', '人工复核补证', '--author', 'user', '--json'])
  assert.equal(cliOpinion.code, 0, cliOpinion.stderr)
  assert.equal(JSON.parse(cliOpinion.stdout).revision.decision, 'no_selection')
})

test('explicit deliveryReview vs ordinary commission, priorDeliveryReview on unreviewed continuation, and fixed reused bundle deliveryReview', async (t) => {
  const dir = tempDir(t, 'hg-real-collab-')
  let deliveryReviewCalls = 0
  const engines = makeEngines({
    session: async ({ tools }) => {
      const prepare = tools.find((tool) => tool.name === 'prepare_trial')!
      const propose = tools.find((tool) => tool.name === 'propose_candidate')!
      const finishTool = tools.find((tool) => tool.name === 'finish')!
      await prepare.execute({})
      await propose.execute({
        reason: '构造分流技能并验证交付版独立复核触发边界',
        hypothesis: { candidate: 0, examples: [1], cause: '缺少规则', prediction: '补寄 R 自取 P' },
        author: [{ name: 'order-router', description: 'Route', summary: 'Route', body: '# Route\nR/P' }],
      })
      await finishTool.execute({ candidate: 1, reason: '完成本版研发。' })
    },
    acceptanceSession: async ({ tools, finish }) => {
      deliveryReviewCalls++
      const submit = tools.find((tool) => tool.name === finish)
      assert.ok(submit, 'delivery review session must expose finish tool')
      const res = (await submit.execute({
        findings: [],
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
        releaseTiming: 'immediate',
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
  //    without inheriting tainted sources/findings/evidence/cache/projectHistory, and stops on live revocation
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
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: true,
        allowDistribution: true,
        caseCount: 0,
      },
      {
        id: 'restricted-local',
        label: '受限研发样例',
        purpose: 'development',
        releaseTiming: 'immediate',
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

test('continuation inherits only released verification cases and their scoring', nativeFixture('codex'), async (t) => {
  const dir2 = tempDir(t, 'hg-share-cont-')
  const seenContexts: Record<string, unknown>[] = []
  let deliveryReviews = 0
  const stack = openStack(
    t,
    dir2,
    withLocalCodex(makeRuntime()),
    makeEngines({
      session: async ({ context, tools }) => {
        seenContexts.push(context as Record<string, unknown>)
        await tools.find((x) => x.name === 'prepare_trial')!.execute({})
        await tools.find((x) => x.name === 'propose_candidate')!.execute({
          reason: '生成插件',
          hypothesis: { candidate: 0, examples: [1], cause: '缺规则', prediction: '返回 OK' },
          author: [{ name: 'demo-skill', description: 'Demo.', summary: 'Demo', body: '# Demo\nReturn OK.' }],
        })
        await tools.find((x) => x.name === 'finish')!.execute({ candidate: 1, reason: '完成' })
      },
      acceptanceSession: async () => {
        deliveryReviews++
      },
      grade: async (input) => realGrade(input),
      answer: async ({ skills }) => ({
        output: skills?.length ? 'OK' : 'NO',
        durationMs: 2,
        skillRead: Boolean(skills?.length),
      }),
    }),
  )

  const scoring = {
    criteria: [{ id: 'c1', kind: 'text' as const, requirement: '输出 OK', expected: 'OK' }],
  }
  // Same input in trial and validation (validationPurpose='user_only', groupId='validation-cases') MUST succeed!
  const firstPost = await stack.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '处理工单',
      goalAllowOutboundSearch: true,
      materialGroups: [{ id: 'development-inputs', purpose: 'development', allowOutboundSearch: true }],
      policy: 'independent', // policy='independent' WITHOUT deliveryReview=true must NOT run acceptanceSession!
      trial: '相同输入 001',
      expected: 'OK',
      exact: true,
      validation: { prompt: '相同输入 001', scoring },
      additionalValidations: [{ prompt: '未分享私检 002', expected: 'OK', exact: true }],
      validationPurpose: 'user_only',
    },
  })
  assert.equal(firstPost.statusCode, 202, firstPost.body)
  const firstId = firstPost.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(stack.records.get(firstId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const firstDone = stack.records.get(firstId)!
  assert.equal(firstDone.stage, 'ready', firstDone.error)
  assert.equal(deliveryReviews, 0, 'policy=independent without deliveryReview=true must not start acceptanceSession')
  // Unshared user_only group must NOT restrict development outbound search or distribution
  assert.equal(hasRestrictedSessionMaterial(firstDone), false)
  assert.equal(canSelfDownload(firstDone, stack.records).allowed, true)

  // Share ONLY case #1 (with scoring) to development
  const uvList = (await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${firstId}/user-verification` })).json()
  assert.equal(uvList.cases.length, 2)
  const shareRes = await stack.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${firstId}/controls`,
    payload: { action: 'share_user_cases', caseIds: [uvList.cases[0].id], includeResult: true, note: '仅分享首条' },
  })
  assert.equal(shareRes.statusCode, 200, shareRes.body)
  const sharedRun = stack.records.get(firstId)!
  // Post-packaging share_user_cases feeds subsequent runs WITHOUT retroactively
  // blocking re-download of the already-packaged original ZIP!
  assert.equal(sharedRun.sharedUserMaterials?.[0]?.sharedAfterPackaging, true)
  assert.equal(canSelfDownload(sharedRun, stack.records).allowed, true)
  // publicReviewData includes scoring on sharedUserMaterials (post-packaging share stays out of firstDone's developmentCases)
  const reviewData = JSON.parse(publicReviewData(sharedRun, 1, undefined, [], undefined, 'k', stack.records))
  assert.ok(reviewData.sharedUserMaterials?.some((m: { scoring?: unknown }) => Boolean(m.scoring)))

  // Continuation receives the shared case (with scoring) in author context, NEVER the unshared case #2
  seenContexts.length = 0
  const contPost = await stack.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId: firstId,
      goal: '处理工单（续作）',
      policy: 'specified',
      trial: '新试用 003',
      expected: 'OK',
      exact: true,
    },
  })
  assert.equal(contPost.statusCode, 202, contPost.body)
  const contId = contPost.json().id as string
  while (!['ready', 'unchanged', 'failed', 'paused'].includes(stack.records.get(contId)?.stage ?? '')) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const contDone = stack.records.get(contId)!
  const contReviewData = JSON.parse(publicReviewData(contDone, 1, undefined, [], undefined, 'k', stack.records))
  assert.ok(contReviewData.developmentMaterials?.some((m: { scoring?: unknown }) => Boolean(m.scoring)))
  assert.ok(contReviewData.sharedUserMaterials?.some((m: { scoring?: unknown }) => Boolean(m.scoring)))
  // On the continuation that actually developed with the shared user_only material,
  // outbound search & bundle distribution remain restricted (never silently widened).
  assert.equal(hasRestrictedSessionMaterial(contDone, stack.records), true)
  assert.equal(canSelfDownload(contDone, stack.records).allowed, false)
  // Author context on continuation saw the shared case (with scoring), NEVER the unshared case #2
  assert.ok(
    seenContexts.some((ctx) => JSON.stringify(ctx.developmentMaterials ?? []).includes('相同输入 001') &&
      JSON.stringify(ctx.developmentMaterials ?? []).includes('输出 OK')),
    'Continuation author context must include shared user case and its scoring',
  )
  assert.equal(seenContexts.some((ctx) => JSON.stringify(ctx).includes('未分享私检 002')), false)
  // Continuation inherits conservative distribution block from shared user_only case
  assert.equal(hasRestrictedSessionMaterial(contDone), true)
  assert.equal(canSelfDownload(contDone, stack.records).allowed, false)
})

test('concurrent scoped regrades, live upstream lineage revocation without over-blocking, strict default baseline, and paginated shared original readback', nativeFixture('codex'), async (t) => {
  const { launchGovernanceBlocked } = await import('../src/delivery-launch.ts')
  const { compactSharedMaterials, readSharedOriginal, sharedMaterialTool } = await import('../src/public-evidence.ts')
  const { publicEvidenceTool } = await import('../src/cooperation-review.ts')
  const { acceptanceResources } = await import('../src/acceptance-resources.ts')
  const { workspace } = await import('../src/acceptance-evidence.ts')

  const longPrefix = 'HEAD-DATA-'.repeat(2900)
  const longTail = 'TAIL-MARKER-998877-END'
  const longOutput = longPrefix + longTail
  const manyArtifacts: Record<string, string> = {}
  for (let i = 1; i <= 15; i++) {
    manyArtifacts[`reports/item-${i}.txt`] = `ARTIFACT-CONTENT-${i}-` + 'x'.repeat(2500) + `-END-${i}`
  }

  let gradeDelayMs = 0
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
      answer: async ({ prompt, skills }) => {
        if (prompt.includes('LONG-UV-CASE')) {
          return { output: longOutput, artifacts: manyArtifacts, durationMs: 2, skillRead: Boolean(skills?.length) }
        }
        if (prompt.includes('UNSHARED-UV-CASE')) {
          return { output: 'UNSHARED-PRIVATE-SECRET-XYZ', durationMs: 2, skillRead: Boolean(skills?.length) }
        }
        return { output: skills?.length ? 'OK' : 'OLD', durationMs: 2, skillRead: Boolean(skills?.length) }
      },
      grade: async ({ outputs, check }) => {
        if (gradeDelayMs > 0) await new Promise((r) => setTimeout(r, gradeDelayMs))
        const target = check.expected || 'OK'
        return outputs.map((o) => ({
          status: o.includes(target) ? ('pass' as const) : ('fail' as const),
          reason: 'graded:' + target.slice(0, 40),
        }))
      },
      session: async (session) => {
        const propose = session.tools.find((tool) => tool.name === 'propose_candidate')!
        const prep = session.tools.find((tool) => tool.name === 'prepare_trial')!
        const check = session.tools.find((tool) => tool.name === 'check_candidate')!
        const fin = session.tools.find((tool) => tool.name === 'finish')!
        const ctx = session.context as Record<string, unknown>
        const goal = String(ctx.goal ?? '')
        const skillName = goal.includes('独立全新') ? 'independent-skill' : 'lineage-skill'
        await prep.execute({})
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

  // --- 1. Build Run A with 2 dev cases + 2 isolated user_only groups (one unshared, one to share) ---
  const resA = await stack.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: '血缘与共享原件集成验证',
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
        {
          id: 'uv-unshared',
          label: '始终未分享私检',
          purpose: 'user_only',
          mandatory: false,
          cases: [{ prompt: 'UNSHARED-UV-CASE', expected: 'UNSHARED-PRIVATE-SECRET-XYZ', exact: true }],
        },
        {
          id: 'uv-shareable',
          label: '长答卷私检',
          purpose: 'user_only',
          mandatory: true,
          cases: [
            { prompt: 'LONG-UV-CASE', expected: longOutput, exact: true },
            { prompt: 'UNSHARED-UV-CASE-2', expected: 'OK', exact: true },
          ],
        },
      ],
    },
  })
  assert.equal(resA.statusCode, 202, resA.body)
  const runA = await waitTerminal(resA.json().id)
  assert.equal(runA.stage, 'ready', runA.error)
  assert.equal((await stack.app.inject({ method: 'POST', url: `/api/customization/runs/${runA.id}/activate`, payload: { expectedSelection: null } })).statusCode, 200)

  // --- 2. Concurrent & sequential /regrade-scoped + /regrade on Run A ---
  const plan1: ScoringPlan = { criteria: [{ id: 'c1', kind: 'model', requirement: 'r1', expected: 'OK' }] }
  const plan2: ScoringPlan = { criteria: [{ id: 'c2', kind: 'model', requirement: 'r2', expected: 'OK' }] }
  const plan3: ScoringPlan = { criteria: [{ id: 'c3', kind: 'model', requirement: 'r3', expected: 'OK' }] }
  const plan4: ScoringPlan = { criteria: [{ id: 'c4', kind: 'model', requirement: 'r4', expected: 'OK' }] }

  // Manual regrade receipt BEFORE scoped regrade
  const manualRes = await stack.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runA.id}/regrade`,
    payload: { comparison: 1, reason: '手工独立复评记录', scoring: plan1 },
  })
  assert.equal(manualRes.statusCode, 200, manualRes.body)

  // Overlapping concurrent /regrade-scoped on the SAME comparison #1: one 200, one 409 (no silent clobber!)
  gradeDelayMs = 80
  const [same1, same2] = await Promise.all([
    stack.app.inject({
      method: 'POST',
      url: `/api/customization/runs/${runA.id}/regrade-scoped`,
      payload: { comparisons: [1], reason: '并发更正A', scoring: plan2 },
    }),
    stack.app.inject({
      method: 'POST',
      url: `/api/customization/runs/${runA.id}/regrade-scoped`,
      payload: { comparisons: [1], reason: '并发更正B', scoring: plan3 },
    }),
  ])
  assert.deepEqual([same1.statusCode, same2.statusCode].sort((a, b) => a - b), [200, 409])

  // Sequential second correction on comparison #1 preserves original + correction 1 + correction 2 + manual receipt
  gradeDelayMs = 0
  const winnerReason = same1.statusCode === 200 ? '并发更正A' : '并发更正B'
  const seqPlan = same1.statusCode === 200 ? plan3 : plan2
  const seq2 = await stack.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runA.id}/regrade-scoped`,
    payload: { comparisons: [1], reason: '二次顺序更正', scoring: seqPlan },
  })
  assert.equal(seq2.statusCode, 200, seq2.body)
  const afterSeq = stack.records.get(runA.id)!
  assert.equal(afterSeq.comparisons![0]!.revisions?.length, 2)
  assert.equal(afterSeq.comparisons![0]!.revisions![0]!.reason, winnerReason)
  assert.equal(afterSeq.comparisons![0]!.revisions![1]!.reason, '二次顺序更正')
  assert.ok(afterSeq.comparisons![0]!.revisions![0]!.candidate, 'original judgment preserved')
  assert.equal(stack.records.manualRegrades(afterSeq).length, 1, 'manual regrade survives scoped regrade on same sealed answers')

  // Disjoint concurrent /regrade-scoped on [1] and [2]: BOTH succeed and preserve both corrections & chained opinions
  gradeDelayMs = 60
  const [disjoint1, disjoint2] = await Promise.all([
    stack.app.inject({
      method: 'POST',
      url: `/api/customization/runs/${runA.id}/regrade-scoped`,
      payload: { comparisons: [1], reason: '互斥更正-题1', scoring: plan4 },
    }),
    stack.app.inject({
      method: 'POST',
      url: `/api/customization/runs/${runA.id}/regrade-scoped`,
      payload: { comparisons: [2], reason: '互斥更正-题2', scoring: plan2 },
    }),
  ])
  gradeDelayMs = 0
  assert.equal(disjoint1.statusCode, 200, disjoint1.body)
  assert.equal(disjoint2.statusCode, 200, disjoint2.body)
  const afterDisjoint = stack.records.get(runA.id)!
  assert.equal(afterDisjoint.comparisons![0]!.revisions?.at(-1)?.reason, '互斥更正-题1')
  assert.equal(afterDisjoint.comparisons![1]!.revisions?.at(-1)?.reason, '互斥更正-题2')
  assert.ok((afterDisjoint.opinionRevisions?.length ?? 0) >= 4)

  // --- 3. Strict unavailable default baseline (no silent fallback to bare!) ---
  // Incompatible installed harness version ('test-2.0' vs selected Run A 'test-1.0') with omitted baselineId MUST return 409!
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

  // --- 4. Prepare Run B (reuseSkill from A while A is authorized) & independent Run C (bare baseline, fresh skill) ---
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

  // --- 5. Unshared user_only revocation must NOT over-block Run A, Run B (reuseSkill), or Run C ---
  const revokeUnshared = await stack.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runA.id}/controls`,
    payload: { action: 'revoke_material', groupId: 'uv-unshared', reason: '撤回未分享私检' },
  })
  assert.equal(revokeUnshared.statusCode, 200, revokeUnshared.body)
  assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${runA.id}/download` })).statusCode, 200)
  assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${runB.id}/download` })).statusCode, 200)
  assert.equal(launchGovernanceBlocked(stack.records.get(runB.id)!, stack.records), false)

  // --- 6. Paginated shared original readback (long 30KB answer tail + 15 artifacts + unshared isolation) ---
  const shareRes = await stack.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runA.id}/controls`,
    payload: { action: 'share_user_cases', caseIds: ['uv-shareable#1'], includeResult: true, note: '只分享首条长答卷' },
  })
  assert.equal(shareRes.statusCode, 200, shareRes.body)
  const runAShared = stack.records.get(runA.id)!
  const shareId = runAShared.sharedUserMaterials![0]!.id

  // Prompt summary stays compact (no 30KB dump or raw 15 artifacts)
  const compact = compactSharedMaterials(runAShared, stack.records)
  assert.equal(compact.length, 1)
  assert.ok(!JSON.stringify(compact).includes(longTail), 'compact summary must not stuff 30KB tail into prompt')
  assert.ok(!JSON.stringify(compact).includes('UNSHARED-PRIVATE-SECRET-XYZ'))
  const compactResult = compact[0]!.sharedResult as Record<string, unknown>
  assert.equal(compactResult.answerOutputTruncated, true)
  assert.equal(compactResult.answerOutputLength, longOutput.length)
  assert.equal((compactResult.artifactInventory as unknown[]).length, 15)

  // HTTP paginated readback retrieves exact tail, artifact #15, verdict & provenance
  const tailHttp = await stack.app.inject({
    method: 'GET',
    url: `/api/customization/runs/${runA.id}/shared-materials/${shareId}?part=output&offset=${longOutput.length - 100}&length=500`,
  })
  assert.equal(tailHttp.statusCode, 200, tailHttp.body)
  assert.ok(tailHttp.json().text.includes(longTail))
  assert.equal(tailHttp.json().total, longOutput.length)
  assert.equal(tailHttp.json().next, null)
  assert.equal(tailHttp.json().provenance.sourceRunId, runA.id)
  assert.equal(tailHttp.json().provenance.caseId, 'uv-shareable#1')

  const artHttp = await stack.app.inject({
    method: 'GET',
    url: `/api/customization/runs/${runA.id}/shared-materials/${shareId}?part=artifact&path=${encodeURIComponent('reports/item-15.txt')}&offset=2000&length=2000`,
  })
  assert.equal(artHttp.statusCode, 200, artHttp.body)
  assert.ok(artHttp.json().text.includes('-END-15'))

  // Main agent tool, peer/publicEvidenceTool, and delivery acceptanceResources tool all read tail & reject unshared
  const mainTool = sharedMaterialTool({ run: runAShared, records: stack.records }, multiVerRt.planner.apiKey)
  const mainTail = await mainTool.execute({ shareId, part: 'output', offset: longOutput.length - 80, length: 500 }) as Record<string, unknown>
  assert.ok(String(mainTail.text).includes(longTail))
  const unsharedAttempt = await mainTool.execute({ shareId: 'uv-unshared#1', part: 'output' }) as Record<string, unknown>
  assert.ok(unsharedAttempt.error)
  assert.ok(!JSON.stringify(unsharedAttempt).includes('UNSHARED-PRIVATE-SECRET-XYZ'))

  const pubTool = publicEvidenceTool({ run: runAShared, records: stack.records, log: () => {} }, multiVerRt.planner.apiKey)
  const pubArt = await pubTool.execute({ shareId, part: 'artifact', path: 'reports/item-15.txt', offset: 2000, length: 2000 }) as Record<string, unknown>
  assert.ok(String(pubArt.text).includes('-END-15'))

  const space = workspace(runAShared)
  const accRes = acceptanceResources({
    run: runAShared,
    space,
    records: stack.records,
    request: { model: multiVerRt.planner, signal: t.signal },
    log: () => {},
  })
  t.after(() => accRes.close())
  const accSharedTool = accRes.tools.find((tool) => tool.name === 'read_shared_material')!
  assert.ok(accSharedTool, 'delivery acceptance resources must mount read_shared_material')
  const accVerdict = await accSharedTool.execute({ shareId, part: 'verdict' }) as Record<string, unknown>
  assert.equal(accVerdict.status, 'pass')
  assert.equal((accVerdict.provenance as Record<string, unknown>).caseId, 'uv-shareable#1')

  // Continuation Run D inherits shared case & can paginate to tail from Run A's original store
  const resD = await stack.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      parentId: runA.id,
      baselineId: null,
      goal: '继承共享原件续作',
      policy: 'specified',
      trial: 'cont-shared-1',
      expected: 'OK',
      exact: true,
    },
  })
  assert.equal(resD.statusCode, 202, resD.body)
  const runD = await waitTerminal(resD.json().id)
  const tailD = await stack.app.inject({
    method: 'GET',
    url: `/api/customization/runs/${runD.id}/shared-materials/${shareId}?part=output&offset=${longOutput.length - 60}&length=200`,
  })
  assert.equal(tailD.statusCode, 200, tailD.body)
  assert.ok(tailD.json().text.includes(longTail))
  // An inherited copy is not a fresh grant when the source cannot be read.
  const unavailable = { get: (id: string) => id === runA.id ? undefined : stack.records.get(id) }
  assert.deepEqual(compactSharedMaterials(runD, unavailable), [])
  const exportCheck = canSelfDownload(runD, unavailable)
  assert.ok(!exportCheck.allowed && exportCheck.reason.includes(runA.id))

  // --- 7. Revoking shared source group on Run A immediately blocks readback on BOTH Run A and Run D ---
  const revokeShared = await stack.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runA.id}/controls`,
    payload: { action: 'revoke_material', groupId: 'uv-shareable', reason: '撤回已分享私检来源' },
  })
  assert.equal(revokeShared.statusCode, 200, revokeShared.body)
  assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${runA.id}/shared-materials/${shareId}?part=summary` })).statusCode, 409)
  assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${runD.id}/shared-materials/${shareId}?part=output` })).statusCode, 409)
  assert.equal(readSharedOriginal(stack.records.get(runD.id)!, stack.records, { shareId, part: 'output' }).ok, false)

  // --- 8. Direct development revocation on Run A immediately stops Run A (download, reuse, default baseline)
  //        without recursively banning unrelated/completed downstream bundles! ---
  const revokeDev = await stack.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runA.id}/controls`,
    payload: { action: 'revoke_material', groupId: 'dev-extra', reason: '撤回上游研发来源' },
  })
  assert.equal(revokeDev.statusCode, 200, revokeDev.body)
  assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${runA.id}/download` })).statusCode, 409)
  assert.equal(launchGovernanceBlocked(stack.records.get(runA.id)!, stack.records), true)
  // Further reuse directly from revoked Run A is blocked
  assert.equal(
    (await stack.app.inject({
      method: 'POST',
      url: '/api/customization/runs',
      payload: { parentId: runA.id, reuseSkill: true, goal: runA.goal, policy: 'specified', trial: 'reuse-2', expected: 'OK', exact: true },
    })).statusCode,
    409,
  )
  // Already-built Run B and library draft do NOT inherit recursive ancestor bans from Run A
  assert.equal((await stack.app.inject({ method: 'GET', url: `/api/customization/runs/${runB.id}/download` })).statusCode, 200)
  assert.equal(launchGovernanceBlocked(stack.records.get(runB.id)!, stack.records), false)
  assert.equal(
    (await stack.app.inject({
      method: 'POST',
      url: `/api/customization/library/${encodeURIComponent(draftKey)}/publish?projectId=${runA.id}`,
      payload: { reviewed: true },
    })).statusCode,
    200,
  )
  // Unavailable default baseline (selected Run A is now revoked/blocked) MUST reject omitted baselineId with 409 (NOT silently fall back to bare!)
  const silentBareBlocked = await stack.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: { parentId: runC.id, goal: '默认对照已不可用的续作', policy: 'specified', trial: 'no-silent-bare', expected: 'OK', exact: true },
  })
  assert.equal(silentBareBlocked.statusCode, 409, silentBareBlocked.body)
  assert.match(silentBareBlocked.json().message, /裸底座|baselineId/)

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
    (await stack.app.inject({ method: 'POST', url: `/api/customization/runs/${runC.id}/activate`, payload: { expectedSelection: runA.id } })).statusCode,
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
            await call('prepare_trial', {})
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
          const prep = await call('prepare_trial', {})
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
            allowOutboundSearch,
            allowDistribution,
            cases: [{ prompt: 'special-probe-case', expected: 'SPEC-SECRET-99', exact: true }],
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
        materialGroups: [{ id: 'development-inputs', purpose: 'development', allowOutboundSearch: true }],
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
      assert.ok(childActors.includes('special-probe-case'))
      const regRow = runB.comparisons?.find((c) => c.check.prompt === 'special-probe-case')
      assert.equal(regRow?.sourceRunId, parentId)
      assert.equal(regRow?.materialGroupId, 'domain-extra')
      // Post-hoc revocation of parent's 'domain-extra' immediately revokes that comparison's source & regrade
      // without recursively poisoning unrelated runs.
      const postRev = await stack.app.inject({
        method: 'POST',
        url: `/api/customization/runs/${parentId}/controls`,
        payload: { action: 'revoke_material', groupId: 'domain-extra', reason: '事后撤回' },
      })
      assert.equal(postRev.statusCode, 200, postRev.body)
      const latestB = stack.records.get(runB.id)!
      assert.equal(resolveComparisonSource(latestB, regRow!, stack.records).usable, false)
      assert.equal(canRegradeComparison(latestB, [regRow!], stack.records).allowed, false)
      assert.equal(canDeliverRun(stack.records.get(parentId)!, stack.records).allowed, false)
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
                label: '附加研发样例',
                purpose: 'development',
                allowOutboundSearch: false,
                allowDistribution: false,
                cases: [{ prompt: 'special-probe-case', expected: 'SPEC-SECRET-99', exact: true }],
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

test('resolving one comparison leaves unrelated regrade suspensions in effect', async (t) => {
  const dir2 = tempDir(t, 'hg-regrade-scope-')
  let failCase1 = true
  const stack2 = openStack(
    t,
    dir2,
    makeRuntime(),
    makeEngines({
      grade: async ({ check, outputs }) =>
        outputs.map((output) => {
          if (failCase1 && check.prompt === 'case-one-alpha') {
            throw new Error('fixture unavailable')
          }
          return { status: output === 'PASS' ? 'pass' : 'fail', reason: `checked:${output}` }
        }),
      actors: {
        codex: {
          verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
          async answer() {
            return { output: 'PASS', skillRead: null }
          },
        },
      },
      session: async (session) => {
        const call = async (name: string, args: Record<string, unknown> = {}) =>
          (await session.tools.find((tool) => tool.name === name)!.execute(args)) as Record<string, unknown>
        await call('prepare_trial', {})
        await call('finish', { candidate: 0, reason: 'Baseline observations complete' })
      },
    }),
  )
  failCase1 = false
  const created = await stack2.app.inject({
    method: 'POST',
    url: '/api/customization/runs',
    payload: {
      goal: 'Two independent cases',
      policy: 'specified',
      trial: 'case-one-alpha',
      expected: 'PASS',
      materialGroups: [
        {
          id: 'second-group',
          label: '第二组独立用例',
          purpose: 'development',
          allowOutboundSearch: true,
          allowDistribution: true,
          cases: [{ prompt: 'case-two-beta', expected: 'PASS' }],
        },
      ],
    },
  })
  assert.equal(created.statusCode, 202, created.body)
  const runId = created.json().id as string
  let finished: Run | undefined
  for (let i = 0; i < 160; i++) {
    const cur = stack2.records.get(runId)
    if (cur && (cur.stage === 'ready' || cur.stage === 'unchanged' || cur.stage === 'failed')) {
      finished = cur
      break
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(finished?.stage, 'unchanged', finished?.error)
  assert.equal(finished?.comparisons?.length, 2)

  const modelScoring: ScoringPlan = {
    criteria: [{ id: 'm1', kind: 'model', requirement: '核对 PASS 输出', expected: 'PASS' }],
  }
  // Regrade comparison #1 fails -> suspends #1
  failCase1 = true
  const fail1 = await stack2.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runId}/regrade-scoped`,
    payload: { comparisons: [1], reason: '更正案例 #1', scoring: modelScoring },
  })
  assert.equal(fail1.statusCode, 200, fail1.body)
  assert.equal(fail1.json().complete, false)
  const viewAfterFail1 = (await stack2.app.inject({ method: 'GET', url: `/api/customization/runs/${runId}` })).json()
  assert.deepEqual(viewAfterFail1.regradeSuspension?.affectedComparisons, [1])
  assert.ok(viewAfterFail1.limitations.some((l: string) => l.includes('案例 #1 重判失败')))

  // Regrade unrelated comparison #2 succeeds -> #2 gets manualRegrades, #1's suspension & pending view notice MUST STAY!
  const ok2 = await stack2.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runId}/regrade-scoped`,
    payload: { comparisons: [2], reason: '更正案例 #2', scoring: modelScoring },
  })
  assert.equal(ok2.statusCode, 200, ok2.body)
  assert.equal(ok2.json().complete, true)
  const viewAfterOk2 = (await stack2.app.inject({ method: 'GET', url: `/api/customization/runs/${runId}` })).json()
  assert.deepEqual(viewAfterOk2.regradeSuspension?.affectedComparisons, [1], '#1 suspension must survive unrelated #2 regrade')
  assert.ok(viewAfterOk2.limitations.some((l: string) => l.includes('案例 #1 重判失败')))
  assert.equal(stack2.records.get(runId)?.comparisons?.[0].revisions?.length ?? 0, 0)
  assert.equal(stack2.records.get(runId)?.comparisons?.[1].revisions?.length, 1)

  // Now resolve comparison #1 -> suspension clears completely, both #1 and #2 keep their revisions!
  failCase1 = false
  const ok1 = await stack2.app.inject({
    method: 'POST',
    url: `/api/customization/runs/${runId}/regrade-scoped`,
    payload: { comparisons: [1], reason: '补齐案例 #1 重判', scoring: modelScoring },
  })
  assert.equal(ok1.statusCode, 200, ok1.body)
  assert.equal(ok1.json().complete, true)
  const viewAfterOk1 = (await stack2.app.inject({ method: 'GET', url: `/api/customization/runs/${runId}` })).json()
  assert.equal(viewAfterOk1.regradeSuspension, undefined)
  assert.equal(viewAfterOk1.limitations.some((l: string) => l.includes('案例 #1 重判失败')), false)
  assert.equal(stack2.records.get(runId)?.comparisons?.[0].revisions?.length, 1)
  assert.equal(stack2.records.get(runId)?.comparisons?.[1].revisions?.length, 1)
})
