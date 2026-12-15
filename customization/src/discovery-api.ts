import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { Discovery, defaults, publicError, validateSettings, type DiscoveryContext } from './discovery.ts'
import { discoveryTransport, manualSkillNet } from './discovery-http.ts'
import type { DiscoverySettings, Provider } from './discovery-contract.ts'
import type { ImportInput } from './registry-contract.ts'
import { RequestError, type Workflow } from './workflow.ts'
import type { Registry } from './registry-store.ts'

const root = '/api/customization/discovery'
export function registerDiscovery(
  app: FastifyInstance,
  flow: Workflow,
  registry: () => Registry,
  project: (req: FastifyRequest) => string | undefined,
  transport = discoveryTransport,
) {
  const settings = () => ({
    ...(flow.records.discoverySettings() ?? defaults()),
    ...(manualSkillNet() && { manualSkillNet: true }),
  })
  let session = new Discovery()
  async function perform<T>(reply: FastifyReply, task: (ctx: DiscoveryContext) => Promise<T>) {
    const client = new AbortController()
    const cancel = () => client.abort()
    reply.raw.once('close', cancel)
    const budget = flow.runtime.timeoutMs
    const signal = budget ? AbortSignal.any([client.signal, AbortSignal.timeout(budget)]) : client.signal
    try {
      return await task({ signal, io: transport(signal), settings })
    } catch (error) {
      if (error instanceof RequestError) throw error
      throw new RequestError(
        signal.aborted ? 408 : 400,
        signal.aborted ? '插件请求已中止或超时。' : publicError(error),
      )
    } finally {
      reply.raw.off('close', cancel)
    }
  }

  app.get(root + '/settings', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store')
    return settings()
  })
  app.post<{ Body: DiscoverySettings }>(root + '/settings', async (req, reply) =>
    perform(reply, async () => {
      const updated = validateSettings(req.body)
      flow.records.saveDiscoverySettings(updated)
      session = new Discovery()
      return settings()
    }),
  )
  app.post<{ Body: { query: string; providers?: Provider[] } }>(root + '/search', async (req, reply) =>
    perform(reply, (ctx) => session.search(ctx, req.body?.query, req.body?.providers)),
  )
  app.post<{ Body: { id: string } }>(root + '/inspect', async (req, reply) =>
    perform(reply, (ctx) => session.inspect(ctx, req.body?.id)),
  )
  app.post<{ Body: { inspectionId: string; subdirs: string[]; scope?: ImportInput['scope'] } }>(
    root + '/import',
    async (req, reply) =>
      perform(reply, async (ctx) => {
        const projectId = project(req)
        const { scope = 'private', inspectionId, subdirs } = req.body ?? {}
        if (!['private', 'project'].includes(scope) || (scope === 'project' && !projectId))
          throw new RequestError(400, '请选择私人草稿或已打开的项目。')
        if (!Array.isArray(subdirs)) throw new RequestError(400, '请选择要导入的组件。')
        const { input, items } = await session.load(ctx, inspectionId, subdirs)
        const created = registry().draft({ ...input, scope }, items, projectId)
        return { projectId, entries: registry().list(projectId), created }
      }),
  )
}
