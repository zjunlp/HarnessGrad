import { isDeepStrictEqual } from 'node:util'
import type { ResearchCache, Run, Source, Work } from '../contract.ts'
import { currentActivity, withActivity } from './activity.ts'
import {
  canCallModelDestination,
  checkSessionOutboundSearch,
  effectiveOutboundPolicy,
  hostedSearchPermitted,
  isLoopbackUrl,
  isSnapshotArchived,
  outboundAuthorizedContext,
} from './controls.ts'
import { agentSources, discoveryTools, recordSearch, saveDiscovery } from './discovery-tools.ts'
import { originalTool, scopedOriginals } from './original-tool.ts'
import type { discoveryTransport } from './discovery-http.ts'
import { type AgentTool, type runSession, SessionSubmissionError } from './planner.ts'
import { nativeActivity } from './native-events.ts'
import { privateContent } from './planner-data.ts'
import { confirmed, refused } from './tool-operations.ts'
import { StaleEpochError, isStorageError, type Records } from './records.ts'
import { researchSession } from './research.ts'
import { attachmentFiles, attachmentOffset, attachmentPage } from './research-workspace.ts'
import type { RunCatalog } from './run-catalog.ts'
import { ifFilesAvailable } from './run-files.ts'
import { selectedFile, selectedText } from './search-inputs.ts'
import { searchSelection } from './search-config.ts'
import { modelSearchStatus, nativeSearchAvailable, researchGuidance, withOutboundPermission } from './research-access.ts'
import { researchSecret } from './research-privacy.ts'
import type { Request } from './trials.ts'

type Workspace = Pick<Run, 'sources' | 'findings' | 'evidence'>

export type CleanResearchOptions = {
  run: Run
  records: Records
  catalog?: RunCatalog
  signal: AbortSignal
  request: Pick<Request, 'model' | 'signal' | 'onUsage' | 'onMetrics'> & { beforeSend?: () => void }
  session: typeof runSession
  transport?: typeof discoveryTransport
  log: (text: string) => void
  // Keep acceptance originals, evidence and findings in the same private workspace.
  workspace?: Required<Workspace>
  idPrefix?: string
  ownerId?: string
  work?: Work
}

type ResearchAdditions = {
  addedSources: { id?: string; title: string; url: string }[]
  addedEvidenceCount: number
  addedFindingIds: string[]
  importedPlugins: {
    name?: string
    catalogId: string
    version: string
    source?: string
    license?: string
    licensePending?: boolean
    trialOnly?: boolean
  }[]
}

export type CleanResearchResult =
  | (ResearchAdditions & {
      ok: true
      blocked?: false
      reason?: undefined
      summary: string
      insufficientClues: boolean
    })
  | (Partial<ResearchAdditions> & {
      ok: false
      blocked: boolean
      reason: string
      summary?: undefined
      insufficientClues?: undefined
    })

// A delegated session is seeded directly from submitted material. It never
// inherits caller-written queries, tool results, project memory or a cache.
function researchGrant(live: Run, records: Records, model: Request['model'], policy = effectiveOutboundPolicy(live, records)) {
  const access = canCallModelDestination(model.baseUrl, policy)
  const destination = { remoteModel: !isLoopbackUrl(model.baseUrl) }
  if (!access.allowed) return access
  const authorized = outboundAuthorizedContext(live, records, process.env, destination)
  if (!authorized.allowed) return authorized
  const hosted = policy.hostedSearch && nativeSearchAvailable(modelSearchStatus(model)) &&
    isDeepStrictEqual(authorized, outboundAuthorizedContext(live, records, process.env,
      { ...destination, hostedSearch: true }))
  return { allowed: true as const, authorized, hosted, destination }
}

function researchChannels(records: Records, hosted: boolean, plugins: boolean) {
  const search = searchSelection().config
  const providers = plugins && typeof records.discoverySettings === 'function' ? agentSources(records).enabled : []
  return [
    ...(hosted ? ['模型原生搜索'] : []),
    ...(search ? ['通用网页搜索 ' + search.label] : []),
    'Crossref 公开文献', '按地址下载原件',
    ...(providers.length ? ['插件发现与导入 ' + providers.join(', ')] : []),
  ]
}

