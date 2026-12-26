import { failedInstallationChecks, packageRestriction } from './delivery-report.ts'
import type { Comparison, Run } from '../contract.ts'
import {
  defaultOutboundPolicy,
  type MaterialGroupPolicy,
  type OutboundPolicy,
} from './material-groups.ts'
import type { Records } from './records.ts'

export type AuthorityRestriction = {
  sourceRunId: string
  kind: 'publication_blocked' | 'revoked' | 'distribution_restricted'
  reason: string
  groupId?: string
}

export type AuthorityRecords = Partial<
  Pick<
    Records,
    'get' | 'serviceOutboundPolicy' | 'deliverySupplements' | 'archive' | 'userVerificationCases' | 'userVerificationReport'
  >
>

type AuthorityRun = Partial<
  Pick<
    Run,
    | 'id'
    | 'stage'
    | 'goal'
    | 'dailyRequest'
    | 'goalAllowOutboundSearch'
    | 'reference'
    | 'trial'
    | 'fileTask'
    | 'versionKind'
    | 'skills'
    | 'discoveries'
    | 'materialGroups'
    | 'developmentCases'
    | 'sharedUserMaterials'
    | 'comparisons'
    | 'conversation'
    | 'outboundPolicy'
    | 'publicationBlocked'
    | 'restoreContinuity'
    | 'packagedAt'
    | 'trialOnly'
    | 'sessionReadMaterials'
    | 'sessionOutboundTainted'
    | 'delivery'
  >
>

export type MaterialSourcePolicy = {
  sourceRunId: string
  groupId?: string
  usable: boolean
  revoked: boolean
  snapshotArchived: boolean
  allowOutboundSearch: boolean
  allowDistribution: boolean
  reason?: string
}

export function isSnapshotArchived(run?: Pick<Run, 'restoreContinuity'>): boolean {
  return Boolean(run?.restoreContinuity?.mode === 'snapshot' || run?.restoreContinuity?.archived)
}

export function isLoopbackUrl(raw?: string): boolean {
  if (!raw) return false
  const parsed = URL.parse(raw)
  return !!parsed && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
}

export function effectiveOutboundPolicy(
  run?: Pick<Run, 'outboundPolicy'>,
  records?: Partial<Pick<Records, 'serviceOutboundPolicy'>>,
  env: NodeJS.ProcessEnv = process.env,
): OutboundPolicy {
  const base = defaultOutboundPolicy(env)
  const service = records?.serviceOutboundPolicy?.()
  const commission = run?.outboundPolicy
  const combine = (a: boolean, b?: boolean, c?: boolean) => a && (b ?? true) && (c ?? true)
  return {
    remoteModel: combine(base.remoteModel, service?.remoteModel, commission?.remoteModel),
    toolNetwork: combine(base.toolNetwork, service?.toolNetwork, commission?.toolNetwork),
    hostedSearch: combine(base.hostedSearch, service?.hostedSearch, commission?.hostedSearch),
    updatedAt: Math.max(service?.updatedAt ?? 0, commission?.updatedAt ?? 0, base.updatedAt ?? 0) || Date.now(),
    updatedBy:
      service?.updatedAt && service.updatedAt >= (commission?.updatedAt ?? 0)
        ? service.updatedBy ?? 'user_control'
        : commission?.updatedBy ?? 'commission',
  }
}

export function canCallModelDestination(
  baseUrl: string | undefined,
  policy: OutboundPolicy,
): { allowed: true } | { allowed: false; reason: string } {
  if (!baseUrl || isLoopbackUrl(baseUrl)) return { allowed: true }
  if (!policy.remoteModel) {
    return { allowed: false, reason: '当前委托或直接控制已停止向远端模型外发请求。' }
  }
  return { allowed: true }
}

// Track controlled materials directly read by the active session monotonically.
// Deleting messages or switching candidates never loosens outbound taint (Plan §4.2).
export function recordSessionRead(
  run: Pick<Run, 'sessionReadMaterials' | 'sessionOutboundTainted'>,
  materialId: string,
  restrictedOutbound: boolean,
): void {
  const list = (run.sessionReadMaterials ??= [])
  if (!list.includes(materialId)) list.push(materialId)
  if (restrictedOutbound) run.sessionOutboundTainted = true
}

