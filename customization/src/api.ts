import { taskEnvironments } from './environments/catalog.ts'
import { serviceSchema } from './service-contract.ts'
import { publicTaskBrowserStatus } from './environments/task-browser.ts'
import { expandedArchive } from './delivery-export.ts'
import { inspectZip } from './deploy.ts'
import { ACTOR_WIRES, HARNESSES } from './harness.ts'
import { variantFields } from './contrast.ts'
import Fastify from 'fastify'
import { isDeepStrictEqual } from 'node:util'
import { terminal } from './records.ts'
import { RequestError, type Workflow } from './workflow.ts'
import type { ManualRegrade, Run, StartRequest } from '../contract.ts'
import { priorGrade } from './evaluation/regrade.ts'

import { registerSettings } from './settings-api.ts'
import type { Settings } from './settings.ts'
import { registerRegistry } from './registry.ts'
import { registerKnowledge } from './knowledge.ts'
import { searchSkills } from './catalog.ts'
import { openResearchFile } from './research.ts'
import { researchFindings } from './research-findings.ts'
import { acceptanceCheck, comparisonSnapshot, consoleSnapshot } from './console-snapshot.ts'

// The same strict plan parser validates requests from the HTTP API and Workflow callers.
const scoringSchema = { type: 'object' }
const files = { type: 'object', default: {}, additionalProperties: { type: 'string' } }
const fileTask = {
  type: 'object',
  required: ['inputs', 'outputs'],
  additionalProperties: false,
  properties: {
    inputs: files,
    outputs: files,
    service: serviceSchema,
    environment: { type: 'string', pattern: '^[a-z][a-z0-9_-]*$' },
    deliverables: { type: 'array', items: { type: 'string' } },
    reply: { enum: ['required', 'optional', 'forbidden'] },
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
  anyOf: ['expected', 'fileTask', 'scoring', 'reuseScoring'].map((field) => ({ required: [field] })),
  properties: {
    fileTask,
    prompt: { type: 'string' },
    expected: { type: 'string' },
    exact: { type: 'boolean' },
    scoring: scoringSchema,
    reuseScoring: { type: 'boolean' },
  },
}

type ById = { Params: { id: string } }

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
  const snapshot = (run: Run) => {
    const visible = consoleSnapshot(run, flow.runtime)
    if (run.stage !== 'ready' && run.stage !== 'unchanged') return visible
    const manualRegrades = records.manualRegrades(run)
    return manualRegrades.length ? { ...visible, manualRegrades } : visible
  }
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
      browser: publicTaskBrowserStatus(),
      environments: taskEnvironments(),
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
            harness: { enum: HARNESSES },
            actorWireApi: { enum: ACTOR_WIRES },
            fileTask,
            goal: { type: 'string' },
            reference: { type: 'string' },
            expected: { type: 'string' },
            exact: { type: 'boolean' },
            scoring: scoringSchema,
            reuseScoring: { type: 'boolean' },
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
  // Rebuild both the first response and any later replay from the same
  // sealed comparison and public receipt. No copied scripts or answer blobs.
  function regradeResponse(run: Run, manualRegrade: ManualRegrade) {
    const row = run.comparisons![manualRegrade.comparison - 1]!
    const { grading, originalVerdict, candidateVerdict, reason, at } = manualRegrade
    const revision = { ...priorGrade(row, reason), at, status: 'applied' as const, version: grading.version }
    const report = comparisonSnapshot(
      {
        ...row,
        grading,
        originalVerdict,
        candidateVerdict,
        revisions: [...(row.revisions ?? []), revision],
      },
      true,
    )
    return { ...report, manualRegrade }
  }
  app.get<{ Params: { id: string; operationId: string } }>(
    route + '/regrade/:operationId',
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      const run = get(req.params.id)
      const receipt = flow.regradeReceipt(run, req.params.operationId)
      if (!receipt) throw new RequestError(404, '未找到该次复评请求。')
      return regradeResponse(run, receipt)
    },
  )
  app.post<ById & { Body: Parameters<Workflow['regrade']>[1] }>(
    route + '/regrade',
    {
      schema: {
        body: {
          type: 'object',
          required: ['comparison', 'reason', 'scoring'],
          additionalProperties: false,
          properties: {
            operationId: { type: 'string', format: 'uuid' },
            comparison: { type: 'integer', minimum: 1 },
            reason: { type: 'string', minLength: 1 },
            scoring: scoringSchema,
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      const client = new AbortController()
      const disconnect = () => client.abort()
      reply.raw.once('close', disconnect)
      try {
        const run = get(req.params.id)
        const receipt = await flow.regrade(run, req.body, client.signal)
        return regradeResponse(run, receipt)
      } finally {
        reply.raw.removeListener('close', disconnect)
      }
    },
  )
  app.get<{ Params: { id: string; round: string; proofId: string } }>(
    route + '/acceptance/:round/checks/:proofId',
    async (req, reply) => {
      const { id, round, proofId } = req.params
      const check = acceptanceCheck(get(id), round, proofId, flow.runtime)
      if (!check) throw new RequestError(404, '此项检查没有可展示的执行记录')
      return reply.header('Cache-Control', 'no-store').send(check)
    },
  )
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
  app.post<ById & { Body: { operationId: string; text: string } }>(
    route + '/messages',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['operationId', 'text'],
          properties: { operationId: { type: 'string' }, text: { type: 'string', minLength: 1 } },
        },
      },
    },
    async (req, reply) => reply.code(202).send(snapshot(flow.message(req.params.id, req.body))),
  )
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
  app.get<ById & { Querystring: { format?: string } }>(route + '/download', async (req, reply) => {
    const run = get(req.params.id)
    const format = req.query.format ?? 'lightweight'
    const report = run.delivery?.report
    if (format === 'report') {
      if (!report) throw new RequestError(409, '本次交付没有分项验证报告。')
      return reply.type('application/json').header('Content-Disposition', 'attachment; filename="delivery-report.json"')
        .header('Cache-Control', 'no-store').send(report)
    }
    if (format !== 'lightweight' && format !== 'environment' && format !== 'standalone')
      throw new RequestError(400, '未知交付形式。')
    const bytes = run.stage === 'ready' && records.archive(run.id)
    if (!bytes)
      throw new RequestError(
        409,
        run.stage === 'ready' ? '交付包缺失或摘要不符，请核对备份。' : '本次定制还没有通过重装检查的交付包',
      )
    if (format !== 'lightweight') {
      if (!report) throw new RequestError(409, '缺少交付报告，请重新验装。')
      try {
        const { skills, harness, harnessVersion } = inspectZip(bytes)
        if (!harness || !harnessVersion || harness !== report.target.harness ||
            harnessVersion !== report.target.version) throw new Error()
        const bin = flow.runtime.binaries?.[harness].get(harnessVersion)
        const result = expandedArchive(bytes, skills, report, format, bin)
        return reply.type('application/zip')
          .header('Content-Disposition', `attachment; filename="${run.skill!.name}-${format}.zip"`)
          .header('X-HarnessGrad-SHA256', result.sha256).send(Buffer.from(result.bytes))
      } catch {
        throw new RequestError(409, '该形式缺少兼容运行资源、授权或有效回执，请核对交付条件。')
      }
    }
    if (run.delivery?.archiveSha256) reply.header('X-HarnessGrad-SHA256', run.delivery.archiveSha256)
    return reply
      .type('application/zip')
      .header('Content-Disposition', `attachment; filename="${run.skill!.name}.zip"`)
      .send(bytes)
  })
  app.get<ById & { Querystring: { delta?: string } }>(route + '/events', async (req, reply) => {
    const initial = get(req.params.id)
    const delta = req.query.delta === '1'
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' })
    let previous: Record<string, unknown> | undefined
    let count = 0
    let sequence = 0
    function send(frame: unknown) {
      res.write('data: ' + JSON.stringify(frame) + '\n\n')
    }
    function update(run: Run) {
      if (res.destroyed || res.writableEnded) return
      const visible = snapshot(run)
      if (!delta) send(visible)
      else {
        const { activities, ...fields } = visible
        if (!previous || activities.length < count) {
          send(visible)
          previous = structuredClone(
            Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
          )
          count = activities.length
          sequence = 0
        } else {
          const changes: Record<string, unknown> = {}
          const unset: string[] = []
          for (const [key, value] of Object.entries(fields)) {
            if (value !== undefined && !isDeepStrictEqual(previous[key], value)) {
              changes[key] = value
              previous[key] = structuredClone(value)
            }
          }
          for (const key of Object.keys(previous)) {
            if (fields[key as keyof typeof fields] === undefined) {
              unset.push(key)
              delete previous[key]
            }
          }
          const appended = activities.slice(count)
          if (appended.length || unset.length || Object.keys(changes).length) {
            send({
              kind: 'delta',
              id: visible.id,
              sequence: ++sequence,
              from: count,
              activities: appended,
              changes,
              unset,
            })
            count = activities.length
          }
        }
      }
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