export function researchScope(run: Run, records: Records, model: Request['model']): NonNullable<Run['researchScope']> {
  const policy = effectiveOutboundPolicy(run, records)
  if (!policy.toolNetwork || policy.research === false) return { mode: 'off', clues: [], channels: [] }
  const grant = researchGrant(run, records, model, policy)
  if (!grant.allowed) return { mode: 'unavailable', clues: [], channels: [], reason: grant.reason }
  const direct = checkSessionOutboundSearch(run, records)
  const { authorized: clues } = grant
  const fields = (item: { expected?: string; scoring?: unknown; service?: unknown; prompt?: string },
    groupId = 'development-inputs', caseId?: string) => {
    const inputs = run.materialGroups?.find(group => group.id === groupId)?.searchInputs
    const label = (field: string, name: string) => {
      const range = inputs?.find(entry => entry.caseId === caseId && entry.field === field)?.range
      return range ? name + '（选段 ' + range.join('–') + '）' : name
    }
    return [
      ...(!caseId && clues.dailyRequest ? [label('dailyRequest', '日常请求')] : []),
      ...(!caseId && clues.reference ? [label('reference', '参考资料')] : []),
      ...((caseId ? item.prompt : clues.trial) ? [label('trial', '范例题面')] : []),
      ...(item.expected ? [label('expected', '预期答案')] : []), ...(item.scoring ? ['判据'] : []),
      ...(item.service ? ['模拟服务'] : []),
    ]
  }
  return {
    mode: direct.allowed ? 'direct' : 'isolated',
    clues: [
      ...(clues.goal ? ['目标'] : []), ...fields(clues),
      ...clues.cases.flatMap(item => fields(item, item.groupId, item.id).map(field =>
        item.groupId + '/' + item.id + ' ' + field)),
      ...(clues.attachments ?? []).map(file => [file.groupId, file.caseId, file.name].filter(Boolean).join('/') +
        (file.output ? '（参考答案）' : '') + (file.range ? '（选段）' : '')),
      ...clues.messages.map(message => '消息 ' + (message.sequence ?? message.id)),
    ],
    channels: researchChannels(records, grant.hosted && (!direct.allowed || hostedSearchPermitted(run, records)), true),
    ...(!direct.allowed && { reason: direct.reason }),
  }
}

function original(target: Workspace, source: Source) {
  const existing = target.sources?.find(item => item.id === source.id)
  if (!existing || existing.url !== source.url || existing.sha256 !== source.sha256 ||
      (existing.textSha256 && source.textSha256 && existing.textSha256 !== source.textSha256))
    throw new Error('已保存的原件或正文与本次阅读记录不匹配。')
  return existing
}