// Active shared materials that actually entered THIS run's development/packaging
// (excluding post-packaging shares meant for subsequent runs per Plan §5.3).
function activeIngestedSharedGroupIds(
  run?: Pick<Run, 'materialGroups' | 'developmentCases' | 'sharedUserMaterials' | 'packagedAt'>,
): Set<string> {
  const ids = new Set<string>()
  if (!run) return ids
  const packagedAt = run.packagedAt
  const isPostPackagingShare = (sharedAt?: number, flag?: boolean) =>
    Boolean(flag || (packagedAt !== undefined && sharedAt !== undefined && sharedAt > packagedAt))
  for (const item of run.sharedUserMaterials ?? []) {
    if (!isPostPackagingShare(item.sharedAt, item.sharedAfterPackaging)) ids.add(item.groupId)
  }
  for (const item of run.developmentCases ?? []) {
    const shared = item.sharedFromUserVerification
    if (shared && !isPostPackagingShare(shared.sharedAt)) ids.add(item.groupId)
  }
  return ids
}

export function didSessionReadGroup(
  run: Pick<Run, 'materialGroups' | 'developmentCases' | 'sharedUserMaterials' | 'packagedAt' | 'sessionReadMaterials'> | undefined,
  groupId: string,
): boolean {
  if (!run) return false
  if (run.sessionReadMaterials?.length) {
    return run.sessionReadMaterials.includes(groupId)
  }
  const group = run.materialGroups?.find((g) => g.id === groupId)
  if (!group) return false
  if (group.purpose === 'development') return true
  return activeIngestedSharedGroupIds(run).has(groupId)
}

export function isGroupRevoked(run: Pick<Run, 'materialGroups'> | undefined, groupId?: string): boolean {
  if (!run || !groupId) return false
  return run.materialGroups?.some((g) => g.id === groupId && g.revokedAt !== undefined) ?? false
}

export function isRootDevelopmentRevoked(run: Pick<Run, 'materialGroups'> | undefined): boolean {
  return isGroupRevoked(run, 'development-inputs')
}

export function isSharedMaterialRevoked(
  run: Partial<Pick<Run, 'id' | 'materialGroups'>> | undefined,
  entry: { sourceRunId?: string; groupId?: string; sourceGroupId?: string },
  records?: Partial<Pick<Records, 'get'>>,
): boolean {
  if (!run) return false
  const localGroupId = entry.groupId ?? entry.sourceGroupId
  const sourceGroupId = entry.sourceGroupId ?? entry.groupId
  if (localGroupId && isGroupRevoked(run, localGroupId)) return true
  if (entry.sourceRunId && entry.sourceRunId === run.id && sourceGroupId && isGroupRevoked(run, sourceGroupId)) {
    return true
  }
  if (entry.sourceRunId && entry.sourceRunId !== run.id) {
    if (!records?.get) return true
    const src = records.get(entry.sourceRunId)
    const group = src?.materialGroups?.find((g) => g.id === sourceGroupId)
    if (!group || group.revokedAt !== undefined) return true
  }
  return false
}

export function isMaterialGroupRevokedLive(
  run: Partial<Pick<Run, 'id' | 'materialGroups' | 'sharedUserMaterials' | 'developmentCases'>> | undefined,
  groupId: string | undefined,
  records?: Partial<Pick<Records, 'get'>>,
): boolean {
  if (!run || !groupId) return false
  if (isGroupRevoked(run, groupId)) return true
  for (const entry of run.sharedUserMaterials ?? []) {
    if (entry.groupId === groupId && isSharedMaterialRevoked(run, entry, records)) return true
  }
  for (const entry of run.developmentCases ?? []) {
    if (
      entry.sharedFromUserVerification &&
      (entry.groupId === groupId || entry.sharedFromUserVerification.sourceGroupId === groupId)
    ) {
      if (
        isSharedMaterialRevoked(
          run,
          {
            groupId: entry.groupId,
            sourceRunId: entry.sharedFromUserVerification.sourceRunId,
            sourceGroupId: entry.sharedFromUserVerification.sourceGroupId,
          },
          records,
        )
      ) {
        return true
      }
    }
  }
  return false
}

