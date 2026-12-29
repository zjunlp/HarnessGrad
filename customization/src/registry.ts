import { skillField } from './bundle-files.ts'
import { createHash } from 'node:crypto'
import { registerDiscovery } from './discovery-api.ts'
import type { discoveryTransport } from './discovery-http.ts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { componentUses, componentLicenseIssue, currentOrigin, declaredUseIssue, licenseKey, needsLicenseReview, type LicenseReview } from './component-license.ts'
import { componentDigest, sourceComponentDigest } from './components.ts'
import { researchSecret } from './research-privacy.ts'
import { catalog, readSkill } from './catalog.ts'
import { isHarness } from './harness.ts'
import { supportsHarness } from './component-selection.ts'
import { exportSkill } from './delivery.ts'
import { canSelfDownload, canShareOrRelease, effectiveOutboundPolicy } from './controls.ts'
import {
  Registry,
  checkEntrySourcePermission,
  importsRoot,
  projectLibraryUse,
  readPublished,
  registryCatalog,
  registryId,
  registryScope,
} from './registry-store.ts'
import { stagingStatus } from './registry-inventory.ts'
import { packageSnapshot } from './dependency-runtime.ts'
import { previewAvailability } from './dependency-check.ts'
import { fromIndex, release, readIndex, type ReleaseReader } from './registry-release.ts'
import type { ImportInput, ReleaseInput, RegistryEntry } from './registry-contract.ts'
import { github as defaultGithub, importSkills, inspectSource, type GitReader } from './registry-source.ts'
import { RequestError, type Workflow } from './workflow.ts'

type ByKey = { Params: { key: string } }
const root = '/api/customization/library'
const byKey = root + '/:key'

