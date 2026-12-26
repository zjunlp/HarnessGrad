import { createHash } from 'node:crypto'
import { registerWorkbench } from './workbench.ts'
import { registerTryouts } from './tryout.ts'
import { taskEnvironments } from './environments/catalog.ts'
import { serviceSchema } from './service-contract.ts'
import { publicTaskBrowserStatus } from './environments/task-browser.ts'
import { expandedArchive } from './delivery-export.ts'
import { deploymentProfiles } from './delivery-attempt.ts'
import { inspectZip } from './deploy.ts'
import { ACTOR_WIRES, HARNESSES } from './harness.ts'
import { variantFields } from './contrast.ts'
import Fastify from 'fastify'
import { isDeepStrictEqual } from 'node:util'
import { isStorageError, StorageUnavailableError, terminal } from './records.ts'
import { RequestError, type Workflow } from './workflow.ts'
import type { Activity, ManualRegrade, Run, StartRequest } from '../contract.ts'
import { priorGrade } from './evaluation/regrade.ts'

import { registerSettings } from './settings-api.ts'
import type { Settings } from './settings.ts'
import { registerRegistry } from './registry.ts'
import { registerKnowledge } from './knowledge.ts'
import { searchSkills } from './catalog.ts'
import { openResearchFile } from './research.ts'
import { researchFindings } from './research-findings.ts'
import { comparisonSnapshot, consoleSnapshot, deliverySnapshot as buildDeliverySnapshot } from './console-snapshot.ts'
import { canSelfDownload, effectiveOutboundPolicy } from './controls.ts'
import { readSharedOriginal, type SharedOriginalReadArgs } from './public-evidence.ts'
import { manifestResults } from './delivery-field.ts'
import { installedEvaluation } from './deployment-comparison.ts'
import { computeOperationPermissions, projectRunOpinions } from './opinions.ts'
import type { OpinionRevision, OutboundPolicy } from './material-groups.ts'
import { formats } from './store-schema.ts'