export function resolveGroupSource(
  sourceRun: AuthorityRun,
  groupId: string | undefined,
  records?: AuthorityRecords,
): MaterialSourcePolicy {
  const liveSource = (sourceRun.id && records?.get?.(sourceRun.id)) || sourceRun
  const sourceRunId = liveSource.id ?? sourceRun.id ?? ''
  const snapshotArchived = isSnapshotArchived(liveSource)
  if (!groupId) {
    return {
      sourceRunId,
      usable: true,
      revoked: false,
      snapshotArchived,
      allowOutboundSearch: true,
      allowDistribution: true,
    }
  }

  const group = liveSource.materialGroups?.find((g) => g.id === groupId)
  const sharedIds = activeIngestedSharedGroupIds(liveSource)
  let usable = true
  let revoked = false
  let allowOutboundSearch = true
  let allowDistribution = true
  let reason: string | undefined

  if (group) {
    if (group.purpose === 'user_only' && !sharedIds.has(group.id) && !(group.sharedCaseIds?.length)) {
      return {
        sourceRunId,
        groupId,
        usable: false,
        revoked: false,
        snapshotArchived,
        allowOutboundSearch: false,
        allowDistribution: false,
        reason: `材料组「${group.label}」仅供用户单独核验，不可进入研发或跨运行复用。`,
      }
    }
    if (group.revokedAt !== undefined) {
      return {
        sourceRunId,
        groupId,
        usable: false,
        revoked: true,
        snapshotArchived,
        allowOutboundSearch: false,
        allowDistribution: false,
        reason: `材料组「${group.label}」已被撤权${group.revokedReason ? `：${group.revokedReason}` : ''}`,
      }
    }
    allowOutboundSearch = group.allowOutboundSearch
    allowDistribution = group.allowDistribution
  } else if (sharedIds.has(groupId)) {
    allowOutboundSearch = false
    allowDistribution = false
  }

  // Intersect with direct live upstream shared-user-verification source referenced by this group.
  const sharedUpstreams = new Map<string, { sourceRunId: string; sourceGroupId: string }>()
  for (const item of liveSource.sharedUserMaterials ?? []) {
    if (item.groupId === groupId && item.sourceRunId && item.sourceRunId !== sourceRunId) {
      sharedUpstreams.set(`${item.sourceRunId}\0${item.groupId}`, {
        sourceRunId: item.sourceRunId,
        sourceGroupId: item.groupId,
      })
    }
  }
  for (const item of liveSource.developmentCases ?? []) {
    const shared = item.sharedFromUserVerification
    if (
      shared?.sourceRunId &&
      shared.sourceRunId !== sourceRunId &&
      (item.groupId === groupId || shared.sourceGroupId === groupId)
    ) {
      sharedUpstreams.set(`${shared.sourceRunId}\0${shared.sourceGroupId}`, {
        sourceRunId: shared.sourceRunId,
        sourceGroupId: shared.sourceGroupId,
      })
    }
  }
  for (const edge of sharedUpstreams.values()) {
    const upstream = records?.get?.(edge.sourceRunId)
    const upGroup = upstream?.materialGroups?.find((g) => g.id === edge.sourceGroupId)
    if (!upGroup || upGroup.revokedAt !== undefined) {
      usable = false
      revoked = true
      allowOutboundSearch = false
      allowDistribution = false
      reason ??= upGroup
        ? `共享材料来源版本 ${edge.sourceRunId} 的材料组「${upGroup.label}」已被撤权${upGroup.revokedReason ? `：${upGroup.revokedReason}` : ''}`
        : `共享材料来源版本 ${edge.sourceRunId} 的材料组「${edge.sourceGroupId}」已不存在或已被撤权`
    } else {
      if (!upGroup.allowOutboundSearch) allowOutboundSearch = false
      if (upGroup.allowDistribution === false) allowDistribution = false
    }
  }

  return {
    sourceRunId,
    groupId,
    usable,
    revoked,
    snapshotArchived,
    allowOutboundSearch,
    allowDistribution,
    ...(reason && { reason }),
  }
}

// Resolve source policy strictly from direct group/source references — never guess
// by prompt/file text similarity (Plan §3.1 & §7.2).
export function resolveComparisonSource(
  sourceRun: AuthorityRun,
  row: Pick<Comparison, 'kind' | 'source' | 'materialGroupId' | 'sourceRunId'>,
  records?: AuthorityRecords,
): MaterialSourcePolicy {
  const liveSource = (sourceRun.id && records?.get?.(sourceRun.id)) || sourceRun
  const sourceRunId = liveSource.id ?? sourceRun.id ?? ''
  const groupId =
    row.materialGroupId ??
    (row.kind === 'development' && row.source === 'user'
      ? 'development-inputs'
      : row.kind === 'validation'
        ? 'validation-cases'
        : undefined)

  const policy = resolveGroupSource(liveSource, groupId, records)

  if (!row.sourceRunId || row.sourceRunId === sourceRunId) return policy
  const origin = records?.get?.(row.sourceRunId)
  if (!origin) {
    return {
      ...policy, sourceRunId: row.sourceRunId, usable: false,
      allowOutboundSearch: false, allowDistribution: false,
      reason: '无法核实来源版本 ' + row.sourceRunId + ' 的材料授权。',
    }
  }
  const original = resolveGroupSource(origin, groupId, records)
  return {
    sourceRunId: original.sourceRunId,
    groupId,
    usable: policy.usable && original.usable,
    revoked: policy.revoked || original.revoked,
    snapshotArchived: policy.snapshotArchived || original.snapshotArchived,
    allowOutboundSearch: policy.allowOutboundSearch && original.allowOutboundSearch,
    allowDistribution: policy.allowDistribution && original.allowDistribution,
    reason: policy.reason ?? original.reason,
  }
}

