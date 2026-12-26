import { packageFixture } from './native-fixture.ts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import http, { createServer } from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import type { Run } from '../contract.ts'
import { configuration } from '../src/config.ts'
import { exportSkill } from '../src/delivery.ts'
import { registerKnowledge } from '../src/knowledge.ts'
import { useMethod } from '../src/knowledge-execution.ts'
import { closeKnowledge, knowledgeStore } from '../src/knowledge-store.ts'
import { recallProject } from '../src/project-memory.ts'
import { Records } from '../src/records.ts'
import { registerRegistry } from '../src/registry.ts'
import { Settings } from '../src/settings.ts'
import { registerSettings } from '../src/settings-api.ts'
import { conversations, WorkbenchPolicyError } from '../src/workbench-conversations.ts'
import { prepareWorkbenchSandbox } from '../src/workbench-sandbox.ts'
import { Workflow, type Engines } from '../src/workflow.ts'

function isolatedEnv(t: TestContext, extra: Record<string, string | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-s1-'))
  const prev = process.env
  process.env = {
    ...prev,
    HG_CUSTOMIZATION_DIR: dir,
    HG_CUSTOMIZATION_PROJECT_LIBRARY: join(dir, 'project-library'),
    HG_CUSTOMIZATION_IMPORT_DIR: join(dir, 'imports'),
    HG_CUSTOMIZATION_RESEARCH: 'on',
    HG_CUSTOMIZATION_MODEL: 'gpt-5.4',
    HG_CUSTOMIZATION_BASE_URL: 'https://example.org/v1',
    HG_CUSTOMIZATION_API_KEY: 'fixture-planner-key',
    HG_CUSTOMIZATION_PI_WIRE_API: 'openai-responses',
    HG_CUSTOMIZATION_ACTOR_MODEL: 'gpt-5.4',
    HG_CUSTOMIZATION_ACTOR_BASE_URL: 'https://actor.example.org/v1',
    HG_CUSTOMIZATION_ACTOR_API_KEY: 'fixture-actor-key',
    HG_CUSTOMIZATION_SEARCH_PROVIDER: 'tavily',
    HG_CUSTOMIZATION_SEARCH_API_KEY: 'fixture-search-key',
    ...extra,
  }
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => {
    closeKnowledge(records)
    records.close()
    process.env = prev
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, records }
}

function makeRun(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    projectId: overrides.projectId ?? id,
    title: 'test',
    goal: '公用目标说明', goalAllowOutboundSearch: true,
    reference: '公用参考说明',
    trial: '公开测试输入',
    stage: 'unchanged',
    mode: 'offline',
    executionEnvironment: 'env-1',
    harness: 'codex',
    harnessVersion: 'fixture',
    planner: 'gpt-5.4',
    actor: 'gpt-5.4',
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    ...overrides,
  }
}

