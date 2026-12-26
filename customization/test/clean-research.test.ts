import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { cleanResearchTool, runCleanOutboundResearch } from '../src/clean-research.ts'
import type { runSession } from '../src/planner.ts'
import { Records } from '../src/records.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { fixtureOrigin } from './discovery-fixture.ts'

function makeRun(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    projectId: id,
    title: '公开检索测试',
    goal: '改善 CSV 解析准确度',
    stage: 'designing',
    mode: 'offline',
    harness: 'codex',
    harnessVersion: 'fixture',
    planner: 'planner-model',
    actor: 'actor-model',
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    materialGroups: [
      {
        id: 'development-inputs',
        label: '研发材料',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: true,
        caseCount: 1,
      },
    ],
    ...overrides,
  }
}

function setupEnv(t: TestContext, extra: Record<string, string | undefined> = {}) {
  const prev = process.env
  process.env = {
    ...prev,
    HG_CUSTOMIZATION_RESEARCH: 'on',
    HG_CUSTOMIZATION_API_KEY: 'fixture-planner-key',
    HG_CUSTOMIZATION_BASE_URL: 'https://api.openai.com/v1',
    HG_CUSTOMIZATION_MODEL: 'gpt-5.4',
    HG_CUSTOMIZATION_PI_WIRE_API: 'openai-responses',
    ...extra,
  }
  const records = new Records(':memory:')
  t.after(() => {
    records.close()
    process.env = prev
  })
  return { records }
}

const model = {
  model: 'gpt-5.4',
  baseUrl: 'http://127.0.0.1:18080/v1',
  apiKey: 'fixture-planner-key',
  wireApi: 'openai-responses' as const,
}

test('clean research forwards only allowOutboundSearch messages and re-checks them mid-session', async (t) => {
  const { records } = setupEnv(t)
  const run = makeRun('clean-msg-run', {
    goalAllowOutboundSearch: false,
    conversation: {
      revision: 1,
      messages: [
        {
          id: 'msg-private',
          runId: 'clean-msg-run',
          text: 'INTERNAL-ONLY-CLUE-DO-NOT-SEND',
          createdAt: 1,
          sequence: 1,
          state: 'read',
        },
        {
          id: 'msg-public',
          runId: 'clean-msg-run',
          text: '公开线索：RFC 4180 CSV escaping',
          createdAt: 2,
          sequence: 2,
          allowOutboundSearch: true,
          state: 'read',
        },
        {
          id: 'msg-after-cutoff',
          runId: 'clean-msg-run',
          text: 'AFTER-CUTOFF-SHOULD-NOT-SEND',
          createdAt: 3,
          sequence: 3,
          allowOutboundSearch: true,
          afterClosingCutoff: true,
          state: 'received',
        },
      ],
    },
  })
  records.put(run)

  let seenContext: unknown
  const fakeSession: typeof runSession = async (input) => {
    seenContext = input.context
    input.beforeSend?.()
    // Revoke outbound authorization on msg-public mid-session
    records.mutateRun(run.id, (latest) => {
      latest.conversation!.messages[1].allowOutboundSearch = false
      return { result: undefined }
    })
    assert.throws(() => input.beforeSend?.(), /线索|授权/)
    const finish = input.tools.find((tool) => tool.name === 'finish_public_research')!
    await finish.execute({ summary: 'done' })
  }

  const res = await runCleanOutboundResearch({
    run,
    records,
    signal: t.signal,
    request: { model, signal: t.signal },
    session: fakeSession,
    log() {},
  })
  assert.equal(res.ok, false)
  assert.equal(res.blocked, true)
  const serialized = JSON.stringify(seenContext)
  assert.match(serialized, /RFC 4180 CSV escaping/)
  assert.doesNotMatch(serialized, /INTERNAL-ONLY-CLUE-DO-NOT-SEND|AFTER-CUTOFF-SHOULD-NOT-SEND/)
})

test('clean research honors live hostedSearch policy when provider is native and blocks mid-session disablement', async (t) => {
  const { records } = setupEnv(t, { HG_CUSTOMIZATION_SEARCH_PROVIDER: 'native' })
  const run = makeRun('clean-hosted-run', { goalAllowOutboundSearch: true })
  records.put(run)

  let observedHosted: boolean | undefined
  const fakeSession: typeof runSession = async (input) => {
    observedHosted = input.hostedSearch
    input.beforeSend?.()
    // Disable hostedSearch mid-session via service control
    records.saveServiceOutboundPolicy({ hostedSearch: false })
    assert.throws(() => input.beforeSend?.(), /托管搜索/)
    const finish = input.tools.find((tool) => tool.name === 'finish_public_research')!
    await finish.execute({ summary: 'finished' })
  }
  const res = await runCleanOutboundResearch({
    run,
    records,
    signal: t.signal,
    request: { model, signal: t.signal },
    session: fakeSession,
    log() {},
  })
  assert.equal(observedHosted, true)
  assert.equal(res.ok, false)
  assert.equal(res.blocked, true)

  // With non-native provider, hostedSearch is false even if policy allows it
  records.saveServiceOutboundPolicy({ hostedSearch: true })
  process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = 'disabled'
  let observedNonNative: boolean | undefined
  const okRes = await runCleanOutboundResearch({
    run,
    records,
    signal: t.signal,
    request: { model, signal: t.signal },
    session: async (input) => {
      observedNonNative = input.hostedSearch
      const finish = input.tools.find((tool) => tool.name === 'finish_public_research')!
      await finish.execute({ summary: 'ok' })
    },
    log() {},
  })
  assert.equal(observedNonNative, false)
  assert.equal(okRes.ok, true)
})