export function registerRegistry(
  app: FastifyInstance,
  flow: Workflow,
  github?: GitReader,
  remote?: ReleaseReader,
  transport?: typeof discoveryTransport,
) {
  // Do not create state directories until the first library interaction.
  let store: Registry | undefined
  const registry = () => (store ??= new Registry(flow.records))
  app.addHook('onClose', async () => store?.close())
  function project(req: FastifyRequest) {
    const { runId, projectId } = req.query as { runId?: string; projectId?: string }
    if (runId === undefined && projectId === undefined) return
    const id = runId ?? projectId
    const run = typeof id === 'string' && id && flow.records.get(id)
    if (!run || (projectId !== undefined && (run.projectId ?? run.id) !== projectId))
      throw new RequestError(404, '未找到对应的项目。')
    return run.projectId ?? run.id
  }
  registerDiscovery(app, flow, registry, project, transport)
  const list = (projectId?: string) => ({ projectId, projectUse: projectLibraryUse(), entries: registry().list(projectId) })
  function get(key: string, projectId?: string) {
    const item = registry().get(key, projectId)
    if (!item) throw new RequestError(404, '没有找到该组件版本。')
    return item
  }
  // Only the local user can submit a review. The browser supplies a selector
  // and the expected identity from GET, never a replacement skill or origin.
  function licenseTarget(req: FastifyRequest) {
    const { key, runId, catalogId, name } = req.query as Record<string, string>
    const projectId = project(req)
    if ([key, catalogId, name].filter(Boolean).length !== 1)
      throw new RequestError(400, '请选择库中版本 key、运行中的 catalogId 或已选组件 name。')
    const run = !key && runId ? flow.records.get(runId) : undefined
    let discovery: RegistryEntry['discovery']
    const resolve = () => {
      if (key) {
        const { skill, entry } = get(key, projectId)
        // A revoked permission must remain inspectable by the local reviewer.
        checkInspection(entry)
        discovery = entry.discovery
        if (componentDigest(skill) !== entry.componentSha256) throw new RequestError(409, '组件摘要不一致。')
        return skill
      }
      if (!run) return
      if (name) return (run.skills ?? (run.skill ? [run.skill] : [])).find(s => s.name === name)
      if (run.discoveries?.some(d => d.catalogId === catalogId))
        return flow.records.savedComponent(run.id, catalogId)
    }
    const skill = resolve()
    const original = skill?.origin ?? skill?.derivedFrom
    if (!skill || !original) throw new RequestError(404, '找不到对应的组件来源。')
    const origin = currentOrigin(original, run)
    const sha256 = sourceComponentDigest(skill)
    const target = licenseKey(origin, sha256)
    const notices = Object.fromEntries(Object.entries(skill.files ?? {}).filter(([path]) =>
      /^(?:licen[sc]e|notice|copying|copyright)(?:\.(?:md|txt))?$/i.test(path),
    ))
    const declarations: Record<string, string> = { ...skill.plugin?.licenses }
    const manifest = skillField(skill.markdown, 'license')
    if (manifest) declarations['SKILL.md'] = manifest
    discovery ??= run?.discoveries?.find(d => d.catalogId === origin.id &&
      d.version === origin.version && d.source === origin.source)?.candidate
    discovery?.listings.forEach(({ provider, id, license }, i) => {
      if (license) declarations[(i + 1) + ' · ' + provider + ' · ' + id] = license
    })
    if (origin.license && origin.license !== 'CONFLICT') declarations.source = origin.license
    if (skill.derivedFrom?.license) declarations.upstream = skill.derivedFrom.license
    const origins = [origin, skill.origin, skill.derivedFrom].filter(item => item !== undefined)
    const allowedUses = componentUses.filter(use => !componentLicenseIssue([skill], flow.records, use, run))
    const restrictedUses = componentUses.filter(use => origins.some(item => declaredUseIssue(item, use)))
    const review = flow.records.componentLicense(target)
    const canReview = !!(needsLicenseReview(origin) || review) && !restrictedUses.includes('self')
    const attachedTerms = Object.keys(notices).filter(path => {
      const text = notices[path].trim()
      return /^(licen[sc]e|copying)\b/i.test(path) && /\s/u.test(text) &&
        !Object.values(declarations).some(label => text === label.trim()) &&
        !/^(?:\S+ license|Apache(?: License)?[ -]2\.0|SPDX-License-Identifier:\s*.+)$/i.test(text)
    })
    return { target, sha256, origin, notices, declarations, attachedTerms, canReview, allowedUses, restrictedUses, review }
  }
  const licensePath = '/api/customization/component-license'
  app.get(licensePath, async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    return licenseTarget(req)
  })
  app.post<{ Body: Pick<LicenseReview, 'uses'> & { target: string; basis?: string } }>(licensePath, {
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['target', 'uses'],
      properties: {
        target: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        basis: { type: 'string', minLength: 1 },
        uses: { type: 'array', uniqueItems: true, items: { type: 'string', enum: componentUses } },
      },
    } },
  }, async (req, reply) => {
    const { target, notices, attachedTerms, restrictedUses, canReview, review: previous } = licenseTarget(req)
    if (target !== req.body.target) throw new RequestError(409, '组件或来源已变化，请重新核对。')
    if (!canReview || req.body.uses.some(use => restrictedUses.includes(use)))
      throw new RequestError(409, '只能为许可待核实的组件补充依据，不能覆盖已知限制。')
    const { uses } = req.body
    const covered = previous && uses.every(use => previous.uses.includes(use))
    // A reference to the frozen original is sufficient when actual terms
    // accompany the release. A listing label alone cannot supply evidence.
    const note = req.body.basis?.trim()
    const references = attachedTerms.map(path => path + ' SHA-256 ' + createHash('sha256').update(notices[path]).digest('hex'))
    const basis = covered && !note ? previous.basis : !uses.length ? note || '本人已停止使用该版本。' :
      [...references, note].filter(Boolean).join('\n')
    if ((req.body.basis !== undefined && !note) || !basis || researchSecret(basis) || (uses.length && !uses.includes('trial')))
      throw new RequestError(400, '请提供不含凭据的有效条款依据和允许的用途。禁止试用时用途应为空数组。')
    const same = covered && previous.basis === basis && previous.uses.length === uses.length
    const review = same ? previous : { basis, uses, at: Date.now() }
    if (!same) flow.records.recordComponentLicense(target, review)
    reply.header('Cache-Control', 'no-store')
    return { target, review }
  })

  function requireReady(entry: RegistryEntry) {
    if (entry.availability?.status !== 'ready')
      throw new RequestError(409, entry.availability?.reasons.join(' ') || '请先核验组件和运行依赖。')
  }
  function requireToolNetwork() {
    const policy = effectiveOutboundPolicy(undefined, flow.records)
    if (!policy.toolNetwork || policy.research === false) {
      throw new RequestError(403, '当前外发策略已停用联网检索与远程下载，无法访问远端索引或仓库。')
    }
  }
  const checkedGit: GitReader = async (path) => {
    requireToolNetwork()
    return (github ?? defaultGithub)(path)
  }
  function requireSourcePermission(
    entry: RegistryEntry,
    targetScope: 'private' | 'download' | 'project' | 'public',
  ) {
    const gate = checkEntrySourcePermission(entry, flow.records, targetScope)
    if (!gate.allowed) throw new RequestError(409, gate.reason)
  }
  function checkInspection(entry: RegistryEntry) {
    if (entry.scope === 'project' && entry.state !== 'draft' && projectLibraryUse() === 'project')
      requireSourcePermission(entry, 'project')
    else if (entry.kind === 'run') requireSourcePermission(entry, 'private')
  }
  function attachArchiveHeaders(
    reply: FastifyReply,
    bytes: Uint8Array,
    scope: 'private' | 'project' | 'public',
  ) {
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const meta = flow.records?.currentViewMeta?.()
    reply
      .header('Cache-Control', 'no-store')
      .header('X-HarnessGrad-SHA256', sha256)
      .header('X-HarnessGrad-Scope', scope)
    if (meta) {
      reply
        .header('X-HarnessGrad-View-Source', meta.source)
        .header('X-HarnessGrad-View-Seq', String(meta.sequence))
        .header('X-HarnessGrad-Auth-Generation', String(meta.authGeneration))
    }
  }
  async function load(input: ImportInput, projectId?: string, prior?: RegistryEntry) {
    if (input.kind === 'github' || input.kind === 'index') requireToolNetwork()
    if (input.scope === 'project' && !projectId)
      throw new RequestError(400, '请先打开项目，再导入项目共享版本。')
    let sourceProject: string | undefined
    let archive: Buffer | undefined
    if (input.kind === 'run') {
      const run = flow.records.get(input.source)
      if (run?.stage !== 'ready' || !run.restored || !(archive = flow.records.archive(run.id, run.delivery?.archiveSha256)))
        throw new RequestError(409, '请选择已通过重装检查的交付版本。')
      const targetScope = input.scope ?? 'private'
      const gate =
        registryScope(targetScope) !== 'project'
          ? canSelfDownload(run, flow.records)
          : canShareOrRelease(run, flow.records, 'project')
      if (!gate.allowed) throw new RequestError(409, gate.reason)
      sourceProject = run.projectId ?? run.id
      if (sourceProject !== projectId) throw new RequestError(404, '未找到本项目中的交付版本。')
    }
    try {
      const items =
        input.kind === 'index'
          ? await fromIndex(input, !!prior, remote, requireToolNetwork)
          : await importSkills(input, importsRoot(), archive, checkedGit)
      if (
        prior &&
        (items.length !== 1 ||
          items[0].skill.name !== prior.name ||
          items[0].skill.plugin?.id !== prior.plugin?.id)
      )
        throw new RequestError(409, '上游插件来源或组件名发生变化，请重新导入。')
      // Unpacking and dependency inspection yield before the write.
      if (input.kind === 'run') {
        const run = flow.records.get(input.source)
        if (!run || (run.projectId ?? run.id) !== sourceProject || run.stage !== 'ready' ||
            !flow.records.archive(run.id, run.delivery?.archiveSha256)?.equals(archive!))
          throw new RequestError(409, '交付包或项目已变更，请重新核实来源。')
        const permission = registryScope(input.scope ?? 'private') === 'project' ? canShareOrRelease(run, flow.records, 'project')
          : canSelfDownload(run, flow.records)
        if (!permission.allowed) throw new RequestError(409, permission.reason)
      }
      const created = registry().draft(input, items, projectId, sourceProject)
      return { ...list(projectId), created }
    } catch (error) {
      if (error instanceof RequestError) throw error
      const message =
        error instanceof Error && /^[\p{Script=Han}]/u.test(error.message)
          ? error.message
          : input.kind === 'index'
            ? '无法读取公开 HTTPS 索引或组件 ZIP。'
            : input.kind === 'github'
              ? '读取公开 GitHub 仓库失败，请核对地址、版本和访问额度。'
              : '无法导入，请确认目录或 ZIP 包含完整的 UTF-8 组件文件和支持的附件。'
      throw new RequestError(400, message)
    }
  }

  app.get('/api/customization/catalog', async (req, reply) => {
    const { id } = req.query as { id?: string }
    const projectId = project(req)
    reply.header('Cache-Control', 'no-store')
    if (id === undefined) return [...catalog(), ...registryCatalog(projectId, { records: flow.records })]
    if (typeof id !== 'string' || !id) throw new RequestError(400, '请选择要查看的组件。')
    try {
      const skill = registryId(id) ? readPublished(id, projectId, flow.records) : readSkill(id, projectId)
      if (!skill) throw new Error()
      return { markdown: skill.markdown, files: skill.files }
    } catch {
      throw new RequestError(404, '组件不可用，请刷新目录后再试。')
    }
  })
  app.get(root, async (req) => list(project(req)))
  app.post<{ Body: { source: string } }>(root + '/index', async (req) => {
    requireToolNetwork()
    try {
      return await readIndex(req.body.source, remote, requireToolNetwork)
    } catch (e) {
      if (e instanceof RequestError) throw e
      throw new RequestError(
        400,
        e instanceof Error && /^[\p{Script=Han}]/u.test(e.message)
          ? e.message
          : '请检查公开 HTTPS 索引地址及其内容。',
      )
    }
  })
  app.post<{ Body: ReleaseInput }>(root + '/release', async (req, reply) => {
    try {
      const projectId = project(req)
      const zip = release(req.body, (key) => {
        const detail = get(key, projectId)
        requireSourcePermission(detail.entry, 'public')
        return detail
      }, flow.records)
      attachArchiveHeaders(reply, zip, 'public')
      return reply
        .type('application/zip')
        .header('Content-Disposition', 'attachment; filename="harnessgrad-release.zip"')
        .send(Buffer.from(zip))
    } catch (e) {
      if (e instanceof RequestError) throw e
      throw new RequestError(
        400,
        e instanceof Error && /^[\p{Script=Han}]/u.test(e.message)
          ? e.message
          : '请补全作者、许可和公开 HTTPS 来源。',
      )
    }
  })
  app.get<ByKey>(byKey, async (req) => {
    const detail = get(req.params.key, project(req))
    checkInspection(detail.entry)
    const allowedUses = componentUses.filter(use =>
      !componentLicenseIssue([detail.skill], flow.records, use) &&
      checkEntrySourcePermission(detail.entry, flow.records, use === 'trial' ? 'private' : use === 'self' ? 'download' : use).allowed)
    return { ...detail, allowedUses }
  })
  const schema = {
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'source'],
      properties: {
        kind: { enum: ['github', 'zip', 'local', 'run', 'index'] },
        scope: { enum: ['private', 'project'] },
        source: { type: 'string', minLength: 1 },
        zipSource: { type: 'string' },
        name: { type: 'string' },
        sha256: { type: 'string' },
        ref: { type: 'string' },
        subdir: { type: 'string' },
        subdirs: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
        expectedCommit: { type: 'string', pattern: '^[a-f0-9]{40}$' },
        batch: { type: 'boolean' },
      },
    },
  }
  app.post<{ Body: ImportInput }>(root + '/inspect', { schema }, async (req) => {
    project(req)
    if (req.body.kind === 'github') requireToolNetwork()
    try {
      const result = await inspectSource(req.body, importsRoot(), checkedGit)
      const inspect = packageSnapshot()
      for (const choice of result.components) choice.availability = previewAvailability(choice, inspect)
      return result
    } catch (error) {
      if (error instanceof RequestError) throw error
      throw new RequestError(
        400,
        error instanceof Error && /^[\p{Script=Han}]/u.test(error.message)
          ? error.message
          : '请核对目录、ZIP 或公开 GitHub 仓库和版本。',
      )
    }
  })
  app.post<{ Body: ImportInput }>(root + '/import', { schema }, async (req) => load(req.body, project(req)))
  app.post<ByKey>(byKey + '/update', async (req) => {
    const projectId = project(req)
    const { entry } = get(req.params.key, projectId)
    const { kind, source, scope, ref, subdir } = entry
    if (kind !== 'github' && kind !== 'local' && kind !== 'index')
      throw new RequestError(409, '该来源不支持自动更新，请导入新的交付包或 ZIP。')
    if (kind === 'github' || kind === 'index') requireToolNetwork()
    return load({ kind, source, scope, ref, subdir, name: entry.name }, projectId, entry)
  })
  for (const action of ['publish', 'withdraw'] as const) {
    app.post<ByKey>(byKey + '/' + action, async (req) => {
      const projectId = project(req)
      const { entry } = get(req.params.key, projectId)
      if (action === 'publish') {
        const status = stagingStatus(entry)
        if (status.status !== 'ready') throw new RequestError(409, status.reasons.join(' '))
        requireSourcePermission(entry, registryScope(entry.scope))
      }
      if (!registry().change(entry.key, action === 'publish' ? 'published' : 'withdrawn', projectId))
        throw new RequestError(409, '当前版本状态已改变，请刷新后重试。')
      flow.runtime.status.catalog = [...catalog(), ...registryCatalog(undefined, { records: flow.records })]
      flow.records?.notifyAuthChange?.()
      return list(projectId)
    })
  }
  app.get<ByKey>(byKey + '/originals', async (req, reply) => {
    const projectId = project(req)
    const current = registry().get(req.params.key, projectId)
    if (!current) throw new RequestError(404, '该版本没有可在当前私有库下载的原件。')
    requireSourcePermission(current.entry, 'download')
    const result = registry().originals(req.params.key, projectId)
    if (!result) throw new RequestError(404, '该版本没有可在当前私有库下载的原件。')
    const { entry, archive } = result
    return reply
      .type('application/zip')
      .header('Cache-Control', 'private, no-store')
      .header(
        'Content-Disposition',
        'attachment; filename="' + entry.name + '-' + entry.version + '-originals.zip"',
      )
      .send(Buffer.from(archive))
  })
  app.get<ByKey & { Querystring: { harness?: unknown } }>(byKey + '/download', async (req, reply) => {
    const { entry, skill } = get(req.params.key, project(req))
    if (entry.state !== 'published') throw new RequestError(409, '只能下载已发布的版本。')
    requireReady(entry)
    requireSourcePermission(entry, 'download')
    const { harness } = req.query
    if (harness !== undefined && !isHarness(harness)) throw new RequestError(400, '请选择有效的目标底座。')
    if (harness && !supportsHarness(skill, harness)) throw new RequestError(409, '该组件不支持所选底座。')
    const suffix = harness ? '-' + harness : ''
    const zip = exportSkill(skill, harness)
    attachArchiveHeaders(reply, zip, entry.scope)
    return reply
      .type('application/zip')
      .header('Content-Disposition', 'attachment; filename="' + entry.name + '-' + entry.version + suffix + '.zip"')
      .send(Buffer.from(zip))
  })
}