test('settings-api checks effectiveOutboundPolicy before probes and notifies auth change on save', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hg-s1-settings-'))
  const prev = process.env
  process.env = {
    ...prev,
    HG_CUSTOMIZATION_DIR: dir,
    HG_CUSTOMIZATION_PROJECT_LIBRARY: join(dir, 'project-library'),
    HG_CUSTOMIZATION_RESEARCH: 'on',
    HG_CUSTOMIZATION_MODEL: 'gpt-5.4',
    HG_CUSTOMIZATION_BASE_URL: 'https://example.org/v1',
    HG_CUSTOMIZATION_API_KEY: 'fixture-planner-key',
    HG_CUSTOMIZATION_PI_WIRE_API: 'openai-responses',
    HG_CUSTOMIZATION_ACTOR_MODEL: 'gpt-5.4',
    HG_CUSTOMIZATION_ACTOR_BASE_URL: 'https://actor.example.org/v1',
    HG_CUSTOMIZATION_ACTOR_API_KEY: 'fixture-actor-key',
    HG_CUSTOMIZATION_SEARCH_PROVIDER: 'tavily',
    HG_CUSTOMIZATION_SEARCH_API_KEY: 'fixture-search-key',
  }
  const records = new Records(join(dir, 'runs.sqlite'))
  const settings = new Settings(dir, process.env)
  settings.install()
  const flow = new Workflow(configuration(), records, {} as Engines)
  const app = Fastify()
  app.setErrorHandler((err: { statusCode?: number; message?: string }, _req, reply) =>
    reply.code(err.statusCode ?? 500).send({ message: err.message }),
  )
  registerSettings(app, flow, settings, { busy: false })
  t.after(async () => {
    await flow.close()
    await app.close()
    records.close()
    process.env = prev
    rmSync(dir, { recursive: true, force: true })
  })

  const httpsSpy = t.mock.method(https, 'request', () => assert.fail('probe must not reach remote network'))

  // 1. remoteModel: false blocks remote model probes (planner & codex)
  records.saveServiceOutboundPolicy({ remoteModel: false, toolNetwork: true, hostedSearch: true })
  for (const target of ['planner', 'codex']) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/customization/settings/test',
      payload: { revision: settings.revision, target },
    })
    assert.equal(res.statusCode, 403, target + ': ' + res.body)
  }

  // 2. toolNetwork: false blocks external search probe
  records.saveServiceOutboundPolicy({ remoteModel: true, toolNetwork: false, hostedSearch: true })
  const searchBlocked = await app.inject({
    method: 'POST',
    url: '/api/customization/settings/test',
    payload: {
      revision: settings.revision,
      target: 'search',
      network: { enabled: true, proxy: '' },
    },
  })
  assert.equal(searchBlocked.statusCode, 403, searchBlocked.body)

  // 3. hostedSearch: false blocks native search probe
  records.saveServiceOutboundPolicy({ remoteModel: true, toolNetwork: true, hostedSearch: false })
  const nativeBlocked = await app.inject({
    method: 'POST',
    url: '/api/customization/settings/test',
    payload: {
      revision: settings.revision,
      target: 'search',
      network: { enabled: true, proxy: '' },
      search: { provider: 'native' },
    },
  })
  assert.equal(nativeBlocked.statusCode, 403, nativeBlocked.body)
  assert.equal(httpsSpy.mock.callCount(), 0)

  // 4. POST /settings save invokes records.notifyAuthChange()
  let authEvents = 0
  const unwatch = records.watchAuth(() => { authEvents++ })
  t.after(unwatch)
  const beforeGen = records.currentViewMeta().authGeneration
  const saved = await app.inject({
    method: 'POST',
    url: '/api/customization/settings',
    payload: {
      revision: settings.revision,
      network: { enabled: false, proxy: '' },
    },
  })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(records.currentViewMeta().authGeneration, beforeGen + 1)
  assert.equal(authEvents, 1)
})

