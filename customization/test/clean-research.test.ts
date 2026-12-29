import { memoryTool } from '../src/project-memory.ts'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { EventEmitter } from 'node:events'
import https, { type RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { researchReceipts } from '../src/research-receipts.ts'
import { researchReference } from '../src/research-review.ts'
import { researchSession } from '../src/research.ts'
import { checkSessionOutboundSearch } from '../src/controls.ts'
import { Workflow } from '../src/workflow.ts'
import { makeEngines, makeRuntime, tempDir } from './workflow-fixture.ts'
import type { Run } from '../contract.ts'
import { cleanResearchTool, runCleanOutboundResearch } from '../src/clean-research.ts'
import { type runSession, SessionSubmissionError } from '../src/planner.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { Records, StaleEpochError, terminal } from '../src/records.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { fixtureOrigin } from './discovery-fixture.ts'
import { outcome } from '../src/tool-operations.ts'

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
  remote.files.set('shared/rates.csv', 'month,rate\nJanuary,42\n')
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
      const imported = await imp.execute({ inspectionId: v.inspectionId }) as { components: { catalogId: string }[] }
      const reader = input.tools.find(x => x.name === 'read_plugin_source')!
      const path = 'shared/rates.csv'
      const original = await reader.execute({ catalogId: imported.components[0].catalogId, path }) as { text: string }
      assert.equal(original.text, remote.files.get(path))
      const denied = await reader.execute({ catalogId: 'another-session', path }) as { error: string }
      assert.match(denied.error, /当前会话/)
      await fin.execute({ summary: 'imported plugin from follow-up clue' })
    },
    log() {},
  })
  assert.ok(tool, 'restricted session should register run_public_research even before clues arrive')

  // Before any outbound clue arrives, executing returns blocked
  const beforeClue = (await tool.execute({})) as { ok: boolean; blocked: boolean }
  assert.equal(beforeClue.ok, false)
  assert.equal(beforeClue.blocked, true)
  assert.deepEqual(outcome(beforeClue)?.gap?.missing, ['permission'])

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

test('a delegated session rejected by Pi can be requested again without rerunning the same call', async t => {
  const { records } = setupEnv(t)
  const run = makeRun('correction', { goalAllowOutboundSearch: true })
  records.put(run)
  let attempts = 0
  const tool = cleanResearchTool({
    run, records, signal: t.signal, request: { model, signal: t.signal }, log() {},
    session: async input => {
      if (++attempts === 1) throw new SessionSubmissionError('repeated')
      await input.tools.find(t => t.name === input.finish)!.execute({ summary: 'completed' })
    },
  })!
  const session: SessionInput = {
    model, signal: t.signal, instructions: 'offline', context: {}, finish: 'finish', tools: [tool], isDone: () => false,
  }
  const call = async (id: string) => JSON.parse((await dispatchTool(session, { kind: 'tool', name: tool.name, args: {}, id })).output)
  const first = await call('first')
  assert.match(first.reason, /无效工具请求/)
  assert.deepEqual(await call('first'), first)
  assert.equal(attempts, 1)
  assert.equal((await call('next')).summary, 'completed')
  assert.equal(attempts, 2)
})

function serveText(t: TestContext, text: string) {
  t.mock.method(https, 'get', (_req: RequestOptions, receive: Function) => {
    queueMicrotask(() => receive(Object.assign(Readable.from([Buffer.from(text)]), {
      statusCode: 200, headers: { 'content-type': 'text/plain' },
    })))
    return new EventEmitter()
  })
}

