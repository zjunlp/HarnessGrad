import type { ResearchCache, ResearchFinding, Run, Source, Work } from '../contract.ts'
import { currentActivity, withActivity } from './activity.ts'
import {
  canCallModelDestination,
  effectiveOutboundPolicy,
  isSnapshotArchived,
  outboundAuthorizedContext,
} from './controls.ts'
import { discoveryTools } from './discovery-tools.ts'
import type { discoveryTransport } from './discovery-http.ts'
import { type AgentTool, type runSession } from './planner.ts'
import { privateContent } from './planner-data.ts'
import { StaleEpochError, isStorageError, type Records } from './records.ts'
import { researchSession } from './research.ts'
import type { RunCatalog } from './run-catalog.ts'
import { searchStatus } from './search-config.ts'
import type { Request } from './trials.ts'

export type CleanResearchOptions = {
  run: Run
  records: Records
  catalog?: RunCatalog
  signal: AbortSignal
  request: Pick<Request, 'model' | 'signal' | 'onUsage' | 'onMetrics'> & { beforeSend?: () => void }
  session: typeof runSession
  transport?: typeof discoveryTransport
  log: (text: string) => void
  // Optional isolated target sinks (e.g. for Acceptance Agent's own workspace).
  // Defaults to syncing authorized public results back to `run`.
  targetSources?: Source[]
  targetFindings?: ResearchFinding[]
  targetEvidence?: NonNullable<Run['evidence']>
  idPrefix?: string
  ownerId?: string
  work?: Work
}

export type CleanResearchResult =
  | {
      ok: true
      blocked?: false
      reason?: undefined
      summary: string
      insufficientClues: boolean
      addedSources: { id?: string; title: string; url: string }[]
      addedEvidenceCount: number
      importedPlugins: {
        name?: string
        catalogId: string
        version: string
        source?: string
        license?: string
        trialOnly?: boolean
      }[]
    }
  | {
      ok: false
      blocked: boolean
      reason: string
      summary?: undefined
      insufficientClues?: undefined
      addedSources?: { id?: string; title: string; url: string }[]
      addedEvidenceCount?: number
      importedPlugins?: {
        name?: string
        catalogId: string
        version: string
        source?: string
        license?: string
        trialOnly?: boolean
      }[]
    }