test('registry enforces toolNetwork on remote routes, distinguishes self-download vs public release, notifies auth on publish, and emits integrity/view headers', async (t) => {
  const { dir, records } = isolatedEnv(t)
  const flow = { records, runtime: { status: { catalog: [] } } } as unknown as Workflow
  const app = Fastify()
  app.setErrorHandler((err: { statusCode?: number; message?: string }, _req, reply) =>
    reply.code(err.statusCode ?? 500).send({ message: err.message }),
  )
  let remoteCalls = 0
  registerRegistry(
    app,
    flow,
    async () => {
      remoteCalls++
      throw new Error('should not contact github when toolNetwork is off')
    },
    async () => {
      remoteCalls++
      throw new Error('should not contact remote index when toolNetwork is off')
    },
  )
  t.after(() => app.close())

  // Disable toolNetwork via service control
  records.saveServiceOutboundPolicy({ toolNetwork: false })
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/customization/library/index',
        payload: { source: 'https://example.org/pub/index.json' },
      })
    ).statusCode,
    403,
  )
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/customization/library/inspect',
        payload: { kind: 'github', source: 'team/rules' },
      })
    ).statusCode,
    403,
  )
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/customization/library/import',
        payload: { kind: 'github', source: 'team/rules' },
      })
    ).statusCode,
    403,
  )
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/customization/library/import',
        payload: { kind: 'index', source: 'https://example.org/pub/index.json', name: 'demo', sha256: '0'.repeat(64) },
      })
    ).statusCode,
    403,
  )
  assert.equal(remoteCalls, 0)

  // Local offline import STILL succeeds when toolNetwork is off
  const localDir = join(dir, 'imports', 'local-demo')
  mkdirSync(localDir, { recursive: true })
  writeFileSync(
    join(localDir, 'SKILL.md'),
    '---\nname: local-demo\ndescription: Local offline skill\n---\nInstructions.\n',
  )
  const imported = await app.inject({
    method: 'POST',
    url: '/api/customization/library/import',
    payload: { kind: 'local', source: 'local-demo' },
  })
  assert.equal(imported.statusCode, 200, imported.body)
  const key = imported.json().created[0] as string

  // Publish invokes records.notifyAuthChange()
  const genBeforePublish = records.currentViewMeta().authGeneration
  const pub = await app.inject({
    method: 'POST',
    url: `/api/customization/library/${key}/publish`,
    payload: { reviewed: true },
  })
  assert.equal(pub.statusCode, 200, pub.body)
  assert.equal(records.currentViewMeta().authGeneration, genBeforePublish + 1)

  // Download emits X-HarnessGrad-SHA256, Scope, View-Source, View-Seq, Auth-Generation
  const dl = await app.inject({ method: 'GET', url: `/api/customization/library/${key}/download` })
  assert.equal(dl.statusCode, 200, dl.body)
  const expectedDlSha = createHash('sha256').update(dl.rawPayload).digest('hex')
  const meta = records.currentViewMeta()
  assert.equal(dl.headers['x-harnessgrad-sha256'], expectedDlSha)
  assert.equal(dl.headers['x-harnessgrad-scope'], 'private')
  assert.equal(dl.headers['x-harnessgrad-view-source'], meta.source)
  assert.equal(dl.headers['x-harnessgrad-view-seq'], String(meta.sequence))
  assert.equal(dl.headers['x-harnessgrad-auth-generation'], String(meta.authGeneration))

  // Release emits X-HarnessGrad-SHA256, Scope='public', View-Source, View-Seq, Auth-Generation
  const rel = await app.inject({
    method: 'POST',
    url: '/api/customization/library/release',
    payload: {
      confirmedPublic: true,
      selected: [
        { key, source: 'https://example.org/local-demo', author: 'tester', license: 'MIT' },
      ],
    },
  })
  assert.equal(rel.statusCode, 200, rel.body)
  const expectedRelSha = createHash('sha256').update(rel.rawPayload).digest('hex')
  assert.equal(rel.headers['x-harnessgrad-sha256'], expectedRelSha)
  assert.equal(rel.headers['x-harnessgrad-scope'], 'public')
  assert.equal(rel.headers['x-harnessgrad-view-source'], meta.source)
  assert.equal(rel.headers['x-harnessgrad-view-seq'], String(meta.sequence))
  assert.equal(rel.headers['x-harnessgrad-auth-generation'], String(meta.authGeneration))

  // Run with external component lacking verified license: private self-download allowed, public release blocked!
  const unverifiedSkill = {
    name: 'unverified-ext',
    summary: 'External without verified license',
    markdown: '---\nname: unverified-ext\ndescription: External without verified license\n---\nBody.\n',
    origin: {
      id: 'ext/unverified-ext@1.0.0',
      version: '1.0.0',
      author: 'ext',
      source: 'https://github.com/ext/repo',
    },
  }
  const zip = Buffer.from(exportSkill(unverifiedSkill))
  const runWithUnverified = makeRun('run-ext-unlic', {
    stage: 'ready',
    restored: true,
    skills: [unverifiedSkill],
    skill: unverifiedSkill,
    delivery: packageFixture(zip),
  })
  records.put(runWithUnverified, zip)
  const impRun = await app.inject({
    method: 'POST',
    url: `/api/customization/library/import?runId=${runWithUnverified.id}`,
    payload: { kind: 'run', source: runWithUnverified.id, scope: 'private' },
  })
  assert.equal(impRun.statusCode, 200, impRun.body)
  const runKey = impRun.json().created[0] as string
  const pubRun = await app.inject({
    method: 'POST',
    url: `/api/customization/library/${runKey}/publish?runId=${runWithUnverified.id}`,
    payload: { reviewed: true },
  })
  assert.equal(pubRun.statusCode, 200, pubRun.body)
  const blockedRel = await app.inject({
    method: 'POST',
    url: `/api/customization/library/release?runId=${runWithUnverified.id}`,
    payload: {
      confirmedPublic: true,
      selected: [
        { key: runKey, source: 'https://example.org/ext', author: 'ext', license: 'MIT' },
      ],
    },
  })
  assert.equal(blockedRel.statusCode, 409, blockedRel.body)
  assert.match(blockedRel.body, /分享的许可/)
})