test('snapshot-archived runs are permanently excluded from clean research', async (t) => {
  const { records } = setupEnv(t)
  const archived = makeRun('archived-run', {
    goalAllowOutboundSearch: true,
    restoreContinuity: {
      mode: 'snapshot',
      backupId: 'b1',
      backupCreatedAt: 1,
      restoredAt: 2,
      archived: true,
      unverifiedIndependence: true,
    },
  })
  records.put(archived)

  assert.equal(
    cleanResearchTool({
      run: archived,
      records,
      signal: t.signal,
      request: { model, signal: t.signal },
      session: async () => assert.fail('session must not run'),
      log() {},
    }),
    undefined,
  )

  const result = await runCleanOutboundResearch({
    run: archived,
    records,
    signal: t.signal,
    request: { model, signal: t.signal },
    session: async () => assert.fail('session must not run'),
    log() {},
  })
  assert.equal(result.ok, false)
  assert.equal(result.blocked, true)
  assert.match(result.reason, /历史快照归档/)
})

test('cleanResearchTool supports dynamic mid-run outbound clues and persists discoveries safely', async (t) => {
  const { records } = setupEnv(t)
  // Starts restricted with NO outbound-authorized clues yet
  const run = makeRun('dynamic-clues-run', { goalAllowOutboundSearch: false })
  records.put(run)
  const remote = fixtureOrigin()
  const catalog = new RunCatalog([], run.id, 'codex')

  const tool = cleanResearchTool({
    run,
    records,
    catalog,
    signal: t.signal,
    request: { model, signal: t.signal },
    transport: () => remote.io,
    session: async (input) => {
      const search = input.tools.find((x) => x.name === 'search_plugins')!
      const inspect = input.tools.find((x) => x.name === 'inspect_plugin')!
      const imp = input.tools.find((x) => x.name === 'import_plugin')!
      const fin = input.tools.find((x) => x.name === 'finish_public_research')!
      const s = (await search.execute({
        query: 'https://github.com/team/rules/tree/main/skills/sample-table',
      })) as { candidates: { id: string }[] }
      const v = (await inspect.execute({ id: s.candidates[0].id })) as { inspectionId: string }
      await imp.execute({ inspectionId: v.inspectionId })
      await fin.execute({ summary: 'imported plugin from follow-up clue' })
    },
    log() {},
  })
  assert.ok(tool, 'restricted session should register run_public_research even before clues arrive')

  // Before any outbound clue arrives, executing returns blocked
  const beforeClue = (await tool.execute({})) as { ok: boolean; blocked: boolean }
  assert.equal(beforeClue.ok, false)
  assert.equal(beforeClue.blocked, true)

  // Mid-run: user sends an explicitly outbound-authorized follow-up message
  records.mutateRun(run.id, (latest) => {
    latest.conversation = {
      revision: 1,
      messages: [
        {
          id: 'msg-clue-1',
          runId: run.id,
          text: '请去搜索 sample-table 插件',
          createdAt: Date.now(),
          sequence: 1,
          allowOutboundSearch: true,
          state: 'read',
        },
      ],
    }
    return { result: undefined }
  })

  // Same registered tool now succeeds without restarting the session and persists discovery
  const afterClue = (await tool.execute({})) as {
    ok: boolean
    importedPlugins: { catalogId: string }[]
  }
  assert.equal(afterClue.ok, true)
  assert.equal(afterClue.importedPlugins.length, 1)
  const persisted = records.get(run.id)!
  assert.equal(persisted.discoveries?.length, 1)
  assert.equal(persisted.discoveries![0].catalogId, afterClue.importedPlugins[0].catalogId)

  // Non-throwing when run is not yet saved in records
  const transient = makeRun('unsaved-run', { goalAllowOutboundSearch: true })
  const transientRes = await runCleanOutboundResearch({
    run: transient,
    records,
    signal: t.signal,
    request: { model, signal: t.signal },
    session: async (input) => {
      const fin = input.tools.find((x) => x.name === 'finish_public_research')!
      await fin.execute({ summary: 'transient ok' })
    },
    log() {},
  })
  assert.equal(transientRes.ok, true)
})