// Determine whether `targetRun` can automatically inherit/recall a historical material source.
// Snapshot archives are excluded from automatic recall; explicit user reuse verifies permissions directly (Plan §3.3).
export function canReceiveHistoricalSource(
  targetRun: AuthorityRun,
  source: MaterialSourcePolicy,
  records?: AuthorityRecords,
): boolean {
  if (!source.usable || source.snapshotArchived) return false
  const liveTarget = (targetRun.id && records?.get?.(targetRun.id)) || targetRun
  if (source.groupId && isMaterialGroupRevokedLive(liveTarget, source.groupId, records)) {
    return false
  }
  if (source.allowOutboundSearch && source.allowDistribution) return true
  if (!source.groupId) return false
  const targetGroup = liveTarget.materialGroups?.find((g) => g.id === source.groupId)
  if (!targetGroup || targetGroup.revokedAt !== undefined) return false
  const targetSharedIds = activeIngestedSharedGroupIds(liveTarget)
  if (targetGroup.purpose === 'user_only' && !targetSharedIds.has(targetGroup.id)) return false
  if (!source.allowOutboundSearch && targetGroup.allowOutboundSearch) return false
  if (!source.allowDistribution && targetGroup.allowDistribution) return false
  return true
}

// An empty default material group has no bearing on a separately authorized goal.
export function groupRestrictsSearch(run: AuthorityRun, group: MaterialGroupPolicy): boolean {
  if (group.allowOutboundSearch) return false
  return group.id !== 'development-inputs' || Boolean(
    group.caseCount || run.dailyRequest || run.reference || run.trial || run.fileTask ||
    run.developmentCases?.some(entry => entry.groupId === group.id),
  )
}