test('knowledge store enforces provenance compatibility, snapshot archive exclusion, root revocation, and review(false) notifyAuthChange', async (t) => {
  const { records } = isolatedEnv(t)
  const store = knowledgeStore(records)

  const restrictedRun = makeRun('proj-k', {
    projectId: 'proj-k',
    materialGroups: [
      {
        id: 'development-inputs',
        label: '内部研发材料',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: true,
        caseCount: 1,
      },
    ],
  })
  const unrestrictedRun = makeRun('proj-k-open', {
    projectId: 'proj-k',
    materialGroups: [
      {
        id: 'development-inputs',
        label: '公开研发材料',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: true,
        allowDistribution: true,
        caseCount: 1,
      },
    ],
  })
  const trialOnlyRun = makeRun('proj-k-trial', {
    projectId: 'proj-k',
    trialOnly: true,
  })
  const archivedRun = makeRun('proj-k-arch', {
    projectId: 'proj-k',
    restoreContinuity: {
      mode: 'snapshot',
      backupId: 'snap-1',
      backupCreatedAt: 1,
      restoredAt: 2,
      archived: true,
      unverifiedIndependence: true,
    },
  })
  const otherProj = makeRun('proj-other')
  for (const r of [restrictedRun, unrestrictedRun, trialOnlyRun, archivedRun, otherProj]) records.put(r)

  // Save restricted knowledge item
  const restrictedNote = store.change(
    restrictedRun,
    {
      kind: 'method',
      text: {
        title: '受限方法',
        body: '受限会话总结的步骤',
        basis: '内部实验观察',
        appliesTo: 'general',
        script: 'print("ok")',
      },
    },
    'agent',
  )
  // Save trialOnly knowledge item
  const trialNote = store.change(
    trialOnlyRun,
    {
      kind: 'experience',
      text: { title: '仅试验经验', body: '试验总结', basis: '内部试验', appliesTo: 'general' },
    },
    'agent',
  )
  // Save unrestricted item before archiving source run
  const normalSource = makeRun('proj-k-arch-src', { projectId: 'proj-k' })
  records.put(normalSource)
  const archivedNote = store.change(
    normalSource,
    {
      kind: 'experience',
      text: { title: '快照归档经验', body: '旧快照总结', basis: '历史运行', appliesTo: 'general' },
    },
    'agent',
  )
  records.mutateRun(normalSource.id, (latest) => {
    latest.restoreContinuity = {
      mode: 'snapshot',
      backupId: 'snap-2',
      backupCreatedAt: 1,
      restoredAt: 2,
      archived: true,
      unverifiedIndependence: true,
    }
    return { result: undefined }
  })

  // Unscoped Console list shows provenance flags
  const all = store.list()
  assert.equal(all.find((i) => i.id === restrictedNote.id)?.outboundRestricted, true)
  assert.equal(all.find((i) => i.id === trialNote.id)?.trialOnly, true)

  // Restricted item visible to restrictedRun, HIDDEN from unrestrictedRun
  assert.ok(store.list(restrictedRun).some((i) => i.id === restrictedNote.id))
  assert.equal(store.read(restrictedNote.id, restrictedRun).outboundRestricted, true)
  assert.equal(store.list(unrestrictedRun).some((i) => i.id === restrictedNote.id), false)
  assert.throws(() => store.read(restrictedNote.id, unrestrictedRun), /找不到/)

  // TrialOnly item visible to trialOnlyRun, HIDDEN from unrestrictedRun, and blocked from cross-project share
  assert.ok(store.list(trialOnlyRun).some((i) => i.id === trialNote.id))
  assert.equal(store.list(unrestrictedRun).some((i) => i.id === trialNote.id), false)
  assert.throws(() => store.share(trialNote.id, trialNote.version, true, otherProj.id), /仅限内部试验/)

  // Snapshot-archived item permanently excluded from automatic recall
  assert.equal(store.list(unrestrictedRun).some((i) => i.id === archivedNote.id), false)
  assert.equal(store.list(restrictedRun).some((i) => i.id === archivedNote.id), false)
  assert.throws(() => store.share(archivedNote.id, archivedNote.version, true, otherProj.id), /历史快照归档/)

  // Root development revocation blocks passing run.trial/run.reference into Python sandbox in useMethod
  const openMethod = store.change(
    unrestrictedRun,
    {
      kind: 'method',
      text: {
        title: '公开脚本方法',
        body: '处理输入',
        basis: '公开样例',
        appliesTo: 'general',
        script: 'print(trial)',
      },
    },
    'agent',
  )
  // Mark test pass directly so apply_method reaches the execution step
  const revokedTarget = makeRun('proj-k-revoked-target', {
    projectId: 'proj-k',
    trial: 'REVOKED-TRIAL-SECRET',
    reference: 'REVOKED-REF-SECRET',
    materialGroups: [
      {
        id: 'development-inputs',
        label: '研发材料',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: true,
        allowDistribution: true,
        caseCount: 1,
        revokedAt: Date.now(),
        revokedReason: '用户撤权',
      },
    ],
  })
  records.put(revokedTarget)
  store.finish(
    unrestrictedRun,
    openMethod.id,
    openMethod.version,
    { operation: 'test', result: 'pass', fingerprint: 'fp' },
    store.generation(unrestrictedRun, openMethod.id, openMethod.version),
  )
  await assert.rejects(
    useMethod(store, revokedTarget, openMethod.id, openMethod.version, {
      signal: t.signal,
      onActivity() {},
    }),
    /撤权/,
  )

  // knowledge.ts POST /:id/review with enabled=false notifies auth change
  const app = Fastify()
  registerKnowledge(app, { records })
  t.after(() => app.close())
  const genBefore = records.currentViewMeta().authGeneration
  const disableRes = await app.inject({
    method: 'POST',
    url: `/api/customization/knowledge/${openMethod.id}/review`,
    payload: { version: openMethod.version, runId: unrestrictedRun.id, enabled: false },
  })
  assert.equal(disableRes.statusCode, 200, disableRes.body)
  assert.equal(records.currentViewMeta().authGeneration, genBefore + 1)
})