// Plan Section 4.2 (Mixed Permissions):
// When a run contains restricted materials (`allowOutboundSearch: false`) alongside
// outbound-authorized goal/materials, the tainted session CANNOT send free-form
// keywords, URLs, repo names, or files to external search/discovery.
// Instead, it may invoke this zero-argument clean-session tool, which opens a fresh
// untainted session seeded EXCLUSIVELY from the outbound-authorized commission fields
// (never inheriting prior run sources, findings, evidence, researchCache, or project
// history), runs autonomous web research and optional plugin discovery/import under
// live revocation checks, and publishes only newly fetched public results back.
// Always invoke with an unwrapped `session` (never `plannerSession`) so `finish: 'finish_public_research'`
// runs cleanly without author/acceptance checkpoint wrapper collisions.
export async function runCleanOutboundResearch(options: CleanResearchOptions): Promise<CleanResearchResult> {
  const { run, records, catalog, signal, request, session, transport, log } = options
  if (signal.aborted) {
    return { ok: false, blocked: false, reason: '独立公开检索已取消。' }
  }
  const liveRun = records.get(run.id) ?? run
  if (isSnapshotArchived(liveRun)) {
    return {
      ok: false,
      blocked: true,
      reason: '该记录来自历史快照归档，已排除自动外发检索与模型调用。',
    }
  }
  const initialPolicy = effectiveOutboundPolicy(liveRun, records)
  const initialModelPerm = canCallModelDestination(request.model.baseUrl, initialPolicy)
  if (!initialModelPerm.allowed) {
    return { ok: false, blocked: true, reason: initialModelPerm.reason }
  }
  const authorized = outboundAuthorizedContext(liveRun, records)
  if (!authorized.allowed) {
    return { ok: false, blocked: true, reason: authorized.reason }
  }
  const allowHostedSearch = initialPolicy.hostedSearch && searchStatus().provider === 'native'

  const destSources = options.targetSources ?? (run.sources ??= [])
  const destFindings = options.targetFindings ?? (run.findings ??= [])
  const destEvidence = options.targetEvidence ?? (run.evidence ??= [])

  let blockedReason: string | undefined
  const checkCleanOutbound = (): { allowed: true } | { allowed: false; reason: string } => {
    if (blockedReason) return { allowed: false, reason: blockedReason }
    const fresh = records.get(run.id) ?? run
    if (isSnapshotArchived(fresh)) {
      blockedReason = '该记录来自历史快照归档，已排除自动外发检索与模型调用。'
      return { allowed: false, reason: blockedReason }
    }
    const ctx = outboundAuthorizedContext(fresh, records)
    if (!ctx.allowed) blockedReason = ctx.reason
    else {
      // Check all clues already in this context (commission fields, cases, and authorized messages),
      // even if other groups are still allowed.
      const currentCases = new Map(ctx.cases.map((c) => [c.id, c]))
      const currentMessages = new Map(ctx.messages.map((m) => [m.id, m]))
      const changed =
        (['goal', 'dailyRequest', 'reference', 'trial'] as const).some(
          (key) => authorized[key] !== undefined && authorized[key] !== ctx[key],
        ) ||
        authorized.cases.some((c) => {
          const now = currentCases.get(c.id)
          return now?.groupId !== c.groupId || now.prompt !== c.prompt
        }) ||
        authorized.messages.some((m) => {
          const now = currentMessages.get(m.id)
          return !now || now.text !== m.text || now.sequence !== m.sequence
        })
      if (changed) blockedReason = '本次检索使用的材料、消息线索或授权已变更，请按当前授权重新发起检索。'
    }
    if (blockedReason) return { allowed: false, reason: blockedReason }
    return { allowed: true }
  }

  // Fresh, empty per-session state: NEVER share tainted run.researchCache, run.sources,
  // run.findings, or run.evidence into the clean outbound session.
  const cleanCache: ResearchCache = { owner: options.ownerId ?? run.id }
  const cleanSources: Source[] = []
  const cleanFindings: ResearchFinding[] = []
  const cleanEvidence: NonNullable<Run['evidence']> = []
  const addedSources: Source[] = []
  const addedFindings: ResearchFinding[] = []
  const addedEvidence: NonNullable<Run['evidence']> = []
  const addedSearches: NonNullable<Run['pluginSearches']> = {}
  let addedEvidenceCount = 0

  const research = researchSession({
    actor: 'planner',
    runId: options.ownerId ?? run.id,
    ...(options.idPrefix && { idPrefix: options.idPrefix }),
    cache: cleanCache,
    sources: cleanSources,
    findings: cleanFindings,
    evidence: cleanEvidence,
    signal,
    checkOutbound: checkCleanOutbound,
    onActivity: log,
    onSource(src) {
      if (!checkCleanOutbound().allowed) return
      cleanSources.push(src)
      const exists = src.id
        ? destSources.some((existing) => existing.id === src.id)
        : destSources.some((existing) => !existing.id && existing.url === src.url && existing.excerpt === src.excerpt)
      if (!exists) {
        destSources.push(src)
        addedSources.push(src)
      }
      log('独立公开检索已保存资料 ' + src.title)
    },
    onFinding(entry) {
      if (!checkCleanOutbound().allowed) return
      cleanFindings.push(entry)
      destFindings.push(entry)
      addedFindings.push(entry)
    },
    onEvidence(entry) {
      if (!checkCleanOutbound().allowed) return
      cleanEvidence.push(entry)
      destEvidence.push(entry)
      addedEvidence.push(entry)
      addedEvidenceCount++
    },
  })

  // Minimal clean Run view for discoveryTools: NEVER spread `...run` (which would leak
  // restricted materials, prior attempts, comparisons, conversation, or history).
  const allowedGroupIds = new Set(
    (liveRun.materialGroups ?? [])
      .filter((g) => g.purpose === 'development' && g.revokedAt === undefined && g.allowOutboundSearch)
      .map((g) => g.id),
  )
  const cleanRunView: Run = {
    id: run.id,
    projectId: run.projectId ?? run.id,
    title: authorized.goal ?? '',
    goal: authorized.goal ?? '',
    goalAllowOutboundSearch: Boolean(authorized.goal),
    ...(authorized.dailyRequest && { dailyRequest: authorized.dailyRequest }),
    ...(authorized.reference && { reference: authorized.reference }),
    ...(authorized.trial && { trial: authorized.trial }),
    stage: run.stage,
    mode: run.mode ?? 'offline',
    harness: run.harness ?? catalog?.harness ?? 'codex',
    planner: run.planner ?? '',
    actor: run.actor ?? '',
    harnessVersion: run.harnessVersion ?? '',
    activities: [],
    createdAt: run.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    materialGroups: (liveRun.materialGroups ?? []).filter((g) => allowedGroupIds.has(g.id)),
    developmentCases: (liveRun.developmentCases ?? []).filter((entry) => allowedGroupIds.has(entry.groupId)),
    outboundPolicy: liveRun.outboundPolicy,
    discoveries: [],
    pluginSearches: {},
  }

  const importedPlugins: NonNullable<Run['discoveries']> = []
  const discovery = catalog
    ? discoveryTools({
        run: cleanRunView,
        records,
        catalog,
        signal,
        apiKey: request.model.apiKey,
        transport,
        checkOutbound: checkCleanOutbound,
        includeHistory: false,
      }).map((tool): AgentTool => ({
        ...tool,
        async execute(args) {
          const perm = checkCleanOutbound()
          if (!perm.allowed) return { error: perm.reason, blocked: true }
          const value = await tool.execute(args)
          const post = checkCleanOutbound()
          if (!post.allowed) return { error: post.reason, blocked: true }
          if (cleanRunView.discoveries?.length) {
            const target = (run.discoveries ??= [])
            for (const entry of cleanRunView.discoveries) {
              if (!target.some((x) => x.catalogId === entry.catalogId)) {
                target.push(entry)
                importedPlugins.push(entry)
              }
            }
          }
          if (cleanRunView.pluginSearches) {
            const target = (run.pluginSearches ??= {})
            for (const [provider, counts] of Object.entries(cleanRunView.pluginSearches)) {
              if (!counts) continue
              const key = provider as keyof NonNullable<Run['pluginSearches']>
              for (const sink of [target, addedSearches]) {
                const prev = sink[key]
                sink[key] = prev
                  ? {
                      searches: prev.searches + counts.searches,
                      withResults: prev.withResults + counts.withResults,
                      failures: prev.failures + counts.failures,
                    }
                  : { ...counts }
              }
            }
            cleanRunView.pluginSearches = {}
          }
          return value
        },
      }))
    : []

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
      if (typeof args.summary !== 'string' || !args.summary.trim() || privateContent(args.summary, request.model.apiKey)) {
        return { error: '请提供不含凭据的非空摘要。' }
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
    const fresh = records.get(run.id) ?? run
    if (isSnapshotArchived(fresh)) {
      blockedReason = '该记录来自历史快照归档，已排除自动外发检索与模型调用。'
      throw new Error(blockedReason)
    }
    const livePolicy = effectiveOutboundPolicy(fresh, records)
    const modelPerm = canCallModelDestination(request.model.baseUrl, livePolicy)
    if (!modelPerm.allowed) {
      blockedReason = modelPerm.reason
      throw new Error(modelPerm.reason)
    }
    if (allowHostedSearch && !livePolicy.hostedSearch) {
      blockedReason = '当前外发策略已停用供应商托管搜索，已停止独立公开检索。'
      throw new Error(blockedReason)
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

  const persistAdditions = () => {
    if (
      !addedSources.length &&
      !addedFindings.length &&
      !addedEvidence.length &&
      !importedPlugins.length &&
      !Object.keys(addedSearches).length
    )
      return
    if (!records.get(run.id)) return
    const mutateOptions =
      run.executionEpoch !== undefined ? { expectedEpoch: run.executionEpoch } : undefined
    try {
      records.mutateRun(
        run.id,
        (latest) => {
          let changed = false
          if (!options.targetSources && addedSources.length) {
            const target = (latest.sources ??= [])
            for (const src of addedSources) {
              const exists = src.id
                ? target.some((x) => x.id === src.id)
                : target.some((x) => !x.id && x.url === src.url && x.excerpt === src.excerpt)
              if (!exists) {
                target.push(src)
                changed = true
              }
            }
          }
          if (!options.targetFindings && addedFindings.length) {
            const target = (latest.findings ??= [])
            for (const entry of addedFindings) {
              if (!target.some((x) => x.id === entry.id)) {
                target.push(entry)
                changed = true
              }
            }
          }
          if (!options.targetEvidence && addedEvidence.length) {
            const target = (latest.evidence ??= [])
            for (const entry of addedEvidence) {
              if (!target.some((x) => x.id === entry.id)) {
                target.push(entry)
                changed = true
              }
            }
          }
          if (importedPlugins.length) {
            const target = (latest.discoveries ??= [])
            for (const entry of importedPlugins) {
              if (!target.some((x) => x.catalogId === entry.catalogId)) {
                target.push(entry)
                changed = true
              }
            }
          }
          if (Object.keys(addedSearches).length) {
            const target = (latest.pluginSearches ??= {})
            for (const [provider, counts] of Object.entries(addedSearches)) {
              if (!counts) continue
              const key = provider as keyof NonNullable<Run['pluginSearches']>
              const prev = target[key]
              target[key] = prev
                ? {
                    searches: prev.searches + counts.searches,
                    withResults: prev.withResults + counts.withResults,
                    failures: prev.failures + counts.failures,
                  }
                : { ...counts }
              changed = true
            }
          }
          return { result: undefined, persist: changed }
        },
        mutateOptions,
      )
    } catch (error) {
      if (error instanceof StaleEpochError || isStorageError(error)) throw error
      // Non-throwing only when the run is not yet persisted in records or is a transient test fixture.
    }
  }

  const formatImported = () =>
    importedPlugins.map((d) => ({
      name: d.name,
      catalogId: d.catalogId,
      version: d.version,
      source: d.source,
      license: d.license,
      ...(d.trialOnly && { trialOnly: true }),
    }))

  const activityWork: Work = options.work ?? currentActivity()?.work ?? 'planner'
  let fatalError: unknown
  log('正在启动独立的无受限材料公开检索会话，仅依据获准联网的目标、公开材料与获准消息线索搜索资料和专业插件。')
  try {
    await withActivity({ work: activityWork }, () =>
      session({
        model: request.model,
        signal,
        onUsage: request.onUsage,
        onMetrics: request.onMetrics,
        beforeSend,
        hostedSearch: allowHostedSearch,
        instructions: [
          '你是一个独立的公开联网研究与插件发现会话。你只能看到本次委托中获准用于联网的目标、公开材料和明确获准联网的用户消息线索，完全不接触内部受限材料、历史记录或已有研究缓存。',
          catalog
            ? '请自主判断是否需要联网搜索公开资料（search_public_web / search_web / download_source / read_source）或发现、核对并导入公开专业插件（search_plugins / inspect_plugin / import_plugin）。'
            : '请自主判断是否需要联网搜索公开资料与文献（search_public_web / search_web / download_source / read_source）。',
          '获取到的公开资料和导入的组件会自动保存到当前运行供内部使用。如果公开线索不足，请如实说明缺口，不要编造。完成后调用 finish_public_research。',
        ].join('\n'),
        context: {
          authorizedForOutbound: {
            ...(authorized.goal && { goal: authorized.goal }),
            ...(authorized.dailyRequest && { dailyRequest: authorized.dailyRequest }),
            ...(authorized.reference && { reference: authorized.reference }),
            ...(authorized.trial && { trial: authorized.trial }),
            ...(authorized.cases.length && { cases: authorized.cases }),
            ...(authorized.messages.length && { messages: authorized.messages }),
          },
        },
        finish: 'finish_public_research',
        isDone: () => done,
        tools: [...research.tools, ...discovery, finishTool],
      }),
    )
  } catch (error) {
    if (error instanceof StaleEpochError || isStorageError(error)) {
      fatalError = error
      throw error
    }
    const reason =
      blockedReason ??
      (signal.aborted
        ? '独立公开检索已取消。'
        : error instanceof Error
          ? error.message
          : '独立公开检索未完成。')
    return {
      ok: false,
      blocked: Boolean(blockedReason),
      reason,
      addedSources: addedSources.map((s) => ({ id: s.id, title: s.title, url: s.url })),
      addedEvidenceCount,
      importedPlugins: formatImported(),
    }
  } finally {
    await research.close()
    if (!fatalError) persistAdditions()
  }

  const finalCheck = checkCleanOutbound()
  if (!finalCheck.allowed || blockedReason) {
    return {
      ok: false,
      blocked: true,
      reason: blockedReason ?? (!finalCheck.allowed ? finalCheck.reason : '外发权限已撤回。'),
      addedSources: addedSources.map((s) => ({ id: s.id, title: s.title, url: s.url })),
      addedEvidenceCount,
      importedPlugins: formatImported(),
    }
  }

  if (!done) {
    return {
      ok: false,
      blocked: false,
      reason: '独立公开检索未提交结论。',
      addedSources: addedSources.map((s) => ({ id: s.id, title: s.title, url: s.url })),
      addedEvidenceCount,
      importedPlugins: formatImported(),
    }
  }

  return {
    ok: true,
    summary,
    insufficientClues,
    addedSources: addedSources.map((s) => ({ id: s.id, title: s.title, url: s.url })),
    addedEvidenceCount,
    importedPlugins: formatImported(),
  }
}

export function cleanResearchTool(options: CleanResearchOptions): AgentTool | undefined {
  const liveRun = options.records.get(options.run.id) ?? options.run
  if (isSnapshotArchived(liveRun)) return undefined
  return {
    name: 'run_public_research',
    description:
      '启动一个完全隔离的干净会话，仅凭本次委托中获准联网的目标、公开材料与明确获准联网的用户消息线索自主完成联网检索与下载公开来源' +
      (options.catalog ? '并搜索/导入专业插件' : '') +
      '，结果供内部使用。受限会话或运行中新增受限材料、新增联网线索后均可直接调用；此工具不接受来自当前会话的任何关键词、网址、仓库名或文件参数。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    async execute() {
      return runCleanOutboundResearch(options)
    },
  }
}
