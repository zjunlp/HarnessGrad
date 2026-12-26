import { createHash } from 'node:crypto'
import { registerDiscovery } from './discovery-api.ts'
import type { discoveryTransport } from './discovery-http.ts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { catalog, readSkill } from './catalog.ts'
import { isHarness } from './harness.ts'
import { supportsHarness } from './component-selection.ts'
import { exportSkill } from './delivery.ts'
import { canSelfDownload, canShareOrRelease, effectiveOutboundPolicy } from './controls.ts'
import {
  Registry,
  checkEntrySourcePermission,
  importsRoot,
  readPublished,
  registryCatalog,
  registryId,
} from './registry-store.ts'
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
  const list = (projectId?: string) => ({ projectId, entries: registry().list(projectId) })
  function get(key: string, projectId?: string) {
    const item = registry().get(key, projectId)
    if (!item) throw new RequestError(404, '没有找到该组件版本。')
    return item
  }
  function requireReady(entry: RegistryEntry) {
    if (entry.availability?.status !== 'ready')
      throw new RequestError(409, entry.availability?.reasons.join(' ') || '请先核验组件和运行依赖。')
  }
  function requireToolNetwork() {
    if (!effectiveOutboundPolicy(undefined, flow.records).toolNetwork) {
      throw new RequestError(403, '当前外发策略已停用联网检索与远程下载，无法访问远端索引或仓库。')
    }
  }
  const checkedGit: GitReader = async (path) => {
    requireToolNetwork()
    return (github ?? defaultGithub)(path)
  }
  function requireSourcePermission(
    entry: RegistryEntry,
    targetScope: 'private' | 'project' | 'public',
  ) {
    const gate = checkEntrySourcePermission(entry, flow.records, targetScope)
    if (!gate.allowed) throw new RequestError(409, gate.reason)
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
      if (run?.stage !== 'ready' || !run.restored || !(archive = flow.records.archive(run.id)))
        throw new RequestError(409, '请选择已通过重装检查的交付版本。')
      const targetScope = input.scope ?? 'private'
      const gate =
        targetScope === 'private'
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
      })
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
  app.get<ByKey>(byKey, async (req) => get(req.params.key, project(req)))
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
    app.post<ByKey & { Body: { reviewed?: boolean } }>(byKey + '/' + action, async (req) => {
      const projectId = project(req)
      const { entry } = get(req.params.key, projectId)
      if (action === 'publish' && req.body?.reviewed !== true)
        throw new RequestError(400, '请先审核完整内容、脚本和分发许可。')
      if (action === 'publish') {
        requireReady(entry)
        requireSourcePermission(entry, entry.scope === 'project' ? 'project' : 'private')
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
    requireSourcePermission(current.entry, current.entry.scope === 'project' ? 'project' : 'private')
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
    requireSourcePermission(entry, entry.scope === 'project' ? 'project' : 'private')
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