test('project-memory excludes snapshot-archived, revoked, outbound-restricted and trialOnly runs from leaking goal/skills/omitted/candidates', (t) => {
  const { records } = isolatedEnv(t)
  const currentOpen = makeRun('pm-current', {
    projectId: 'proj-pm',
    stage: 'designing',
    materialGroups: [
      {
        id: 'development-inputs',
        label: '公开研发',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: true,
        allowDistribution: true,
        caseCount: 1,
      },
    ],
  })
  const currentRestricted = makeRun('pm-current-restricted', {
    projectId: 'proj-pm',
    stage: 'designing',
    materialGroups: [
      {
        id: 'development-inputs',
        label: '内部研发',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: true,
        caseCount: 1,
      },
    ],
  })
  const archivedPrior = makeRun('pm-archived', {
    projectId: 'proj-pm',
    goal: 'ARCHIVED-GOAL-TOKEN',
    omitSkill: 'ARCHIVED-OMIT',
    skills: [{ name: 'archived-skill', summary: 's', markdown: 'm' }],
    restoreContinuity: {
      mode: 'snapshot',
      backupId: 'b',
      backupCreatedAt: 1,
      restoredAt: 2,
      archived: true,
      unverifiedIndependence: true,
    },
  })
  const revokedPrior = makeRun('pm-revoked', {
    projectId: 'proj-pm',
    goal: 'REVOKED-GOAL-TOKEN',
    omitSkill: 'REVOKED-OMIT',
    skills: [{ name: 'revoked-skill', summary: 's', markdown: 'm' }],
    attempts: [{ reason: 'r', changes: [], skills: [{ name: 'revoked-cand', summary: 's', markdown: 'm' }] }],
    materialGroups: [
      {
        id: 'development-inputs',
        label: '已撤权',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: true,
        allowDistribution: true,
        caseCount: 1,
        revokedAt: Date.now(),
        revokedReason: '撤回基础材料',
      },
    ],
  })
  const trialOnlyPrior = makeRun('pm-trial', {
    projectId: 'proj-pm',
    trialOnly: true,
    goal: 'TRIALONLY-GOAL-TOKEN',
    omitSkill: 'TRIALONLY-OMIT',
    skills: [{ name: 'trialonly-skill', summary: 's', markdown: 'm' }],
    attempts: [{ reason: 'r', changes: [], skills: [{ name: 'trialonly-cand', summary: 's', markdown: 'm' }] }],
  })
  const restrictedPrior = makeRun('pm-restricted', {
    projectId: 'proj-pm',
    goal: 'RESTRICTED-GOAL-TOKEN',
    omitSkill: 'RESTRICTED-OMIT',
    skills: [{ name: 'restricted-skill', summary: 's', markdown: 'm' }],
    attempts: [{ reason: 'r', changes: [], skills: [{ name: 'restricted-cand', summary: 's', markdown: 'm' }] }],
    materialGroups: [
      {
        id: 'development-inputs',
        label: '内部研发',
        purpose: 'development',
        releaseTiming: 'immediate',
        mandatory: false,
        allowOutboundSearch: false,
        allowDistribution: true,
        caseCount: 1,
      },
    ],
  })
  for (const r of [currentOpen, currentRestricted, archivedPrior, revokedPrior, trialOnlyPrior, restrictedPrior])
    records.put(r)

  // Wider-purpose unrestricted run sees NONE of archived, revoked, trialOnly, or restricted runs!
  const openAll = JSON.stringify(recallProject(currentOpen, records, {}))
  assert.doesNotMatch(
    openAll,
    /ARCHIVED|REVOKED|TRIALONLY|RESTRICTED|archived-skill|revoked-skill|trialonly-skill|restricted-skill/,
  )
  for (const id of [archivedPrior.id, revokedPrior.id, trialOnlyPrior.id, restrictedPrior.id]) {
    const direct = recallProject(currentOpen, records, { runId: id })
    assert.deepEqual(direct.records, [], `${id} must not leak into unrestricted run`)
  }
  for (const q of ['ARCHIVED', 'REVOKED', 'TRIALONLY', 'RESTRICTED', 'restricted-skill']) {
    assert.deepEqual(recallProject(currentOpen, records, { query: q }).records, [], `query oracle leak: ${q}`)
  }

  // Compatible restricted run CAN recall restrictedPrior, while still excluding archived, revoked, and trialOnly!
  const restrictedRecall = recallProject(currentRestricted, records, { runId: restrictedPrior.id })
  assert.equal(restrictedRecall.records.length, 1)
  assert.equal(restrictedRecall.records[0].goal, 'RESTRICTED-GOAL-TOKEN')
  assert.deepEqual(restrictedRecall.records[0].skills, ['restricted-skill', 'restricted-cand'])
  assert.deepEqual(recallProject(currentRestricted, records, { runId: archivedPrior.id }).records, [])
  assert.deepEqual(recallProject(currentRestricted, records, { runId: revokedPrior.id }).records, [])
  assert.deepEqual(recallProject(currentRestricted, records, { runId: trialOnlyPrior.id }).records, [])
})

