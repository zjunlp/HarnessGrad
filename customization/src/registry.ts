import { createHash } from 'node:crypto'
import { registerDiscovery } from './discovery-api.ts'
import type { discoveryTransport } from './discovery-http.ts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { adaptationDenied, componentUses, componentLicenseIssue, scopeOrigin, declaredUseIssue, licenseKey,
  needsLicenseReview, reuseIssue, reuseSources, type LicenseReview } from './component-license.ts'
import { componentDigest } from './components.ts'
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
    const sources = skill && reuseSources(skill)
    if (!skill || !sources?.length) throw new RequestError(404, '找不到对应的组件来源。')
    const targets = sources.map(source => {
      const { sha256, files, notices = {} } = source
      const origin = scopeOrigin(source, run)
      const target = licenseKey(origin, sha256)
      const declarations: Record<string, string> = { ...source.declarations }
      const listing = (source.origin === skill.origin && discovery) || run?.discoveries?.find(d =>
        d.catalogId === origin.id && d.version === origin.version && d.source === origin.source)?.candidate
      listing?.listings.forEach(({ provider, id, license }, i) => {
        if (license) declarations[(i + 1) + ' · ' + provider + ' · ' + id] = license
      })
      if (origin.license && origin.license !== 'CONFLICT') declarations.source = origin.license
      if (source.origin.license && source.origin.license !== origin.license) declarations.upstream = source.origin.license
      const allowedUses = componentUses.filter(use => !reuseIssue(source, flow.records, use, run))
      const restrictedUses = componentUses.filter(use => declaredUseIssue(origin, use) || declaredUseIssue(source.origin, use))
      const review = flow.records.componentLicense(target)
      const canReview = !!(needsLicenseReview(origin) || review) && !restrictedUses.includes('self')
      const attachedTerms = Object.keys(notices).filter(path => {
        const text = notices[path].trim()
        return /(?:^|\/)(licen[sc]e|copying)\b/i.test(path) && /\s/u.test(text) &&
          !Object.values(declarations).some(label => text === label.trim()) &&
          !/^(?:\S+ license|Apache(?: License)?[ -]2\.0|SPDX-License-Identifier:\s*.+)$/i.test(text)
      })
      return { target, sha256, origin, notices, declarations, attachedTerms, canReview, allowedUses, restrictedUses, review,
        files, adapted: files.some(file => file.adapted), adaptationRestricted: adaptationDenied(origin) || adaptationDenied(source.origin) }
    })
    return targets
  }
  const licensePath = '/api/customization/component-license'
  app.get(licensePath, async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const [first, ...additionalSources] = licenseTarget(req)
    if (!additionalSources.length) return first
    const allowed = first.allowedUses.filter(use => additionalSources.every(source => source.allowedUses.includes(use)))
    return { ...first, additionalSources, componentUses: allowed }
  })
  app.post<{ Body: Pick<LicenseReview, 'uses' | 'conditions' | 'adaptationUses'> & { target: string; basis?: string } }>(licensePath, {
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['target', 'uses'],
      properties: {
        target: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        basis: { type: 'string', minLength: 1 },
        conditions: { type: 'string', minLength: 1 },
        adaptationUses: { type: 'array', uniqueItems: true, items: { type: 'string', enum: ['self', 'project', 'public'] } },
        uses: { type: 'array', uniqueItems: true, items: { type: 'string', enum: componentUses } },
      },
    } },
  }, async (req, reply) => {
    const selected = licenseTarget(req).find(item => item.target === req.body.target)
    if (!selected) throw new RequestError(409, '组件或来源已变化，请重新核对。')
    const { target, notices, attachedTerms, restrictedUses, canReview, review: previous } = selected
    const { uses, adaptationUses = [] } = req.body
    if (!canReview || uses.some(use => restrictedUses.includes(use)) ||
        adaptationUses.some(use => !uses.includes(use) || selected.adaptationRestricted))
      throw new RequestError(409, '只能为许可待核实的组件补充依据，不能覆盖已知限制。')
    const covered = previous && uses.every(use => previous.uses.includes(use)) &&
      adaptationUses.every(use => previous.adaptationUses?.includes(use))
    // A reference to the frozen original is sufficient when actual terms
    // accompany the release. A listing label alone cannot supply evidence.
    const note = req.body.basis?.trim()
    const references = attachedTerms.map(path => path + ' SHA-256 ' + createHash('sha256').update(notices[path]).digest('hex'))
    const basis = covered && !note ? previous.basis : !uses.length ? note || '本人已停止使用该版本。' :
      [...references, note].filter(Boolean).join('\n')
    if ((req.body.basis !== undefined && !note) || !basis || researchSecret(basis) || (uses.length && !uses.includes('trial')))
      throw new RequestError(400, '请提供不含凭据的有效条款依据和允许的用途。禁止试用时用途应为空数组。')
    const conditions = req.body.conditions?.trim() ?? (uses.length ? previous?.conditions : undefined)
    if (req.body.conditions !== undefined && (!conditions || researchSecret(conditions)))
      throw new RequestError(400, '请提供不含凭据的许可附带条件。')
    const same = covered && previous.basis === basis && previous.uses.length === uses.length &&
      (previous.adaptationUses?.length ?? 0) === adaptationUses.length && previous.conditions === conditions
    const review = same ? previous : { basis, uses, at: Date.now(),
      ...(adaptationUses.length && { adaptationUses }), ...(conditions && { conditions }) }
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
      return { markdown: skill.markdown, files: skill.files, fileEncodings: skill.fileEncodings }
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
        originalPaths: { type: 'array', items: { type: 'string' }, uniqueItems: true },
        expectedCommit: { type: 'string', pattern: '^[a-f0-9]{40}$' },
        batch: { type: 'boolean' },
      },
    },
  }
  app.post<{ Body: ImportInput }>(root + '/inspect', { schema }, async (req) => {
    project(req)
    if (req.body.kind === 'github') requireToolNetwork()
    try {
      return await inspectSource(req.body, importsRoot(), checkedGit)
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
        if (entry.availability?.status === 'blocked') throw new RequestError(409, entry.availability.reasons.join(' '))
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