test('each workflow checkpoint counts a delegated search once and preserves its original read ranges', async t => {
  const { records } = setupEnv(t, { HG_CUSTOMIZATION_DIR: tempDir(t) })
  records.saveDiscoverySettings({ enabled: ['skills-sh'], marketplaces: [] })
  const remote = fixtureOrigin()
  serveText(t, 'Alpha. Beta.')
  const flow = new Workflow(makeRuntime(), records, makeEngines({
    discoveryTransport: () => remote.io,
    session: async input => {
      const call = (name: string, args = {}) => input.tools.find(t => t.name === name)!.execute(args)
      if (input.finish === 'finish_public_research') {
        const query = { query: 'tables', providers: ['skills-sh'] }
        await call('search_plugins', query)
        await call('search_plugins', { ...query, offset: 1 })
        const { id } = await call('download_source', { url: 'https://docs.example.org/tables.txt', extract: false }) as { id: string }
        await call('read_source', { id, extract: true, find: 'Missing.' })
        await call('read_source', { id, length: 6 })
        await call('read_source', { id, offset: 7 })
        await call(input.finish, { summary: 'Read both entries.' })
      } else {
        const result = await call('run_public_research') as { ok: boolean; reason?: string }
        assert.ok(result.ok, result.reason)
        await call('finish', { candidate: 0, reason: 'No replacement needed.' })
      }
    },
  }))
  try {
    const start = flow.start({ goal: 'Look up tables', goalAllowOutboundSearch: true, research: 'selected', reference: 'Internal' })
    const snapshots: Run[] = []
    const done = await new Promise<Run>(resolve => {
      const off = records.watch(start.id, row => {
        snapshots.push(row)
        if (terminal(row.stage)) { off(); resolve(row) }
      })
    })
    assert.equal(done.stage, 'unchanged', done.error)
    assert.equal(remote.calls.filter(url => url.startsWith('https://skills.sh')).length, 1)
    const first = snapshots.findIndex(row => row.pluginSearches?.['skills-sh'])
    assert.ok(first >= 0)
    assert.ok(snapshots.some(row => row.sources?.[0]?.textSha256 && !row.sources[0].passages?.length))
    for (const row of snapshots.slice(first)) {
      assert.deepEqual(row.pluginSearches?.['skills-sh'], { searches: 1, withResults: 1, failures: 0 })
      for (const read of row.evidence?.filter(e => e.kind === 'passage') ?? []) {
        const reference = await researchReference(row, t.signal, false, [read.id], undefined, records)
        assert.ok(reference?.includes(read.excerpt))
      }
    }
    assert.deepEqual((await researchReceipts(done, t.signal)).map(r => r.tool), ['download_source', 'read_source', 'read_source'])
    const reader = makeRun('lookup', { projectId: done.projectId ?? done.id, materialGroups: done.materialGroups, reference: 'Internal' })
    const lookup = memoryTool(reader, records, t.signal)
    const query = { runId: done.id, evidenceId: done.evidence!.at(-1)!.id }
    const verified = await lookup.execute(query) as { checked?: { text: string } }
    assert.equal(verified.checked?.text, 'Beta.')
    flow.updateRunControls(done.id, { action: 'revoke_material', groupId: 'development-inputs' })
    assert.deepEqual(await lookup.execute(query), { records: [] })
  } finally {
    await flow.close()
  }
})

test('parallel delegated searches survive interruption once and a replaced worker cannot publish', async t => {
  const { records } = setupEnv(t)
  records.saveDiscoverySettings({ enabled: ['skills-sh'], marketplaces: [] })
  const run = makeRun('parallel', {
    goalAllowOutboundSearch: true, pluginSearches: { 'skills-sh': { searches: 2, withResults: 1, failures: 1 } },
  })
  records.put(run)
  const remote = fixtureOrigin()
  const abort = new AbortController()
  const search = (run: Run, signal: AbortSignal, session: typeof runSession) => runCleanOutboundResearch({
    run, records, catalog: new RunCatalog([], run.id, 'codex'), signal, request: { model, signal },
    transport: () => remote.io, session, log() {},
  })
  const cancelled = await search(run, abort.signal, async input => {
    const tool = input.tools.find(t => t.name === 'search_plugins')!
    await Promise.all(['tables', 'csv'].map(query => tool.execute({ query, providers: ['skills-sh'] })))
    abort.abort()
  })
  assert.equal(cancelled.ok, false)
  const resumed = records.get(run.id)!
  assert.deepEqual(resumed.pluginSearches?.['skills-sh'], { searches: 4, withResults: 3, failures: 1 })
  assert.deepEqual(run.pluginSearches, resumed.pluginSearches)
  await assert.rejects(search(resumed, t.signal, async input => {
    records.mutateRun(run.id, () => ({ result: undefined }), { bumpEpoch: true })
    await input.tools.find(t => t.name === 'search_plugins')!.execute({ query: 'tables', providers: ['skills-sh'] })
  }), StaleEpochError)
  assert.deepEqual(records.get(run.id)?.pluginSearches, run.pluginSearches)
})