test('workbench-sandbox gateway re-checks beforeSend on every outgoing model request (turns 1..N)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hg-wb-s1-'))
  const project = join(root, 'project')
  const codexHome = join(root, 'codex-home')
  mkdirSync(project, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  let upstreamCalls = 0
  const upstream = createServer((_req, res) => {
    upstreamCalls++
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: {"type":"response.completed"}\n\n')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => {
    upstream.closeAllConnections()
    upstream.close()
  })
  const addr = upstream.address()
  assert.ok(addr && typeof addr === 'object')

  let allowed = true
  const sandbox = await prepareWorkbenchSandbox({
    root,
    project,
    legacyPaths: false,
    codexHome,
    bin: '/fake/vendor/bin/codex',
    launcher: '/usr/bin/bwrap',
    model: {
      model: 'gpt-5.4',
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      apiKey: 'fixture-key',
      wireApi: 'openai-responses',
    },
    skills: [],
    signal: t.signal,
    beforeSend: () => {
      if (!allowed) throw new Error('工作台外发已停用')
    },
  })
  t.after(() => sandbox.close())

  const postToSocket = () =>
    new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: join(root, 'model.sock'),
          path: '/v1/responses',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        },
        (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify({ model: 'gpt-5.4', stream: true, input: [] }))
    })

  // Turn 1: allowed -> reaches upstream
  assert.equal(await postToSocket(), 200)
  assert.equal(upstreamCalls, 1)

  // Flip outbound policy off mid-session -> Turn 2 blocked with 403 and NEVER touches upstream!
  allowed = false
  assert.equal(await postToSocket(), 403)
  assert.equal(upstreamCalls, 1)
})