// Non-recursive direct authority resolver (Plan §3.2, §4.3, §5.3, §7.2).
// Evaluates ONLY direct facts on `run`, active materials ingested before packaging,
// direct trial-only component selections, and live direct shared sources.
// Never recursively aggregates ancestor parent/baseline bans and never lets
// post-packaging `share_user_cases` retroactively restrict an already-built bundle.
export function resolveRunAuthority(
  run: AuthorityRun,
  records?: AuthorityRecords,
): {
  hardBlocks: AuthorityRestriction[]
  revokedBlocks: AuthorityRestriction[]
  distributionRestrictions: AuthorityRestriction[]
  outboundRestricted: boolean
} {
  const runId = run.id ?? ''
  const hardBlocks: AuthorityRestriction[] = []
  const revokedBlocks: AuthorityRestriction[] = []
  const distributionRestrictions: AuthorityRestriction[] = []
  const seenHard = new Set<string>()
  const seenDist = new Set<string>()
  let outboundRestricted = Boolean(
    run.sessionOutboundTainted ||
    (run.goal && !run.goalAllowOutboundSearch) ||
    run.conversation?.messages.some(m => !m.afterClosingCutoff && !m.allowOutboundSearch),
  )

  const addHard = (entry: AuthorityRestriction) => {
    const key = `${entry.sourceRunId}\0${entry.kind}\0${entry.groupId ?? ''}\0${entry.reason}`
    if (seenHard.has(key)) return
    seenHard.add(key)
    hardBlocks.push(entry)
    if (entry.kind === 'revoked') revokedBlocks.push(entry)
  }

  const addDist = (entry: AuthorityRestriction) => {
    const key = `${entry.sourceRunId}\0${entry.kind}\0${entry.groupId ?? ''}\0${entry.reason}`
    if (seenDist.has(key)) return
    seenDist.add(key)
    distributionRestrictions.push(entry)
  }

  // 1. Direct publication block & trial-only scope on this run.
  if (run.publicationBlocked) {
    addHard({
      sourceRunId: runId,
      kind: 'publication_blocked',
      reason: run.publicationBlocked.reason,
    })
  }
  if (run.trialOnly) {
    addDist({
      sourceRunId: runId,
      kind: 'distribution_restricted',
      reason: '本次运行限定为内部试验范围，不提供可带走的交付包。',
    })
  }

  // 2. Direct material groups actually participating in this run's development/packaging.
  // Unshared user_only groups AND shares performed AFTER packaging never restrict this run's bundle.
  const ingestedSharedIds = activeIngestedSharedGroupIds(run)
  const byId = new Map((run.materialGroups ?? []).map((g) => [g.id, g]))
  for (const g of run.materialGroups ?? []) {
    if (g.purpose !== 'development' && !ingestedSharedIds.has(g.id)) continue
    if (g.revokedAt !== undefined) {
      outboundRestricted = true
      addHard({
        sourceRunId: runId,
        kind: 'revoked',
        groupId: g.id,
        reason: `材料组「${g.label}」已被撤权${g.revokedReason ? `：${g.revokedReason}` : ''}`,
      })
    } else {
      if (groupRestrictsSearch(run, g)) outboundRestricted = true
      if (g.allowDistribution === false) {
        addDist({
          sourceRunId: runId,
          kind: 'distribution_restricted',
          groupId: g.id,
          reason: `材料组「${g.label}」仅限内部试验或未获得分发授权，不混入可带走的自用交付包。`,
        })
      }
    }
  }
  for (const gid of ingestedSharedIds) {
    if (!byId.has(gid)) {
      outboundRestricted = true
      addDist({
        sourceRunId: runId,
        kind: 'distribution_restricted',
        groupId: gid,
        reason: `共享材料组「${gid}」未获得分发授权，不混入可带走的自用交付包。`,
      })
    }
  }

  // 3. Direct live shared-user-material sources ingested BEFORE packaging.
  const packagedAt = run.packagedAt
  const isPostPackaging = (sharedAt?: number, flag?: boolean) =>
    Boolean(flag || (packagedAt !== undefined && sharedAt !== undefined && sharedAt > packagedAt))
  const directSharedSources = new Map<string, { sourceRunId: string; groupId: string }>()
  for (const item of run.sharedUserMaterials ?? []) {
    if (item.sourceRunId && item.sourceRunId !== runId && item.groupId && !isPostPackaging(item.sharedAt, item.sharedAfterPackaging)) {
      directSharedSources.set(`${item.sourceRunId}\0${item.groupId}`, {
        sourceRunId: item.sourceRunId,
        groupId: item.groupId,
      })
    }
  }
  for (const item of run.developmentCases ?? []) {
    const shared = item.sharedFromUserVerification
    if (shared?.sourceRunId && shared.sourceRunId !== runId && shared.sourceGroupId && !isPostPackaging(shared.sharedAt)) {
      directSharedSources.set(`${shared.sourceRunId}\0${shared.sourceGroupId}`, {
        sourceRunId: shared.sourceRunId,
        groupId: shared.sourceGroupId,
      })
    }
  }
  for (const { sourceRunId, groupId } of directSharedSources.values()) {
    const src = records?.get?.(sourceRunId)
    if (!src) {
      outboundRestricted = true
      addHard({
        sourceRunId,
        kind: 'revoked',
        groupId,
        reason: `无法核实共享材料来源版本 ${sourceRunId} 的材料组「${groupId}」授权状态`,
      })
      continue
    }
    const srcGroup = src.materialGroups?.find((g) => g.id === groupId)
    if (!srcGroup || srcGroup.revokedAt !== undefined) {
      outboundRestricted = true
      addHard({
        sourceRunId,
        kind: 'revoked',
        groupId,
        reason: srcGroup
          ? `共享材料来源版本 ${sourceRunId} 的材料组「${srcGroup.label}」已被撤权${srcGroup.revokedReason ? `：${srcGroup.revokedReason}` : ''}`
          : `共享材料来源版本 ${sourceRunId} 的材料组「${groupId}」已不存在或已被撤权`,
      })
    } else {
      if (!srcGroup.allowOutboundSearch) outboundRestricted = true
      if (srcGroup.allowDistribution === false) {
        addDist({
          sourceRunId,
          kind: 'distribution_restricted',
          groupId,
          reason: `共享材料来源版本 ${sourceRunId} 的材料组「${srcGroup.label}」未获得分发授权，不混入可带走的自用交付包。`,
        })
      }
    }
  }

  // The restriction travels with the selected component, including local edits
  // and reuse across runs. Merely trying a plugin does not restrict another one.
  const trialOnly = run.skills?.filter((s) => s.origin?.trialOnly || s.derivedFrom?.trialOnly)
  if (trialOnly?.length) {
    addDist({
      sourceRunId: runId,
      kind: 'distribution_restricted',
      reason: `所选组件包含仅限隔离试用的第三方插件（${trialOnly.map((s) => s.name).join('、')}），不随自用交付包导出。`,
    })
  }

  return { hardBlocks, revokedBlocks, distributionRestrictions, outboundRestricted }
}

// Determine whether a development/acceptance session has ingested material whose policy
// does not permit agent-initiated outbound search/download.
export function hasRestrictedSessionMaterial(
  run?: AuthorityRun,
  records?: AuthorityRecords,
): boolean {
  if (!run) return false
  if (run.sessionOutboundTainted) return true
  return resolveRunAuthority(run, records).outboundRestricted
}

