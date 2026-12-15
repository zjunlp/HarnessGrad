import { variantFields } from './contrast.ts'
import Fastify from 'fastify'
import { terminal } from './records.ts'
import { RequestError, type Workflow } from './workflow.ts'
import type { Run, StartRequest } from '../contract.ts'

import { registerSettings } from './settings-api.ts'
import type { Settings } from './settings.ts'
import { registerRegistry } from './registry.ts'
import { registerKnowledge } from './knowledge.ts'
import { searchSkills } from './catalog.ts'
import { openResearchFile } from './research.ts'
import { researchFindings } from './research-findings.ts'

const files = { type: 'object', additionalProperties: { type: 'string' } }
const fileTask = {
  type: 'object',
  required: ['inputs', 'outputs'],
  additionalProperties: false,
  properties: {
    inputs: files,
    outputs: files,
    encodings: { type: 'object', additionalProperties: { enum: ['base64'] } },
    evaluators: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['kind'],
        additionalProperties: false,
        properties: {
          kind: { enum: ['text', 'csv', 'json', 'bytes'] },
          key: { type: 'string', minLength: 1 },
          absoluteTolerance: { type: 'number', minimum: 0 },
          relativeTolerance: { type: 'number', minimum: 0 },
        },
      },
    },
  },
}
const acceptanceCase = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  anyOf: [{ required: ['expected'] }, { required: ['fileTask'] }],
  properties: {
    fileTask,
    prompt: { type: 'string' },
    expected: { type: 'string' },
    exact: { type: 'boolean' },
  },
}

type ById = { Params: { id: string } }

// The service keeps drafts, research files and raw tool receipts for recovery.
// Report links can only point to material already available on the run.
// Never forward a tool response, private file or reviewer workspace ID.
function researchLinks(kind: string, detail: string | undefined, visible: Set<string>) {
  if (!detail || (kind !== 'inspect_research' && kind !== 'inspect_citation')) return {}
  try {
    const data = JSON.parse(detail)
    const refs: unknown[] =
      kind === 'inspect_citation'
        ? [data.evidence?.id]
        : data.records.map((r: { evidenceId?: unknown }) => r.evidenceId)
    const ids = refs.filter((id): id is string => typeof id === 'string' && visible.has(id))
    return ids.length ? { sourceEvidenceIds: [...new Set(ids)] } : {}
  } catch {
    return {}
  }
}

// Console receives progress until the evaluator releases its report.
function acceptanceReport(space: Run['acceptance'], stage: Run['stage'], visible: Set<string>) {
  if (!space) return
  const { id, candidate, startedAt, updatedAt, status, conditions, proofs, cases } = space
  const header = { id, candidate, startedAt, updatedAt, status }
  if (status !== 'completed' || (stage !== 'ready' && stage !== 'unchanged')) {
    return {
      ...header,
      ...(stage === 'waiting' && status === 'waiting' && { question: space.question }),
      conditions: [],
      proofs: [],
      cases: [],
      progress: {
        reviewed: conditions.filter((item) => item.reason).length,
        conditions: conditions.length,
        cases: cases.length,
        proofs: proofs.length,
        lastKind: proofs.at(-1)?.kind,
      },
    }
  }
  return {
    ...header,
    summary: space.summary,
    deferred: space.deferred,
    conditions,
    proofs: proofs.map(({ id, at, kind, summary, status, conditionIds, comparison, detail }) => ({
      ...researchLinks(kind, detail, visible),
      id,
      at,
      kind,
      summary,
      status,
      conditionIds,
      comparison,
    })),
    cases: cases.map(({ id, purpose, conditionIds, comparison }) => ({
      id,
      purpose,
      conditionIds,
      comparison,
    })),
  }
}

function snapshot(run: Run) {
  const visible = new Set(
    run.evidence?.filter((e) => e.kind === 'passage' || e.kind === 'document').map((e) => e.id),
  )
  return {
    ...run,
    acceptance: acceptanceReport(run.acceptance, run.stage, visible),
    rounds: run.rounds?.map((round) => ({
      ...round,
      acceptance: acceptanceReport(round.acceptance, run.stage, visible),
    })),
  }
}