export async function runCleanOutboundResearch(options: CleanResearchOptions): Promise<CleanResearchResult> {
  const { run, records, catalog, signal, request, session, transport, log } = options
  if (signal.aborted) {
    return { ok: false, blocked: false, reason: '独立公开检索已取消。' }
  }
  const saved = records.get(run.id)
  const liveRun = saved ?? run
  if (isSnapshotArchived(liveRun)) {
    return refused({
      ok: false,
      blocked: true,
      reason: '该记录来自历史快照归档，已排除自动外发检索与模型调用。',
    } as const, 'research', ['archive'])
  }
  const grant = researchGrant(liveRun, records, request.model)
  if (!grant.allowed) return refused({ ok: false, blocked: true, reason: grant.reason } as const, 'research', ['permission'])
  const { authorized, hosted: allowHostedSearch, destination } = grant

  // Commit each authorized tool result once, then mirror that delta in the
  // worker's run. Activity logs and checkpoints can now save it at any time.
  const expectedEpoch = run.executionEpoch ?? saved?.executionEpoch
  let persistenceError: unknown
  function publish<T>(update: (target: Run) => T) {
    if (persistenceError) throw persistenceError
    if (saved) {
      try {
        records.mutateRun(run.id, latest => {
          update(latest)
          return { result: undefined }
        }, { expectedEpoch })
      } catch (error) {
        // Background jobs can convert a thrown tool error into a job status.
        persistenceError = error
        throw error
      }
    }
    return update(run)
  }

  function retain<T>(update: (target: Workspace) => T) {
    return options.workspace ? update(options.workspace) : publish(update)
  }

  let blockedReason: string | undefined
  const checkCleanOutbound = (): { allowed: true } | { allowed: false; reason: string } => {
    if (persistenceError) throw persistenceError
    if (blockedReason) return { allowed: false, reason: blockedReason }
    const fresh = records.get(run.id) ?? run
    if (isSnapshotArchived(fresh)) {
      blockedReason = '该记录来自历史快照归档，已排除自动外发检索与模型调用。'
      return { allowed: false, reason: blockedReason }
    }
    const policy = effectiveOutboundPolicy(fresh, records)
    const model = canCallModelDestination(request.model.baseUrl, policy)
    if (!model.allowed) blockedReason = model.reason
    if (allowHostedSearch && !policy.hostedSearch)
      blockedReason = '当前外发策略已停用供应商托管搜索，已停止独立公开检索。'
    if (blockedReason) return { allowed: false, reason: blockedReason }
    const ctx = outboundAuthorizedContext(fresh, records, process.env, { ...destination, hostedSearch: allowHostedSearch })
    if (!ctx.allowed) blockedReason = ctx.reason
    else {
      // Check all clues already in this context (commission fields, cases, and authorized messages),
      // even if other groups are still allowed.
      const currentCases = new Map(ctx.cases.map((c) => [JSON.stringify([c.groupId, c.id]), c]))
      const currentMessages = new Map(ctx.messages.map((m) => [m.id, m]))
      const changed =
        (['goal', 'dailyRequest', 'reference', 'trial', 'expected', 'scoring', 'service'] as const).some(
          (key) => authorized[key] !== undefined && !isDeepStrictEqual(authorized[key], ctx[key]),
        ) ||
        authorized.cases.some((c) => {
          const now = currentCases.get(JSON.stringify([c.groupId, c.id]))
          return !isDeepStrictEqual(now, c)
        }) ||
        authorized.attachments?.some(file => !ctx.attachments?.some(now => isDeepStrictEqual(file, now))) ||
        authorized.messages.some((m) => {
          const now = currentMessages.get(m.id)
          return !now || now.text !== m.text || now.sequence !== m.sequence
        })
      if (changed) blockedReason = '本次检索使用的材料、消息线索或授权已变更，请按当前授权重新发起检索。'
    }
    if (blockedReason) return { allowed: false, reason: blockedReason }
    return { allowed: true }
  }

  // Use the same file IDs as the caller's workspace. Restrict the original
  // inputs before mounting files, including any added since this session opened.
  const authorizedFiles = authorized.attachments ?? []
  const runId = options.ownerId ?? run.id
  const sensitive = (value: unknown) => privateContent(value, request.model.apiKey) || researchSecret(value)
  const readAttachments = () => {
    if (!authorizedFiles.length || !checkCleanOutbound().allowed) return []
    const live = records.get(run.id) ?? run
    const submitted = records.requirements(live)
    return authorizedFiles.flatMap(({ groupId, caseId, name, encoding, output, range }) => {
      const task = caseId === undefined ? submitted?.fileTask
        : submitted?.materialGroups?.find(g => g.id === groupId)?.cases?.find(c => c.id === caseId)?.fileTask ??
          live.developmentCases?.find(entry => entry.groupId === groupId && entry.id === caseId)?.case.fileTask
      const raw = ifFilesAvailable(() => selectedFile(task, { field: output ? 'output' : 'input', file: name }))
      const content = raw === undefined ? undefined : selectedText(raw, range)
      if (typeof content !== 'string' || sensitive(content) ||
          (encoding === 'base64' && sensitive(Buffer.from(content, 'base64').toString('utf8').replaceAll('\0', '')))) return []
      return [{ source: { groupId, caseId }, task: { inputs: { [name]: content }, encodings: task?.encodings }, output, range }]
    })
  }
  const attachments = Array.from(attachmentFiles(runId, readAttachments(), options.idPrefix), ({ inline: _, ...file }) => file)
  const clues: AgentTool[] = attachments.length ? [{
    name: 'read_search_attachment',
    operationKey: ({ id }) => id,
    description: '从 authorizedForOutbound.attachments 选择获准的原件或片段提取公开线索。文本沿 nextOffset 继续，二进制用同一编号交给 analyze_python 的 fileIds。不得上传文件或把正文整体交给检索商。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: { id: { type: 'string', minLength: 1 }, offset: attachmentOffset },
    },
    async execute({ id, offset }) {
      signal.throwIfAborted()
      const permission = checkCleanOutbound()
      if (!permission.allowed) return refused({ error: permission.reason, blocked: true }, 'attachment', ['permission'])
      const attachment = attachments.find(file => file.id === id)
      if (!attachment) return refused({ error: '请使用附件列表中的编号。' }, 'attachment', ['id'])
      const file = research.files([id])?.[0]
      if (!file) return refused({ error: '原始附件已不可读取。' }, 'attachment', ['source'])
      return confirmed({ ...attachment, ...attachmentPage(file, offset) })
    },
  }] : []

  // Fresh, empty per-session state: NEVER share tainted run.researchCache, run.sources,
  // run.findings, or run.evidence into the clean outbound session.
  const cleanCache: ResearchCache = { owner: options.ownerId ?? run.id }
  const cleanSources: Source[] = []
  const addedSources: ResearchAdditions['addedSources'] = []
  const addedFindingIds: string[] = []
  let addedEvidenceCount = 0

  const importedPlugins: NonNullable<Run['discoveries']> = []
  const localSources = new Map<string, import('./import-contract.ts').ComponentOriginals>()
  const originals = catalog && scopedOriginals(catalog, run, id =>
    checkCleanOutbound().allowed ? localSources.get(id) : undefined)
  const research = researchSession({
    records,
    originalReader: originals,
    delegatedBy: options.work === 'review' || options.work === 'acceptance' ? 'reviewer' : 'planner',
    runId,
    readAttachments,
    readMaterials: () => checkCleanOutbound().allowed ? { reference: authorized.reference, trial: authorized.trial } : {},
    materialRanges: liveRun.materialGroups?.find(group => group.id === 'development-inputs')?.searchInputs,
    canUseInputs: files => checkCleanOutbound().allowed && files.every(source =>
      (!source.caseId && source.groupId === 'development-inputs' && !!(authorized.reference || authorized.trial)) ||
      authorizedFiles.some(
      file => file.groupId === source.groupId && file.caseId === source.caseId)),
    ...(options.idPrefix && { idPrefix: options.idPrefix }),
    cache: cleanCache,
    sources: cleanSources,
    signal,
    checkOutbound: checkCleanOutbound,
    onActivity: log,
    onSource(src) {
      if (!checkCleanOutbound().allowed) return
      const added = retain(target => {
        const sources = target.sources ??= []
        if (sources.some(item => src.id ? item.id === src.id :
          !item.id && item.url === src.url && item.excerpt === src.excerpt)) return false
        // Subsequent changes must pass their own grant check.
        sources.push(structuredClone(src))
        return true
      })
      if (added) addedSources.push({ id: src.id, title: src.title, url: src.url })
      log('独立公开检索已保存资料 ' + src.title)
    },
    onProjection(source) {
      if (!checkCleanOutbound().allowed) return
      retain(target => {
        const file = original(target, source)
        if (file.textSha256) return
        file.textSha256 = source.textSha256
        file.charset = source.charset
        file.extraction = source.extraction
      })
    },
    onFinding(entry) {
      if (!checkCleanOutbound().allowed) return
      retain(target => (target.findings ??= []).push(entry))
      addedFindingIds.push(entry.id)
      if (options.workspace) log('已保存验收研究判断。')
    },
    onEvidence(entry) {
      if (!checkCleanOutbound().allowed) return
      retain(target => {
        // The host's actual read range and the citation must be visible in
        // the same snapshot. Keep independent reads by other agents intact.
        if (entry.kind === 'passage') {
          const source = cleanSources.find(s => s.id === entry.sourceId)
          const read = source?.passages?.find(p => p.offset === entry.offset && p.length === entry.length && p.excerpt === entry.excerpt)
          if (!source || !read) throw new Error('未找到所选资料的原始阅读记录。')
          const passages = original(target, source).passages ??= []
          if (!passages.some(p => p.offset === read.offset && p.length === read.length)) passages.push({ ...read })
        }
        const evidence = target.evidence ??= []
        evidence.push(entry)
      })
      addedEvidenceCount++
      if (options.workspace) log('已记录验收研究依据。')
    },
  })

  const discovery = catalog ? discoveryTools({
    runId: run.id,
    knownImports: () => run.discoveries,
    localSources,
    records,
    catalog,
    signal,
    apiKey: request.model.apiKey,
    transport,
    checkOutbound: checkCleanOutbound,
    publish({ search, discoveries }) {
      publish(target => {
        if (search) recordSearch(target, search)
        for (const entry of discoveries) {
          saveDiscovery(target.discoveries ??= [], entry)
          if (target === run) saveDiscovery(importedPlugins, entry)
        }
      })
    },
  }) : []

  let summary = ''
  let insufficientClues = false
  let done = false
  const finishTool: AgentTool = {
    name: 'finish_public_research',
    description: '结束本次独立公开检索，向内部研发汇总获取到的公开资料、专业插件或公开线索缺口。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: {
        summary: { type: 'string', minLength: 1 },
        insufficientClues: { type: 'boolean', description: '公开线索不足以确定合适资料或插件时设为 true。' },
      },
    },
    async execute(args) {
      if (typeof args.summary !== 'string' || !args.summary.trim() || sensitive(args.summary)) {
        return refused({ error: '请提供不含凭据的非空摘要。' }, 'research', ['summary'])
      }
      summary = args.summary.trim()
      insufficientClues = args.insufficientClues === true
      done = true
      return { saved: true }
    },
  }

  const beforeSend = () => {
    if (signal.aborted) {
      throw signal.reason ?? new Error('独立公开检索已取消。')
    }
    const perm = checkCleanOutbound()
    if (!perm.allowed) throw new Error(perm.reason)
    try {
      request.beforeSend?.()
    } catch (error) {
      blockedReason = error instanceof Error ? error.message : '当前授权已变更，已停止独立公开检索。'
      throw error
    }
  }

  const formatImported = () =>
    importedPlugins.map((d) => ({
      name: d.name,
      catalogId: d.catalogId,
      version: d.version,
      source: d.source,
      license: d.license,
      ...(d.licensePending && { licensePending: true }),
      ...(d.trialOnly && { trialOnly: true }),
    }))

  const activityWork: Work = options.work ?? currentActivity()?.work ?? 'planner'
  let failure: string | undefined
  let submissionRejected = false
  log('正在启动独立的无受限材料公开检索会话，仅依据获准联网的目标、公开材料与获准消息线索搜索资料和专业插件。')
  try {
    const tools = [...research.tools, ...discovery,
      ...(originals && discovery.length ? [originalTool(originals, request.model.apiKey)] : []), ...clues, finishTool]
    await withActivity({ work: activityWork }, () =>
      withOutboundPermission(records, checkCleanOutbound, signal, active => session({
        model: request.model,
        signal: active,
        onUsage: request.onUsage,
        onMetrics: request.onMetrics,
        beforeSend,
        hostedSearch: allowHostedSearch,
        onNativeSearch: event => log('独立检索会话 ' + nativeActivity(event)),
        instructions: [
          '你是一个独立的公开联网研究与插件发现会话。你只能看到本次委托中获准用于联网的目标、公开材料和明确获准联网的用户消息线索，完全不接触内部受限材料、历史记录或已有研究缓存。',
          researchGuidance(tools, modelSearchStatus(request.model), allowHostedSearch),
          ...(clues.length ? ['可用 read_search_attachment 查阅所选附件。可按授权检索原文中的技术表达式，不上传整个文件。'] : []),
          '获取到的公开资料和导入的组件会自动保存到当前运行供内部使用。如果公开线索不足，请如实说明缺口，不要编造。完成后调用 finish_public_research。',
        ].join('\n'),
        context: {
          authorizedForOutbound: {
            ...(authorized.goal && { goal: authorized.goal }),
            ...(authorized.dailyRequest && { dailyRequest: authorized.dailyRequest }),
            ...(authorized.reference !== undefined && { reference: authorized.reference }),
            ...(authorized.trial && { trial: authorized.trial }),
            ...(authorized.expected !== undefined && { expected: authorized.expected }),
            ...(authorized.scoring !== undefined && { scoring: authorized.scoring }),
            ...(authorized.service !== undefined && { service: authorized.service }),
            ...(authorized.cases.length && { cases: authorized.cases }),
            ...(authorized.messages.length && { messages: authorized.messages }),
            ...(attachments.length && { attachments }),
          },
        },
        finish: 'finish_public_research',
        isDone: () => done,
        tools,
      })),
    )
  } catch (error) {
    if (error instanceof StaleEpochError || isStorageError(error)) throw error
    // Pi has explicitly ended this session without an accepted submission.
    // A provider interruption or an ambiguous tool effect offers no such proof.
    submissionRejected = error instanceof SessionSubmissionError
    failure =
      blockedReason ??
      (signal.aborted
        ? '独立公开检索已取消。'
        : error instanceof Error && error.message
          ? error.message
          : '独立公开检索未完成。请先核对已保存的资料和组件。')
  } finally {
    await research.close()
    if (persistenceError) throw persistenceError
  }

  // Only after close have the last background tasks settled. These additions
  // remain usable even when the session submitted no final summary.
  const additions = {
    addedSources: addedSources.filter(s => !sensitive(s)),
    addedEvidenceCount,
    addedFindingIds,
    importedPlugins: formatImported().filter(d => !sensitive(d)),
  }
  if (failure) {
    const reason = sensitive(failure) ? '独立检索的错误信息中发现疑似凭据，请核对已保存结果。' : failure
    const result = { ok: false, blocked: Boolean(blockedReason), reason, ...additions } as const
    return submissionRejected ? confirmed(result) : result
  }
  const finalCheck = checkCleanOutbound()
  if (!finalCheck.allowed || blockedReason) {
    return confirmed({
      ok: false,
      blocked: true,
      reason: blockedReason ?? (!finalCheck.allowed ? finalCheck.reason : '外发权限已撤回。'),
      ...additions,
    } as const)
  }

  if (!done) {
    return confirmed({ ok: false, blocked: false, reason: '独立公开检索未提交结论。', ...additions } as const)
  }

  return { ok: true, summary, insufficientClues, ...additions }
}

export function cleanResearchTool(options: CleanResearchOptions): AgentTool | undefined {
  const liveRun = options.records.get(options.run.id) ?? options.run
  const policy = effectiveOutboundPolicy(liveRun, options.records)
  if (isSnapshotArchived(liveRun) || !policy.toolNetwork || policy.research === false ||
      !canCallModelDestination(options.request.model.baseUrl, policy).allowed) return undefined
  const grant = researchGrant(liveRun, options.records, options.request.model, policy)
  const routes = researchChannels(options.records, grant.allowed && grant.hosted, !!options.catalog)
  return {
    name: 'run_public_research',
    description:
      '由独立会话从获准的目标、材料（含输入附件）和消息自行提取公开线索。' +
      (grant.allowed ? '当前可请求' + routes.join('、') + '。' : grant.reason) +
      '按调用时的授权重新核实。不接受调用方提供的关键词、网址、仓库名或文件。结果供内部查阅。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    async execute(args) {
      if (Object.keys(args ?? {}).length) return refused({ error: '此工具不接收任何参数。只可从已授权的原件提取线索。' }, 'research', ['arguments'])
      return runCleanOutboundResearch(options)
    },
  }
}