// Goal, material groups and individual messages have separate search grants.
export function outboundAuthorizedContext(
  run: Pick<
    Run,
    | 'goal'
    | 'dailyRequest'
    | 'goalAllowOutboundSearch'
    | 'researchGoalRunId'
    | 'reference'
    | 'trial'
    | 'fileTask'
    | 'materialGroups'
    | 'developmentCases'
    | 'conversation'
    | 'outboundPolicy'
    | 'restoreContinuity'
  >,
  records?: AuthorityRecords,
  env: NodeJS.ProcessEnv = process.env,
):
  | {
      allowed: true
      goal?: string
      dailyRequest?: string
      reference?: string
      trial?: string
      cases: { id: string; groupId: string; prompt: string }[]
      messages: { id: string; sequence?: number; text: string }[]
    }
  | { allowed: false; reason: string } {
  if (isSnapshotArchived(run)) {
    return { allowed: false, reason: '该记录来自历史快照归档，已排除自动外发检索。' }
  }
  const policy = effectiveOutboundPolicy(run, records, env)
  if (!policy.toolNetwork) {
    return { allowed: false, reason: '当前联网检索与下载已被直接控制或委托停用。' }
  }
  const groups = run.materialGroups ?? []
  const devRoot = groups.find((g) => g.id === 'development-inputs')
  const rootMaterialsAllowed = devRoot?.revokedAt === undefined && devRoot?.allowOutboundSearch === true
  const origin = run.researchGoalRunId ? records?.get?.(run.researchGoalRunId) : run
  const goal = origin?.goalAllowOutboundSearch && !isSnapshotArchived(origin) &&
    !isRootDevelopmentRevoked(origin) && !isRootDevelopmentRevoked(run) ? origin.goal : undefined
  const allowedGroupIds = new Set(
    groups
      .filter((g) => g.purpose === 'development' && g.revokedAt === undefined && g.allowOutboundSearch)
      .map((g) => g.id),
  )
  const cases = (run.developmentCases ?? [])
    .filter((entry) => allowedGroupIds.has(entry.groupId) && !entry.sharedFromUserVerification)
    .map((entry) => ({ id: entry.id, groupId: entry.groupId, prompt: entry.case.prompt }))
  const messages = (run.conversation?.messages ?? [])
    .filter((m) => m.allowOutboundSearch === true && !m.afterClosingCutoff && m.text.trim())
    .map((m) => ({ id: m.id, ...(m.sequence !== undefined && { sequence: m.sequence }), text: m.text }))

  const hasRootMaterials = rootMaterialsAllowed && Boolean(run.dailyRequest?.trim() || run.reference?.trim() || run.trial?.trim())
  if (!goal?.trim() && !hasRootMaterials && !cases.length && !messages.length) {
    return {
      allowed: false,
      reason: '当前委托中没有任何获准用于联网检索的公开目标、消息线索或材料组，无法发起独立公开检索。',
    }
  }
  return {
    allowed: true,
    ...(goal?.trim() && { goal }),
    ...(rootMaterialsAllowed && {
      ...(run.dailyRequest?.trim() && { dailyRequest: run.dailyRequest }),
      ...(run.reference?.trim() && { reference: run.reference }),
      ...(run.trial?.trim() && { trial: run.trial }),
    }),
    cases,
    messages,
  }
}

// Plan Section 4.2 & 7.2: no `approvedQueries` bypass on restricted sessions.
export function checkSessionOutboundSearch(
  run: AuthorityRun | undefined,
  records: AuthorityRecords | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { allowed: true } | { allowed: false; reason: string } {
  if (isSnapshotArchived(run)) {
    return { allowed: false, reason: '该记录来自历史快照归档，已排除自动外发检索。' }
  }
  const policy = effectiveOutboundPolicy(run, records, env)
  if (!policy.toolNetwork) {
    return { allowed: false, reason: '当前联网检索与下载已被直接控制或委托停用。' }
  }
  if (hasRestrictedSessionMaterial(run, records)) {
    return {
      allowed: false,
      reason: '当前会话已接触未授权外发检索的内部材料，已关闭直接联网检索与下载。请使用独立干净检索会话（run_public_research）凭获准线索检索，或向用户索取可联网线索。',
    }
  }
  return { allowed: true }
}

export function hostedSearchPermitted(
  run: AuthorityRun | undefined,
  records: AuthorityRecords | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isSnapshotArchived(run)) return false
  const policy = effectiveOutboundPolicy(run, records, env)
  if (!policy.toolNetwork || !policy.hostedSearch) return false
  if (hasRestrictedSessionMaterial(run, records)) return false
  return true
}

export function hasActiveMaterialRevocation(
  run: AuthorityRun | undefined,
  records?: AuthorityRecords,
): boolean {
  if (!run) return false
  return resolveRunAuthority(run, records).revokedBlocks.length > 0
}

function hasBrokenRequiredSupplementDirect(
  run: AuthorityRun,
  records?: AuthorityRecords,
): boolean {
  const sha = run.delivery?.archiveSha256
  if (run.stage !== 'ready' || !sha || !run.id || !records?.deliverySupplements) return false
  return records.deliverySupplements(run.id, sha).some(s => failedInstallationChecks(s.report).length > 0)
}