export function api(flow: Workflow, settings?: Settings) {
  const app = Fastify({
    // The launcher checkpoints work before closing this local API.
    forceCloseConnections: true,
    logger: false,
    // Console's default JSON budget, with room for a base64-encoded upload.
    bodyLimit: Math.max(1024 * 1024, 2 * Number(process.env.HG_CUSTOMIZATION_IMPORT_BYTES || 1024 * 1024)),
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  })
  const root = '/api/customization'
  const records = flow.records
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof RequestError) return reply.code(err.statusCode).send({ message: err.message })
    if (err && typeof err === 'object' && 'statusCode' in err && Number(err.statusCode) < 500)
      return reply.code(Number(err.statusCode)).send({ message: '请检查定制需求和试用输入' })
    return reply.code(500).send({ message: '无法处理请求，请检查定制服务状态' })
  })
  if (settings) registerSettings(app, flow, settings)
  registerRegistry(app, flow)
  registerKnowledge(app, flow)
  app.get<{ Querystring: { runId?: string; includeHistory?: string } }>(root + '/status', async (req) => {
    const id = req.query.runId
    if (id !== undefined && typeof id !== 'string') throw new RequestError(400, '运行编号无效')
    const run = id !== undefined ? get(id) : undefined
    const { status } = flow.runtime
    const search = settings && status.search ? settings.nativeProbe.apply(status.search) : status.search
    return {
      ...status,
      search,
      timeoutMs: flow.runtime.timeoutMs,
      catalog: searchSkills('', run?.projectId ?? run?.id, {
        includeHistory: req.query.includeHistory === '1',
      }),
    }
  })
  app.get(root + '/runs', async () => records.list())
  app.get<{ Params: { operationId: string } }>(root + '/operations/:operationId', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const id = records.operationRunId(req.params.operationId)
    if (!id) throw new RequestError(404, '未找到该请求对应的运行')
    return { id }
  })
  app.post<{ Body: StartRequest }>(
    root + '/runs',
    {
      schema: {
        body: {
          type: 'object',
          required: ['goal'],
          additionalProperties: false,
          properties: {
            operationId: { type: 'string', format: 'uuid' },
            policy: { enum: ['trial', 'specified', 'repair', 'independent'] },
            baselineId: { type: 'string', minLength: 1 },
            pruneUnusedTools: { type: 'boolean' },
            harness: { enum: ['codex', 'pi'] },
            fileTask,
            goal: { type: 'string' },
            reference: { type: 'string' },
            expected: { type: 'string' },
            exact: { type: 'boolean' },
            validation: acceptanceCase,
            additionalValidations: { type: 'array', items: acceptanceCase },
            harnessVersion: { type: 'string', minLength: 1 },
            variant: { type: 'object', additionalProperties: false, properties: variantFields },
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
      return reply.code(202).send(snapshot(run))
    },
  )
  function get(id: string) {
    const run = records.get(id)
    if (!run) throw new RequestError(404, '未找到本次定制')
    return run
  }
  const route = root + '/runs/:id'
  app.get<ById>(route, async (req) => snapshot(get(req.params.id)))
  app.post<ById & { Body: Required<Pick<StartRequest, 'variant'>> }>(
    route + '/preview-variant',
    {
      schema: {
        body: {
          type: 'object',
          required: ['variant'],
          additionalProperties: false,
          properties: { variant: { type: 'object', additionalProperties: false, properties: variantFields } },
        },
      },
    },
    async (req) => flow.previewVariant(get(req.params.id), req.body.variant),
  )
  app.post<ById>(route + '/activate', async (req) => {
    const run = get(req.params.id)
    const selected = records.select(run)
    if (!selected) throw new RequestError(409, '当前版本未完成，无法选用')
    return snapshot(selected)
  })
  app.post<ById>(route + '/pause', async (req) => snapshot(await flow.pause(req.params.id)))
  app.post<ById>(route + '/resume', async (req, reply) =>
    reply.code(202).send(snapshot(flow.resume(req.params.id))),
  )
  app.get<{ Params: { id: string; evidenceId: string } }>(
    route + '/passages/:evidenceId',
    async (req, reply) => {
      const run = get(req.params.id)
      const { evidenceId } = req.params
      // Resolve only a retained public passage. The client cannot choose a
      // filesystem path, a private workspace or an arbitrary byte range.
      const item = run.evidence?.find((e) => e.id === evidenceId)
      if (item?.kind !== 'passage') throw new RequestError(404, '未找到已保存的正文片段')
      const { inspect } = researchFindings({
        runId: run.id,
        sources: run.sources ?? [],
        evidence: [item],
        signal: req.signal,
      })
      const checked = await inspect(evidenceId)
      if (checked.status !== 'available' || !checked.text)
        throw new RequestError(404, '已保存的正文片段不可用')
      return reply.header('Cache-Control', 'no-store').send({ text: checked.text })
    },
  )
  app.get<{ Params: { id: string; sourceId: string } }>(route + '/sources/:sourceId', async (req, reply) => {
    const run = get(req.params.id)
    const src = run.sources?.find((item) => item.id === req.params.sourceId)
    if (!src?.filename) throw new RequestError(404, '未找到已下载的资料')
    const file = await openResearchFile(run.id, src).catch(() => {
      throw new RequestError(404, '资料文件不可用')
    })
    return reply
      .type('application/octet-stream')
      .header('X-Content-Type-Options', 'nosniff')
      .header(
        'Content-Disposition',
        "attachment; filename*=UTF-8''" + encodeURIComponent(src.filename).replaceAll("'", '%27'),
      )
      .send(file)
  })
  app.post<ById>(route + '/cancel', async (req) => snapshot(await flow.cancel(req.params.id)))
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
      res.write('data: ' + JSON.stringify(snapshot(run)) + '\n\n')
      if (terminal(run.stage)) res.end()
    }
    // Each subscription starts with the latest Console snapshot. No async gap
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