test('a delegated failure retains verifiable additions and distinguishes an unfinished request from a settled session', async t => {
  const { records } = setupEnv(t, { HG_CUSTOMIZATION_DIR: tempDir(t) })
  const run = makeRun('partial', { goalAllowOutboundSearch: true })
  records.put(run)
  serveText(t, 'Bearer authentication.')
  for (const lost of [false, true]) {
    const result = await runCleanOutboundResearch({
      run, records, signal: t.signal, request: { model, signal: t.signal }, log() {},
      session: async input => {
        const call = (name: string, args: Record<string, unknown>) => input.tools.find(t => t.name === name)!.execute(args)
        await call('download_source', { url: 'https://docs.example.org/guide.txt' })
        await call('record_finding', { relation: 'gap', claim: 'More examples needed', rationale: 'Only the guide was checked' })
        if (lost) throw new Error('Authorization: Bearer synthetic-example')
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.addedSources?.length, 1)
    assert.equal(result.addedEvidenceCount, 1)
    assert.equal(result.addedFindingIds?.length, 1)
    assert.equal(result.addedFindingIds?.[0], records.get(run.id)?.findings?.at(-1)?.id)
    assert.match(result.reason, lost ? /疑似凭据/ : /未提交结论/)
    assert.doesNotMatch(JSON.stringify(result), /synthetic-example/)
    assert.equal(!!outcome(result)?.confirmed, !lost)
  }
})

test('a delegated reader can follow a submitted attachment without seeing other inputs or reference outputs', async t => {
  const { records } = setupEnv(t, { HG_CUSTOMIZATION_DIR: tempDir(t), HG_CUSTOMIZATION_SEARCH_PROVIDER: 'native' })
  const run = makeRun('clues', { goal: 'private material' })
  run.materialGroups!.push({
    ...run.materialGroups![0], id: 'public', allowOutboundSearch: false,
    searchInputs: ['link.txt', 'long.txt', 'blob.bin'].map(file => ({ field: 'input', caseId: 'doc', file })),
  })
  const url = 'https://documents.example.org/protocol.txt'
  const binary = Buffer.from([0, 255, 128, 65]).toString('base64')
  const longText = '\ufeff' + '🍊'.repeat(2500) + '\n'
  run.developmentCases = [
    { id: 'doc', groupId: 'public', case: {
      prompt: 'Check the attached protocol', fileTask: {
        inputs: { 'link.txt': url, 'blob.bin': binary, 'long.txt': longText }, encodings: { 'blob.bin': 'base64' },
        outputs: { 'hidden.txt': 'reference answer' },
      },
    } },
    { id: 'staff', groupId: 'development-inputs', case: {
      prompt: 'Internal sample', fileTask: { inputs: { 'link.txt': 'private attachment' }, outputs: {} },
    } },
  ]
  records.put(run)
  const text = 'Public header\nA factual paragraph.'
  const requested: string[] = []
  t.mock.method(https, 'get', (req: RequestOptions, receive: Function) => {
    requested.push(req.path!)
    queueMicrotask(() => receive(Object.assign(Readable.from([Buffer.from(text)]), {
      statusCode: 200, headers: { 'content-type': 'text/plain' },
    })))
    return new EventEmitter()
  })
  const result = await runCleanOutboundResearch({
    run, records, signal: t.signal, request: { model, signal: t.signal }, work: 'review', log() {},
    session: async input => {
      const call = async (name: string, args: object) =>
        await input.tools.find(tool => tool.name === name)!.execute({ ...args }) as Record<string, unknown>
      assert.doesNotMatch(JSON.stringify(input.context), /private|reference answer|hidden.txt|protocol.txt|Internal sample/)
      const { attachments } = (input.context as {
        authorizedForOutbound: { attachments: { id: string; name: string }[] }
      }).authorizedForOutbound
      assert.deepEqual(attachments.map(f => f.name).sort(), ['blob.bin', 'link.txt', 'long.txt'])
      const { id } = attachments.find(f => f.name === 'link.txt')!
      const blob = attachments.find(f => f.name === 'blob.bin')!
      const long = attachments.find(f => f.name === 'long.txt')!
      const meta = await call('read_search_attachment', { id: blob.id })
      assert.equal(meta.binary, true)
      assert.ok(!JSON.stringify([meta, input.context]).includes(binary))
      const first = await call('read_search_attachment', { id: long.id })
      const second = await call('read_search_attachment', { id: long.id, offset: first.nextOffset })
      assert.equal(String(first.content) + second.content, longText)
      const clue = await call('read_search_attachment', { id })
      assert.equal(clue.content, url)
      const { files } = await call('list_research_files', {})
      assert.deepEqual((files as { id: string }[]).map(f => f.id).sort(), [id, blob.id, long.id].sort())
      if (process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN) {
        const computed = await call('analyze_python', {
          fileIds: [id, blob.id], code: 'print(workspace["link.txt"], workspace["blob.bin"].hex())',
        })
        assert.equal(computed.stdout, url + ' 00ff8041\n')
      }
      const doc = await call('download_source', { url: clue.content })
      const read = await call('read_source', { id: doc.id })
      assert.equal(read.text, text)
      await call('finish_public_research', { summary: 'Read the public article.' })
    },
  })
  assert.ok(result.ok, result.reason)
  assert.deepEqual(requested, ['/protocol.txt'])
  const saved = records.get(run.id)!
  if (process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN) {
    const action = saved.evidence?.find(item => item.kind === 'analysis')?.receipt
    assert.deepEqual([action?.tool, action?.actor, action?.delegatedBy], ['analyze_python', 'researcher', 'reviewer'])
  }
  const peer = await researchReceipts(saved, t.signal)
  assert.deepEqual(peer.map(row => [row.tool, row.actor, row.delegatedBy]), [
    ['download_source', 'researcher', 'reviewer'], ['read_source', 'researcher', 'reviewer'],
  ])
  // Reading the same passage later must not overwrite the original reader or reuse its receipt.
  const author = researchSession({
    runId: saved.id, actor: 'planner', signal: t.signal, sources: saved.sources,
    evidence: saved.evidence, onSource() {}, onActivity() {},
  })
  t.after(() => author.close())
  await author.tools.find(tool => tool.name === 'read_source')!.execute({ id: peer[0].sourceId })
  const replay = await researchReceipts(saved, t.signal)
  assert.deepEqual(replay.map(r => r.actor), ['researcher', 'researcher', 'planner'])
})

test('a live control cancels the affected network request without closing unrelated channels or local tools', async t => {
  const { records } = setupEnv(t, { HG_CUSTOMIZATION_SEARCH_PROVIDER: 'native' })
  const run = makeRun('network', { goalAllowOutboundSearch: true, materialGroups: [] })
  records.put(run)
  const flow = new Workflow(makeRuntime(), records, makeEngines())
  const started = Promise.withResolvers<AbortSignal>()
  t.mock.method(https, 'get', (req: RequestOptions) => {
    const stream = new EventEmitter()
    started.resolve(req.signal!)
    req.signal!.addEventListener('abort', () => stream.emit('error', req.signal!.reason), { once: true })
    return stream
  })
  const session = researchSession({
    runId: run.id, records, signal: t.signal, actor: 'planner', onSource() {}, onActivity() {},
    checkOutbound: () => checkSessionOutboundSearch(records.get(run.id), records),
  })
  t.after(() => session.close())
  const search = session.tools.find(tool => tool.name === 'search_web')!
  const request = search.execute({ query: 'reading' })
  const requestSignal = await started.promise
  flow.restrictServiceOutbound({ hostedSearch: false })
  assert.equal(requestSignal.aborted, false)
  flow.updateRunControls(run.id, { action: 'restrict_outbound', outboundPolicy: { toolNetwork: false } })
  assert.equal((await request as { blocked?: boolean }).blocked, true)
  assert.equal(requestSignal.aborted, true)
  assert.equal((await search.execute({ query: 'fresh' }) as { blocked?: boolean }).blocked, true)
  assert.deepEqual(await session.tools.find(tool => tool.name === 'list_evidence')!.execute({}), { evidence: [] })
  await flow.close()
})