// Plan Section 5.2 & 7.3: Internal regrade checks ONLY the selected tasks, answers,
// criteria, and directly required materials. Blocking public export NEVER blocks
// authorized internal regrade, nor do unrelated material revocations.
export function canRegradeComparison(
  run: AuthorityRun,
  rows: Pick<Comparison, 'kind' | 'source' | 'materialGroupId' | 'sourceRunId'>[],
  records?: AuthorityRecords,
): { allowed: true } | { allowed: false; reason: string } {
  for (const row of rows) {
    const gid =
      row.materialGroupId ??
      (row.kind === 'development' && row.source === 'user'
        ? 'development-inputs'
        : row.kind === 'validation'
          ? 'validation-cases'
          : undefined)
    if (gid && isMaterialGroupRevokedLive(run, gid, records)) {
      return { allowed: false, reason: '该案例所属材料组已被撤权，无法重判。' }
    }
    if (row.sourceRunId && row.sourceRunId !== run.id) {
      const src = records?.get?.(row.sourceRunId)
      if (!src) {
        return { allowed: false, reason: `无法核实来源版本 ${row.sourceRunId} 的材料授权，已暂停重判。` }
      }
      const policy = resolveComparisonSource(src, row, records)
      if (!policy.usable) {
        return { allowed: false, reason: policy.reason ?? '该案例来源材料已被撤权，无法重判。' }
      }
    }
  }
  return { allowed: true }
}

// Plan Section 6.3: Isolated local tryout & workbench — blocked only by direct
// material revocations or broken required install/entry checks, NOT by public-release block.
export function canRunIsolatedUse(
  run: AuthorityRun,
  records?: AuthorityRecords,
): { allowed: true } | { allowed: false; reason: string } {
  const { revokedBlocks } = resolveRunAuthority(run, records)
  if (revokedBlocks.length) {
    return { allowed: false, reason: `${revokedBlocks[0]!.reason}，已阻止隔离试用与工作台启动。` }
  }
  if (hasBrokenRequiredSupplementDirect(run, records)) {
    return { allowed: false, reason: '同包补验证明必需入口或安装条件已不可用，已阻止启动。' }
  }
  return { allowed: true }
}

// Plan Section 6.3: Packaging & delivery gate.
export function canDeliverRun(
  run: AuthorityRun,
  records?: AuthorityRecords,
): { allowed: true; distributionRestricted?: string } | { allowed: false; reason: string } {
  const { hardBlocks, distributionRestrictions } = resolveRunAuthority(run, records)
  const runId = run.id ?? ''
  if (hardBlocks.length) {
    const block = hardBlocks[0]!
    const fromOther = Boolean(block.sourceRunId && block.sourceRunId !== runId)
    if (fromOther) {
      return {
        allowed: false,
        reason: `来源版本 ${block.sourceRunId} 的有效撤权已阻止交付：${block.reason}`,
      }
    }
    if (block.kind === 'publication_blocked') {
      return { allowed: false, reason: '已阻止导出与发布：' + block.reason }
    }
    return { allowed: false, reason: `${block.reason}，已阻止交付与发布。` }
  }
  if (distributionRestrictions.length) {
    const dist = distributionRestrictions[0]!
    const fromOther = Boolean(dist.sourceRunId && dist.sourceRunId !== runId)
    return {
      allowed: true,
      distributionRestricted: fromOther
        ? `来源版本 ${dist.sourceRunId} 的分发限制：${dist.reason}`
        : dist.reason,
    }
  }
  return { allowed: true }
}

// Plan Section 4.3, 5.3, 6.3: Personal self-download & personal local library (`scope: 'private'`).
// Excludes trial-only / non-distributable materials used to build the bundle, direct revocations,
// explicit user export blocks, and broken required install/entry supplements.
// Post-packaging `share_user_cases` never restricts re-downloading the already-built bundle.
export function canSelfDownload(
  run: AuthorityRun,
  records?: AuthorityRecords,
): { allowed: true } | { allowed: false; reason: string } {
  const { hardBlocks, distributionRestrictions } = resolveRunAuthority(run, records)
  const runId = run.id ?? ''
  if (hardBlocks.length) {
    const block = hardBlocks[0]!
    const fromOther = Boolean(block.sourceRunId && block.sourceRunId !== runId)
    if (fromOther) {
      return { allowed: false, reason: `来源版本 ${block.sourceRunId} 的限制已阻止导出：${block.reason}` }
    }
    if (block.kind === 'publication_blocked') {
      return { allowed: false, reason: '已阻止导出：' + block.reason }
    }
    return { allowed: false, reason: `${block.reason}，已阻止导出。` }
  }
  if (distributionRestrictions.length) {
    const dist = distributionRestrictions[0]!
    const fromOther = Boolean(dist.sourceRunId && dist.sourceRunId !== runId)
    return {
      allowed: false,
      reason: fromOther ? `来源版本 ${dist.sourceRunId} 的限制：${dist.reason}` : dist.reason,
    }
  }
  const restriction = packageUseRestriction(run, records)
  if (restriction) return { allowed: false, reason: restriction + '已阻止导出。' }
  return { allowed: true }
}