test('workbench-conversations re-checks beforeSend on every send() call before launching actor', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hg-wb-conv-'))
  const project = join(dir, 'project')
  mkdirSync(project, { recursive: true, mode: 0o700 })
  mkdirSync(join(dir, 'files/initial'), { recursive: true, mode: 0o700 })
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let allowed = false
  const chat = conversations(
    {
      dir,
      project,
      harness: 'pi',
      harnessVersion: 'fixture',
      bin: '/fake/pi',
      launcher: '/usr/bin/bwrap',
      skills: [],
      sha256: '0'.repeat(64),
      model: {
        model: 'gpt-5.4',
        baseUrl: 'https://actor.example.org/v1',
        apiKey: 'fixture-key',
        wireApi: 'openai-completions',
      },
      recheck() {},
      beforeSend() {
        if (!allowed) throw new WorkbenchPolicyError('当前外发策略已阻止工作台调用远端模型。')
      },
    },
    t.signal,
  )
  t.after(() => chat.close())

  assert.throws(
    () => chat.send({ prompt: '你好', revision: chat.current(), operationId: randomUUID() }),
    (err: unknown) =>
      err instanceof Error &&
      'statusCode' in err &&
      (err as { statusCode: number }).statusCode === 403 &&
      /阻止工作台调用远端模型/.test(err.message),
  )
})
