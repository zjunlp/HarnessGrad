import Fastify from 'fastify'
import { terminal } from './records.ts'
import { RequestError, type Workflow } from './workflow.ts'
import type { Run, StartRequest } from '../contract.ts'

const acceptanceCase = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt', 'expected'],
  properties: {
    prompt: { type: 'string' },
    expected: { type: 'string' },
    exact: { type: 'boolean' },
  },
}

type ById = { Params: { id: string } }

export function api(flow: Workflow) {
  const app = Fastify({
    logger: false,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  })
  const root = '/api/preview'
  const records = flow.records
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof RequestError) return reply.code(err.statusCode).send({ message: err.message })
    if (err && typeof err === 'object' && 'statusCode' in err && Number(err.statusCode) < 500)
      return reply.code(Number(err.statusCode)).send({ message: '请检查定制需求和试用输入' })
    return reply.code(500).send({ message: '无法处理请求，请检查定制服务状态' })
  })
  app.get(root + '/status', async () => flow.runtime.status)
  app.get(root + '/runs', async () => records.list())
  app.post<{ Body: StartRequest }>(
    root + '/runs',
    {
      schema: {
        body: {
          type: 'object',
          required: ['goal'],
          additionalProperties: false,
          properties: {
            goal: { type: 'string' },
            reference: { type: 'string' },
            expected: { type: 'string' },
            exact: { type: 'boolean' },
            validation: acceptanceCase,
            additionalValidations: { type: 'array', items: acceptanceCase },
            codexVersion: { type: 'string', minLength: 1 },
            omitSkill: { type: 'string', minLength: 1 },
            trial: { type: 'string' },
            parentId: { type: 'string', minLength: 1 },
            reuseSkill: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const run = flow.start(req.body)
      return reply.code(202).send(run)
    },
  )
  function get(id: string) {
    const run = records.get(id)
    if (!run) throw new RequestError(404, '未找到本次定制')
    return run
  }
  const route = root + '/runs/:id'
  app.get<ById>(route, async (req) => get(req.params.id))
  app.post<ById>(route + '/activate', async (req) => {
    const run = get(req.params.id)
    const selected = records.select(run)
    if (!selected) throw new RequestError(409, '当前版本未完成，无法选用')
    return selected
  })
  app.post<ById>(route + '/cancel', async (req) => flow.cancel(req.params.id))
  app.get<ById>(route + '/download', async (req, reply) => {
    const run = get(req.params.id)
    const bytes = run.stage === 'ready' && records.archive(run.id)
    if (!bytes) throw new RequestError(409, '本次定制还没有通过重装检查的交付包')
    return reply
      .type('application/zip')
      .header('Content-Disposition', `attachment; filename="${run.skill!.name}.zip"`)
      .send(bytes)
  })
  app.get<ById>(route + '/events', async (req, reply) => {
    const initial = get(req.params.id)
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' })
    function update(run: Run) {
      if (res.destroyed || res.writableEnded) return
      res.write('data: ' + JSON.stringify(run) + '\n\n')
      if (terminal(run.stage)) res.end()
    }
    // Each subscription starts with the complete persisted snapshot. No async gap
    // between reading and subscribing, including after a browser reconnects.
    const release = records.watch(initial.id, update)
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15000)
    res.once('close', () => {
      clearInterval(heartbeat)
      release()
    })
    update(initial)
  })
  return app
}