const RESTRICTIVE_LICENSE_PATTERN =
  /^(?:unknown|unlicensed|noassertion|none|n\/a|proprietary|private|internal|restricted|confidential|trial[-_\s]?only|non[-_\s]?commercial|no[-_\s]?redistribution|all\s+rights\s+reserved|conflict|see\s+license|custom)$/i

function sourceSharingIssue(
  source: NonNullable<NonNullable<Run['skills']>[number]['origin']>,
  skillName: string,
  targetScope: 'project' | 'public',
): string | undefined {
  const audience = targetScope === 'public' ? '公众' : '项目成员'
  if (source.trialOnly) {
    return `外部组件「${skillName}」或其派生来源仅限隔离试用，禁止向${audience}分享。`
  }
  const license = source.license?.trim()
  if (source.source && !license) {
    return `外部组件「${skillName}」缺少向${audience}分享的许可。`
  }
  if (license && RESTRICTIVE_LICENSE_PATTERN.test(license)) {
    return `外部组件「${skillName}」的许可（${license}）不允许向${audience}分享或发布。`
  }
}

// Plan Section 6.3: Broader sharing (`project`) or public redistribution (`public`).
// Self-use permission never automatically grants redistribution rights.
export function canShareOrRelease(
  run: AuthorityRun,
  records: AuthorityRecords | undefined,
  targetScope: 'project' | 'public',
): { allowed: true } | { allowed: false; reason: string } {
  const self = canSelfDownload(run, records)
  if (!self.allowed) return self
  if (run.stage === 'ready') {
    const restriction = packageRestriction(run.delivery, true)
    if (restriction) return { allowed: false, reason: restriction }
  }
  if (run.skills?.length) {
    for (const skill of run.skills) {
      for (const source of [skill.origin, skill.derivedFrom]) {
        if (!source) continue
        const issue = sourceSharingIssue(source, skill.name, targetScope)
        if (issue) return { allowed: false, reason: issue }
      }
    }
  }
  return { allowed: true }
}

function packageUseRestriction(run: AuthorityRun, records?: AuthorityRecords): string | undefined {
  if (run.stage !== 'ready') return
  if (run.skills?.some((skill) => skill.origin?.trialOnly || skill.derivedFrom?.trialOnly))
    return '所选第三方组件仅限隔离试用。'
  if (hasBrokenRequiredSupplementDirect(run, records))
    return '同包补验证明必需入口或安装条件已不可用。'
  return packageRestriction(run.delivery)
}

// Plan Section 6.3: Local project selection — decoupled from public-release block
// and business recommendation; checks direct revocations and required install health.
export function canSelectForProject(
  run: AuthorityRun,
  records?: AuthorityRecords,
): { allowed: true } | { allowed: false; reason: string } {
  const { revokedBlocks } = resolveRunAuthority(run, records)
  if (revokedBlocks.length) {
    return { allowed: false, reason: `${revokedBlocks[0]!.reason}，已阻止选用该版本。` }
  }
  const restriction = packageUseRestriction(run, records)
  if (restriction) return { allowed: false, reason: restriction + '已阻止选用。' }
  return { allowed: true }
}

// Plan Section 3.3 & 6.3: Comparison baseline eligibility.
// Default baseline inheritance excludes snapshot archives; explicit user selection
// may use a version with known business failures or publication blocks for repair/comparison.
export function canUseAsBaseline(
  run: AuthorityRun,
  records?: AuthorityRecords,
  options?: { explicit?: boolean },
): { allowed: true } | { allowed: false; reason: string } {
  if (!options?.explicit && isSnapshotArchived(run)) {
    return {
      allowed: false,
      reason: '该版本来自历史时点快照归档，不自动继承为默认对照基线；如需复用请在委托中显式指定并核对当前许可。',
    }
  }
  const { revokedBlocks } = resolveRunAuthority(run, records)
  if (revokedBlocks.length) {
    return { allowed: false, reason: `${revokedBlocks[0]!.reason}，不能作为对照基线。` }
  }
  if (!options?.explicit && hasBrokenRequiredSupplementDirect(run, records)) {
    return { allowed: false, reason: '同包补验证明必需入口或安装条件已不可用，不能自动作为默认对照基线。' }
  }
  return { allowed: true }
}