// The same strict plan parser validates requests from the HTTP API and Workflow callers.
const scoringSchema = { type: 'object' }
const files = { type: 'object', default: {}, additionalProperties: { type: 'string' } }
const fileTask = {
  type: 'object',
  required: ['inputs', 'outputs'],
  additionalProperties: false,
  properties: {
    actorView: { enum: ['daily', 'instructed'] },
    inputs: files,
    outputs: files,
    service: serviceSchema,
    environment: { type: 'string', pattern: '^[a-z][a-z0-9_-]*$' },
    environmentRequirement: { enum: ['integrity'] },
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
  // Delivery-only view of Records that omits isolated user_only verification records
  // so exported delivery reports and ZIP scope headers never leak user_only outcomes.
  const deliveryRecords = new Proxy(records, {
    get(target, prop) {
      if (prop === 'userVerificationReport') return () => undefined
      if (prop === 'userVerificationCases') return () => []
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const deliverySnapshot = (run: Run) => {
    const { userVerification: _uv, ...clean } = run
    return buildDeliverySnapshot(clean, flow.runtime, deliveryRecords)
  }
  const snapshot = (run: Run) => {
    const selected = records.projectSelection(run.projectId ?? run.id)
    const visible = { ...consoleSnapshot(run, flow.runtime, records), ...(selected && { projectSelection: selected }) }
    if (run.stage !== 'ready' && run.stage !== 'unchanged') return visible
    const selections = records.selectionReceipts(run.id)
    if (selections.length) visible.selectionReceipts = selections
    const manualRegrades = records.manualRegrades(run)
    return manualRegrades.length ? { ...visible, manualRegrades } : visible
  }
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof StorageUnavailableError || isStorageError(err)) {
      return reply.code(503).send({
        code: 'storage_unavailable',
        message: '存储暂不可用，运行状态无法确认；请恢复存储后核对实际执行状态与回执。',
      })
    }
    if (err instanceof RequestError) return reply.code(err.statusCode).send({ message: err.message })
    if (err && typeof err === 'object' && 'statusCode' in err && Number(err.statusCode) < 500)
      return reply.code(Number(err.statusCode)).send({ message: '请检查定制需求和试用输入' })
    return reply.code(500).send({ message: '无法处理请求，请检查定制服务状态' })
  })
  registerRegistry(app, flow)
  registerKnowledge(app, flow)
  app.get<{ Querystring: { runId?: string; includeHistory?: string } }>(root + '/status', async (req) => {
    const id = req.query.runId
    if (id !== undefined && typeof id !== 'string') throw new RequestError(400, '运行编号无效')
    const run = id !== undefined ? get(id) : undefined
    const { status } = flow.runtime
    const search = settings && status.search ? settings.nativeProbe.apply(status.search) : status.search
    const restoreState = records.restoreState()
    const storageErrors = flow.unconfirmedStorageErrors()
    return {
      ...status,
      ...(flow.engines.acceptanceSession && { fieldReview: true as const }),
      browser: publicTaskBrowserStatus(),
      environments: taskEnvironments(),
      search,
      outboundPolicy: effectiveOutboundPolicy(run, records),
      viewMeta: records.currentViewMeta(),
      formatVersion: formats.runs,
      ...(restoreState && { restoreState }),
      ...(storageErrors.length && { storageErrors }),
      timeoutMs: flow.runtime.timeoutMs,
      catalog: searchSkills('', run?.projectId ?? run?.id, {
        includeHistory: req.query.includeHistory === '1',
      }),
    }
  })
  const outboundPolicySchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      remoteModel: { type: 'boolean' },
      toolNetwork: { type: 'boolean' },
      hostedSearch: { type: 'boolean' },
    },
  }
  const materialGroupSchema = {
    type: 'object',
    required: ['id', 'purpose'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 1 },
      label: { type: 'string' },
      purpose: { enum: ['development', 'user_only'] },
      mandatory: { type: 'boolean' },
      allowOutboundSearch: { type: 'boolean' },
      allowDistribution: { type: 'boolean' },
      cases: { type: 'array', items: acceptanceCase },
    },
  }
  // Direct service-level outbound control: always available independently of settings write lock.
  app.post<{ Body: Partial<OutboundPolicy> & { allowWiden?: boolean } }>(
    root + '/controls/outbound',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...outboundPolicySchema.properties,
            allowWiden: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      const outboundPolicy = flow.restrictServiceOutbound(req.body)
      return { outboundPolicy, viewMeta: records.currentViewMeta() }
    },
  )
  app.get(root + '/runs', async (_req, reply) => {
    const viewMeta = records.currentViewMeta()
    reply.header('X-HarnessGrad-View-Source', viewMeta.source)
    reply.header('X-HarnessGrad-View-Seq', String(viewMeta.sequence))
    reply.header('X-HarnessGrad-Auth-Generation', String(viewMeta.authGeneration))
    return records.list()
  })
  app.get(root + '/operations', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { operations: flow.listOperations(), viewMeta: records.currentViewMeta() }
  })
  app.get<{ Params: { operationId: string } }>(root + '/operations/:operationId', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const active = flow.getOperation(req.params.operationId)
    const id = records.operationRunId(req.params.operationId) ?? active?.runId
    if (!id) throw new RequestError(404, '未找到该请求对应的运行')
    return active ? { id, operation: active } : { id }
  })
  app.post<{ Params: { operationId: string } }>(root + '/operations/:operationId/cancel', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const operation = await flow.cancelOperation(req.params.operationId)
    return { operation, viewMeta: records.currentViewMeta() }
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
            deliveryReview: { type: 'boolean' },
            goalAllowOutboundSearch: { type: 'boolean' },
            baselineId: { type: ['string', 'null'], minLength: 1 },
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
            validationPurpose: { enum: ['development', 'user_only'] },
            materialGroups: { type: 'array', items: materialGroupSchema },
            outboundPolicy: outboundPolicySchema,
            harnessVersion: { type: 'string', minLength: 1 },
            variant: { type: 'object', additionalProperties: false, properties: variantFields },
            omitSkill: { type: 'string', minLength: 1 },
            trial: { type: 'string' },
            dailyRequest: { type: 'string', minLength: 1 },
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
  const workbenches = registerWorkbench(app, flow, route, get)
  const tryouts = registerTryouts(app, flow, route + '/tryout', get)
  if (settings) registerSettings(app, flow, settings, {
    get busy() { return workbenches.busy || tryouts.busy },
  })
  app.get<ById>(route, async (req) => snapshot(get(req.params.id)))
  // Rebuild both the first response and any later replay from the same
  // sealed comparison and public receipt. No copied scripts or answer blobs.
  function regradeResponse(run: Run, manualRegrade: ManualRegrade) {
    const row = run.comparisons![manualRegrade.comparison - 1]!
    const { grading, originalVerdict, candidateVerdict, reason, at } = manualRegrade
    const revision = { ...priorGrade(row, reason), at, status: 'applied' as const, version: grading.version }
    const repetitions = row.repetitions?.map((rep, idx) => {
      const regradedRep = manualRegrade.repetitions?.find((item) => item.repeat === idx + 1)
      return regradedRep
        ? {
            ...rep,
            grading,
            ...(regradedRep.originalVerdict && { originalVerdict: regradedRep.originalVerdict }),
            ...(regradedRep.candidateVerdict && { candidateVerdict: regradedRep.candidateVerdict }),
          }
        : rep
    })
    const report = comparisonSnapshot(
      {
        ...row,
        grading,
        originalVerdict,
        candidateVerdict,
        ...(repetitions && { repetitions }),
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
      const run = get(req.params.id)
      const receipt = await flow.regrade(run, req.body)
      return regradeResponse(run, receipt)
    },
  )
  app.get<{ Params: { id: string; operationId: string } }>(
    route + '/regrade-scoped/:operationId',
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      const run = get(req.params.id)
      const receipt = flow.scopedRegradeReceipt(run, req.params.operationId)
      if (!receipt) throw new RequestError(404, '未找到该次范围重判请求。')
      return { ...receipt, run: snapshot(run) }
    },
  )
  app.post<
    ById & {
      Body: {
        operationId?: string
        comparisons: number[]
        reason: string
        scoring: import('./evaluation/types.ts').ScoringPlan
      }
    }
  >(
    route + '/regrade-scoped',
    {
      schema: {
        body: {
          type: 'object',
          required: ['comparisons', 'reason', 'scoring'],
          additionalProperties: false,
          properties: {
            operationId: { type: 'string', format: 'uuid' },
            comparisons: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1 } },
            reason: { type: 'string', minLength: 1 },
            scoring: scoringSchema,
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      const run = get(req.params.id)
      const result = await flow.regradeScoped(run, req.body)
      return { ...result, run: snapshot(get(req.params.id)) }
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
  app.post<ById & { Body?: { bare?: boolean; expectedSelection?: string | null; expectedArchiveSha256?: string } }>(
    route + '/activate',
    async (req, reply) => {
      const run = get(req.params.id)
      // Both baseline and bare runs can be unchanged. Selecting a bare harness needs explicit confirmation.
      if (run.versionKind === 'bare' && req.body?.bare !== true)
        throw new RequestError(409, '本次候选为无插件的裸底座。确认选用请通过命令行 select 编号 --bare。')
      if (run.versionKind !== 'bare' && req.body?.bare === true)
        throw new RequestError(409, '该运行没有选定裸底座候选。')
      const selected = records.selectChecked(run, {
        expectedSelection: req.body?.expectedSelection,
        expectedArchiveSha256: req.body?.expectedArchiveSha256,
      })
      if (!selected) throw new RequestError(409, '当前版本未完成，无法选用')
      if ('conflict' in selected) {
        return reply.code(409).send({
          message: selected.reason,
          conflict: true,
          currentSelection: selected.currentSelection,
          targetId: selected.targetId,
          ...(selected.targetArchiveSha256 && { targetArchiveSha256: selected.targetArchiveSha256 }),
          viewMeta: records.currentViewMeta(),
        })
      }
      return snapshot(selected)
    },
  )
  // Direct per-run controls: outbound tightening, material revocation,
  // explicit selective sharing of user_only verification cases, and publication block.
  app.post<
    ById & {
      Body:
        | { action: 'restrict_outbound'; outboundPolicy?: Partial<OutboundPolicy>; allowWiden?: boolean }
        | { action: 'revoke_material'; groupId?: string; reason?: string }
        | { action: 'share_user_cases'; caseIds?: string[]; includeResult?: boolean; note?: string }
        | { action: 'block_publication'; reason?: string }
    }
  >(
    route + '/controls',
    {
      schema: {
        body: {
          type: 'object',
          required: ['action'],
          additionalProperties: false,
          properties: {
            action: { enum: ['restrict_outbound', 'revoke_material', 'share_user_cases', 'block_publication'] },
            outboundPolicy: outboundPolicySchema,
            allowWiden: { type: 'boolean' },
            groupId: { type: 'string' },
            caseIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
            includeResult: { type: 'boolean' },
            reason: { type: 'string' },
            note: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      return snapshot(flow.updateRunControls(req.params.id, req.body))
    },
  )
  app.post<
    ById & {
      Body: {
        author: OpinionRevision['author']
        supersedes?: string
        rebuts?: string
        area?: OpinionRevision['area']
        target?: OpinionRevision['target']
        action?: OpinionRevision['action']
        condition?: string
        basis: string
        decision?: OpinionRevision['decision']
        evidenceRefs?: OpinionRevision['evidenceRefs']
        originalRefs?: OpinionRevision['originalRefs']
        limitations?: string[]
        trigger?: OpinionRevision['trigger']
      }
    }
  >(
    route + '/opinions',
    {
      schema: {
        body: {
          type: 'object',
          required: ['author', 'basis'],
          additionalProperties: false,
          properties: {
            author: { enum: ['planner', 'reviewer', 'user', 'service'] },
            supersedes: { type: 'string', minLength: 1 },
            rebuts: { type: 'string', minLength: 1 },
            area: { enum: ['batch', 'reuse', 'replacement', 'permission', 'selection', 'note'] },
            target: {
              type: 'object',
              required: ['kind'],
              additionalProperties: false,
              properties: {
                kind: { enum: ['candidate', 'baseline', 'comparison', 'run'] },
                candidate: { type: 'integer', minimum: 1 },
                side: { enum: ['candidate', 'original'] },
                sides: { type: 'array', minItems: 1, items: { enum: ['candidate', 'original'] } },
              },
            },
            action: { enum: ['trial', 'use', 'avoid', 'replace', 'retain', 'split', 'defer'] },
            condition: { type: 'string' },
            basis: { type: 'string', minLength: 1 },
            decision: { enum: ['adopt', 'keep', 'alternatives', 'no_selection', 'clarify'] },
            evidenceRefs: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  caseId: { type: 'string', minLength: 1 },
                  comparison: { type: 'integer', minimum: 1 },
                  side: { enum: ['original', 'candidate'] },
                  repeat: { type: 'integer', minimum: 1 },
                  executionId: { type: 'string', minLength: 1 },
                  sourceRunId: { type: 'string', minLength: 1 },
                  criteriaVersion: { type: 'string', minLength: 1 },
                  evaluationVersion: { type: 'string', minLength: 1 },
                  observation: { type: 'string' },
                },
              },
            },
            originalRefs: {
              type: 'array',
              items: {
                type: 'object',
                required: ['kind', 'id'],
                additionalProperties: false,
                properties: {
                  kind: { enum: ['case', 'plan', 'material', 'component', 'source', 'delivery', 'recomputation'] },
                  id: { type: 'string', minLength: 1 },
                  sourceRunId: { type: 'string', minLength: 1 },
                  label: { type: 'string' },
                },
              },
            },
            limitations: { type: 'array', items: { type: 'string' } },
            trigger: { enum: ['supplement', 'regrade', 'user_verification', 'manual_review', 'correction', 'rebuttal'] },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      const revision = flow.addOpinionRevision(req.params.id, req.body)
      return { revision, run: snapshot(get(req.params.id)) }
    },
  )
  const validSharedParts = new Set<NonNullable<SharedOriginalReadArgs['part']>>([
    'summary',
    'output',
    'baseline_output',
    'artifact',
    'baseline_artifact',
    'case',
    'verdict',
  ])
  app.get<{
    Params: { id: string; shareId: string }
    Querystring: { part?: string; path?: string; offset?: string; length?: string }
  }>(route + '/shared-materials/:shareId', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { part, path, offset: rawOffset, length: rawLength } = req.query
    if (
      part !== undefined &&
      (typeof part !== 'string' || !validSharedParts.has(part as NonNullable<SharedOriginalReadArgs['part']>))
    ) {
      throw new RequestError(
        400,
        'part 参数无效，仅支持 summary、output、baseline_output、artifact、baseline_artifact、case 或 verdict。',
      )
    }
    if (path !== undefined && typeof path !== 'string') {
      throw new RequestError(400, 'path 参数无效。')
    }
    let offset: number | undefined
    if (rawOffset !== undefined) {
      if (typeof rawOffset !== 'string' || !/^\d+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) {
        throw new RequestError(400, 'offset 参数必须为非负整数。')
      }
      offset = Number(rawOffset)
    }
    let length: number | undefined
    if (rawLength !== undefined) {
      if (
        typeof rawLength !== 'string' ||
        !/^\d+$/.test(rawLength) ||
        !Number.isSafeInteger(Number(rawLength)) ||
        Number(rawLength) < 1
      ) {
        throw new RequestError(400, 'length 参数必须为正整数。')
      }
      length = Number(rawLength)
    }
    const args: SharedOriginalReadArgs = {
      shareId: req.params.shareId,
      ...(part !== undefined && { part: part as NonNullable<SharedOriginalReadArgs['part']> }),
      ...(path !== undefined && { path }),
      ...(offset !== undefined && { offset }),
      ...(length !== undefined && { length }),
    }
    const res = readSharedOriginal(get(req.params.id), records, args, flow.runtime.planner.apiKey)
    if (!res.ok) throw new RequestError(res.statusCode, res.error)
    return { ...res.data, viewMeta: records.currentViewMeta() }
  })
  app.get<ById>(route + '/user-verification', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const run = get(req.params.id)
    const userCases = records.userVerificationCases(run.id)
    return {
      report: records.userVerificationReport(run.id) ?? null,
      caseCount: userCases.length,
      cases: userCases.map((entry) => ({
        id: entry.id,
        groupId: entry.groupId,
        index: entry.index,
        mandatory: entry.mandatory,
        prompt: entry.case.prompt,
      })),
      viewMeta: records.currentViewMeta(),
    }
  })
  app.post<ById>(route + '/user-verification', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const report = await flow.runUserVerification(req.params.id)
    return { report, run: snapshot(get(req.params.id)) }
  })
  app.post<ById & { Body: { operationId: string; text: string; allowOutboundSearch?: boolean; resolvesClarification?: boolean } }>(
    route + '/messages',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['operationId', 'text'],
          properties: {
            operationId: { type: 'string' },
            text: { type: 'string', minLength: 1 },
            allowOutboundSearch: { type: 'boolean' },
            resolvesClarification: { type: 'boolean' },
          },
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
  app.post<ById & { Body: Parameters<Workflow['verifyComponents']>[1] }>(
    route + '/delivery-checks',
    {
      schema: { body: {
        type: 'object', required: ['archiveSha256', 'probes'], additionalProperties: false,
        properties: {
          archiveSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          probes: { type: 'array', minItems: 1, items: { type: 'object' } },
        },
      } },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      return await flow.verifyComponents(get(req.params.id), req.body)
    },
  )
  app.get<ById & { Querystring: { format?: string } }>(route + '/download', async (req, reply) => {
    const run = get(req.params.id)
    const format = req.query.format ?? 'lightweight'
    const deliveryVisible = deliverySnapshot(run)
    const viewMeta = records.currentViewMeta()
    reply.header('X-HarnessGrad-View-Source', viewMeta.source)
    reply.header('X-HarnessGrad-View-Seq', String(viewMeta.sequence))
    reply.header('X-HarnessGrad-Auth-Generation', String(viewMeta.authGeneration))
    reply.header('X-HarnessGrad-Delivery-Format', format)
    const selfDownload = canSelfDownload(run, deliveryRecords)
    const operationPermissions = computeOperationPermissions(run, deliveryRecords)
    const opinionProjection = projectRunOpinions(run, deliveryRecords, flow.runtime, { reader: 'delivery' })
    const activeOpinions = opinionProjection.opinions
      .filter((op) => op.validity === 'valid' && (op.action || op.decision))
      .map((op) => ({
        id: op.id,
        author: op.author,
        purpose: op.purpose,
        ...(op.action && { action: op.action }),
        ...(op.decision && { decision: op.decision }),
        ...(op.condition && { condition: op.condition }),
      }))
    const mergedLimitations = [...new Set([...(deliveryVisible.limitations ?? []), ...opinionProjection.limitations])]
    const encodeScope = (limitations: string[], includeDetails = true) =>
      encodeURIComponent(
        JSON.stringify({
          decision: opinionProjection.decision ?? deliveryVisible.decision ?? null,
          restricted: !operationPermissions.selfDownload.allowed || Boolean(deliveryVisible.delivery?.supplementRestriction),
          ...(includeDetails && {
            operationPermissions: {
              isolatedUse: operationPermissions.isolatedUse.allowed,
              selfDownload: operationPermissions.selfDownload.allowed,
              reportDownload: operationPermissions.reportDownload.allowed,
              selectForProject: operationPermissions.selectForProject.allowed,
              shareProject: operationPermissions.shareProject.allowed,
              releasePublic: operationPermissions.releasePublic.allowed,
              regrade: operationPermissions.regrade.allowed,
            },
            ...(activeOpinions.length && { opinions: activeOpinions }),
          }),
          limitations,
        }),
      )
    // Keep the header small without silently dropping the tail of the report.
    const fullScope = encodeScope(mergedLimitations, true)
    const compactScope = fullScope.length <= 4096
      ? fullScope
      : encodeScope(['共有 ' + mergedLimitations.length + ' 条限制，请下载本版 JSON 交付报告查看完整内容。'], true)
    reply.header(
      'X-HarnessGrad-Scope',
      compactScope.length <= 4096
        ? compactScope
        : encodeScope(['共有 ' + mergedLimitations.length + ' 条限制，请下载本版 JSON 交付报告查看完整内容。'], false),
    )
    const report = run.delivery?.report
    if (format === 'report') {
      // Plan §6.3: Read-only delivery/assessment report is available for ALL completed runs
      // (ready AND unchanged, including bare, no-package, publicationBlocked, snapshot-archived),
      // carrying unified delivery-projected opinions (strictly excluding user_only) and live permissions.
      if (!operationPermissions.reportDownload.allowed) {
        throw new RequestError(409, operationPermissions.reportDownload.reason ?? '运行尚未结束，暂不能导出只读报告。')
      }
      const supplements = run.stage === 'ready' && run.delivery?.archiveSha256
        ? records.deliverySupplements(run.id, run.delivery.archiveSha256) : []
      const storedSummary = deliveryVisible.delivery?.assessment && 'checked' in deliveryVisible.delivery.assessment
        ? deliveryVisible.delivery.assessment : undefined
      let fieldResults: ReturnType<typeof manifestResults> | undefined
      if (storedSummary?.fieldResults) {
        try {
          fieldResults = manifestResults(
            storedSummary.fieldResults,
            storedSummary.decision,
            storedSummary.checked,
            storedSummary.passed,
          )
        } catch {
          // Keep report available even if stored summary cannot be projected.
        }
      }
      const evaluation = installedEvaluation(run, flow.runtime, undefined, deliveryRecords)
      const deliverySummary = deliveryVisible.delivery
        ? (() => {
            const { trial: _trial, trials: _trials, history: _history, ...meta } = deliveryVisible.delivery
            return meta
          })()
        : undefined
      const deliveryDisputes =
        deliveryVisible.acceptance && 'field' in deliveryVisible.acceptance
          ? deliveryVisible.acceptance.field?.report?.disputes
          : undefined
      const payload = JSON.stringify({
        ...(report && report),
        runId: run.id,
        stage: run.stage,
        ...(run.versionKind && { versionKind: run.versionKind }),
        ...(run.delivery?.archiveSha256 && { archiveSha256: run.delivery.archiveSha256 }),
        ...(deliverySummary && { delivery: deliverySummary }),
        decision: opinionProjection.decision ?? deliveryVisible.decision,
        opinions: opinionProjection.opinions,
        ...(opinionProjection.choices && { choices: opinionProjection.choices }),
        ...(deliveryDisputes?.length && { disputes: deliveryDisputes }),
        operationPermissions,
        ...(deliveryVisible.conclusion && { conclusion: deliveryVisible.conclusion }),
        ...(deliveryVisible.assessment && { assessment: deliveryVisible.assessment }),
        ...(storedSummary && { checked: storedSummary.checked, passed: storedSummary.passed }),
        ...(fieldResults && { fieldResults }),
        ...(evaluation && { evaluation }),
        limitations: mergedLimitations,
        ...(deliveryVisible.publicationBlocked && { publicationBlocked: deliveryVisible.publicationBlocked }),
        ...(deliveryVisible.restoreContinuity && { restoreContinuity: deliveryVisible.restoreContinuity }),
        ...(deliveryVisible.opinionRevisions?.length && { opinionRevisions: deliveryVisible.opinionRevisions }),
        ...(deliveryVisible.delivery?.trialLinks && { trialLinks: deliveryVisible.delivery.trialLinks }),
        ...(supplements.length && { supplements }),
        ...(deliveryVisible.delivery?.supplementRestriction && {
          supplementRestriction: deliveryVisible.delivery.supplementRestriction,
        }),
      })
      const reportSha256 = createHash('sha256').update(payload, 'utf8').digest('hex')
      return reply
        .type('application/json')
        .header('Content-Disposition', 'attachment; filename="delivery-report.json"')
        .header('X-HarnessGrad-SHA256', reportSha256)
        .header('Cache-Control', 'no-store')
        .send(payload)
    }
    if (format !== 'lightweight' && format !== 'environment' && format !== 'standalone')
      throw new RequestError(400, '未知交付形式。')
    if (!selfDownload.allowed) throw new RequestError(409, selfDownload.reason)
    if (deliveryVisible.delivery?.supplementRestriction) {
      throw new RequestError(409, deliveryVisible.delivery.supplementRestriction.reason)
    }
    const bytes = run.stage === 'ready' && records.archive(run.id)
    if (!bytes)
      throw new RequestError(
        409,
        run.stage === 'ready' ? '交付包缺失或摘要不符，请核对备份。' : '本次定制还没有通过重装检查的交付包',
      )
    reply.header('Cache-Control', 'no-store')
    if (format !== 'lightweight') {
      if (!report) throw new RequestError(409, '缺少交付报告，请重新验装。')
      try {
        const { skills, harness, harnessVersion, profiles } = inspectZip(bytes)
        if (!harness || !harnessVersion || harness !== report.target.harness ||
            harnessVersion !== report.target.version) throw new Error()
        const required = deploymentProfiles(run)
        if (required.size !== profiles.length || profiles.some(profile =>
          !required.has(profile.id) || run.taskEnvironments?.[profile.id] !== profile.digest)) throw new Error()
        const bin = flow.runtime.binaries?.[harness].get(harnessVersion)
        const result = expandedArchive(bytes, skills, report, format, bin)
        return reply.type('application/zip')
          .header('Content-Disposition', `attachment; filename="${run.skill!.name}-${format}.zip"`)
          .header('X-HarnessGrad-SHA256', result.sha256).send(Buffer.from(result.bytes))
      } catch {
        throw new RequestError(409, '该形式缺少兼容运行资源、授权或有效回执，请核对交付条件。')
      }
    }
    const archiveSha256 = run.delivery?.archiveSha256 ?? createHash('sha256').update(bytes).digest('hex')
    reply.header('X-HarnessGrad-SHA256', archiveSha256)
    return reply
      .type('application/zip')
      .header('Content-Disposition', `attachment; filename="${run.skill!.name}.zip"`)
      .send(bytes)
  })
  app.get<ById & { Querystring: { delta?: string; keepAlive?: string } }>(route + '/events', async (req, reply) => {
    const initial = get(req.params.id)
    const delta = req.query.delta === '1'
    const keepAlive = req.query.keepAlive === '1'
    const rawLastEventId = req.headers['last-event-id']
    const _resumedFromEventId =
      typeof rawLastEventId === 'string' && /^\d+$/.test(rawLastEventId.trim())
        ? Number(rawLastEventId.trim())
        : undefined
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' })
    let previous: Record<string, unknown> | undefined
    let lastActivitySeq = -1
    let sequence = 0
    const activitySeq = (item: Activity, index: number) => (typeof item.seq === 'number' ? item.seq : index)
    function send(frame: unknown, viewSeq?: number) {
      if (res.destroyed || res.writableEnded) return
      const eventId = viewSeq ?? records.currentViewMeta().sequence
      try {
        res.write(`id: ${eventId}\ndata: ${JSON.stringify(frame)}\n\n`)
      } catch {
        /* Ignore write failure on already-closed socket */
      }
    }
    function update(run: Run) {
      if (res.destroyed || res.writableEnded) return
      const visible = snapshot(run)
      const viewSeq = visible.viewMeta?.sequence
      if (!delta) send(visible, viewSeq)
      else {
        const { activities, ...fields } = visible
        const maxSeq = activities.length
          ? Math.max(...activities.map((item, idx) => activitySeq(item, idx)))
          : -1
        const hasDiscontinuity =
          maxSeq < lastActivitySeq ||
          (lastActivitySeq >= 0 &&
            activities.length > 0 &&
            !activities.some((item, idx) => activitySeq(item, idx) === lastActivitySeq))
        if (!previous || hasDiscontinuity) {
          send(visible, viewSeq)
          previous = structuredClone(
            Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
          )
          lastActivitySeq = maxSeq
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
          const appended = activities.filter((item, idx) => activitySeq(item, idx) > lastActivitySeq)
          if (appended.length || unset.length || Object.keys(changes).length) {
            const fromSeq = lastActivitySeq + 1
            const nextLastSeq = appended.length
              ? Math.max(lastActivitySeq, ...appended.map((item, idx) => activitySeq(item, fromSeq + idx)))
              : lastActivitySeq
            send(
              {
                kind: 'delta',
                id: visible.id,
                sequence: ++sequence,
                viewMeta: visible.viewMeta,
                from: fromSeq,
                activities: appended,
                changes,
                unset,
              },
              viewSeq,
            )
            lastActivitySeq = nextLastSeq
          }
        }
      }
      if (terminal(run.stage) && !keepAlive) res.end()
    }
    // Each subscription (including reconnects with Last-Event-ID) starts with a
    // fresh authoritative snapshot. No async gap between reading and subscribing.
    const release = records.watch(initial.id, update)
    const releaseAuth = records.watchAuth((meta, changedRunId) => {
      if (res.destroyed || res.writableEnded) return
      if (changedRunId && changedRunId !== initial.id) return
      // Reset delta baseline so the next run update emits a full authoritative snapshot.
      previous = undefined
      lastActivitySeq = -1
      sequence = 0
      send({ kind: 'auth_changed', id: initial.id, viewMeta: meta }, meta.sequence)
    })
    const heartbeat = setInterval(() => {
      if (res.destroyed || res.writableEnded) return
      try {
        res.write(': keep-alive\n\n')
      } catch {
        /* Ignore closed socket on keep-alive */
      }
    }, 15000)
    res.once('close', () => {
      clearInterval(heartbeat)
      release()
      releaseAuth()
    })
    update(initial)
  })
  return app
}
