import { ifFilesAvailable } from './run-files.ts'
import { hash } from 'node:crypto'
import { declaredEntryKind, deliveryTargets, needsTerminal, packageRestriction, selectedEntries, type PackageUse } from './delivery-report.ts'
import { componentLicenseIssue, scopeOrigin, needsLicenseReview, reuseSources } from './component-license.ts'
import { componentDigest, deployedComponentDigest } from './components.ts'
import { rootInputs, searchInventory, sameInput, selectedText } from './search-inputs.ts'
import { researchSecret } from './research-privacy.ts'
import { restrictedLookup } from './package-lookup.ts'
import type { Comparison, DevelopmentFileSource, Run, Skill } from '../contract.ts'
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
    'get' | 'componentLicense' | 'serviceOutboundPolicy' | 'archive'
  >
>

type AuthorityRun = Partial<
  Pick<
    Run,
    | 'id'
    | 'projectId'
    | 'researchGoalRunId'
    | 'skill'
    | 'stage'
    | 'attempts'
    | 'selectedAttempt'
    | 'deliveryProbes'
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
    | 'comparisons'
    | 'conversation'
    | 'outboundPolicy'
    | 'publicationBlocked'
    | 'restoreContinuity'
    | 'trialOnly'
    | 'reusedComponentSources'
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
    research: combine(base.research !== false, service?.research, commission?.research),
    hostedSearch: combine(base.hostedSearch, service?.hostedSearch, commission?.hostedSearch),
    // Reading a snapshot does not change the authorization generation.
    updatedAt: Math.max(service?.updatedAt ?? 0, commission?.updatedAt ?? 0) || undefined,
    updatedBy:
      service?.updatedAt && service.updatedAt >= (commission?.updatedAt ?? 0)
        ? service.updatedBy ?? 'user_control'
        : commission?.updatedBy ?? 'commission',
  }
}

// Materials and answers retain their own producers. Parentage alone grants no read rights.
function supplier(run: AuthorityRun, id: string, records?: AuthorityRecords): AuthorityRun | undefined {
  if (run.id === id) return run
  const source = records?.get?.(id, run.projectId)
  return source?.id === id && (!run.projectId || (source.projectId ?? source.id) === run.projectId)
    ? source : undefined
}

function groupOrigin(run: AuthorityRun, group: MaterialGroupPolicy, records?: AuthorityRecords) {
  const source = group.sourceRunId ? supplier(run, group.sourceRunId, records) : run
  const original = source?.materialGroups?.find(g => g.id === group.id)
  if (!source || !original || (original.sourceRunId && original.sourceRunId !== source.id)) return
  return { source, original }
}

function restrict(policy: OutboundPolicy, source?: OutboundPolicy) {
  policy.remoteModel &&= !!source?.remoteModel
  policy.toolNetwork &&= !!source?.toolNetwork
  policy.research = policy.research !== false && !!source && source.research !== false
  policy.hostedSearch &&= !!source?.hostedSearch
}

export function effectiveMaterialOutbound(
  run: AuthorityRun, groupId: string | undefined, records: AuthorityRecords, sourceRunId?: string,
  env: NodeJS.ProcessEnv = process.env,
): OutboundPolicy {
  const live = (run.id && records.get?.(run.id)) || run
  const policy = effectiveOutboundPolicy(live, records, env)
  const producer = sourceRunId && sourceRunId !== live.id ? supplier(live, sourceRunId, records) : live
  for (const source of new Set([live, producer])) {
    if (source !== live) restrict(policy, source && effectiveOutboundPolicy(source, records, env))
    const group = source?.materialGroups?.find(g => g.id === groupId)
    if (!source || !group) continue
    const origin = groupOrigin(source, group, records)
    if (!origin || origin.original.revokedAt !== undefined || group.revokedAt !== undefined) restrict(policy)
    else if (origin.source !== source) restrict(policy, effectiveOutboundPolicy(origin.source, records, env))
  }
  return policy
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

export function didSessionReadGroup(
  run: Pick<Run, 'materialGroups' | 'sessionReadMaterials'> | undefined,
  groupId: string,
): boolean {
  if (!run) return false
  if (run.sessionReadMaterials?.length) {
    return run.sessionReadMaterials.includes(groupId)
  }
  return !!run.materialGroups?.some(g => g.id === groupId)
}

export function isGroupRevoked(run: Pick<Run, 'materialGroups'> | undefined, groupId?: string): boolean {
  if (!run || !groupId) return false
  return run.materialGroups?.some((g) => g.id === groupId && g.revokedAt !== undefined) ?? false
}

export function isRootDevelopmentRevoked(run: Pick<Run, 'materialGroups'> | undefined): boolean {
  return isGroupRevoked(run, 'development-inputs')
}

export function isMaterialGroupRevokedLive(
  run: AuthorityRun | undefined,
  groupId: string | undefined,
  records?: AuthorityRecords,
): boolean {
  if (!run || !groupId) return false
  const group = run.materialGroups?.find(g => g.id === groupId)
  if (!group) return false
  const origin = groupOrigin(run, group, records)
  return group.revokedAt !== undefined || !origin || origin.original.revokedAt !== undefined
}

export function resolveGroupSource(
  sourceRun: AuthorityRun,
  groupId: string | undefined,
  records?: AuthorityRecords,
): MaterialSourcePolicy {
  const live = (sourceRun.id && records?.get?.(sourceRun.id)) || sourceRun
  const group = live.materialGroups?.find(g => g.id === groupId)
  const origin = group && groupOrigin(live, group, records)
  const sourceRunId = group?.sourceRunId ?? live.id ?? ''
  const snapshotArchived = isSnapshotArchived(live) || isSnapshotArchived(origin?.source)
  const revoked = !!group && (group.revokedAt !== undefined || !origin || origin.original.revokedAt !== undefined)
  return {
    sourceRunId, groupId, usable: !revoked, revoked, snapshotArchived,
    allowOutboundSearch: !revoked && (!group || !!(group.allowOutboundSearch && origin?.original.allowOutboundSearch)),
    allowDistribution: !revoked && (!group || !!(group.allowDistribution && origin?.original.allowDistribution)),
    ...(revoked && { reason: `材料组「${group?.label}」已被撤权或原件授权无法核实。` }),
  }
}

// Only an explicit development case can supply a supplemental attachment.
export function developmentFilesRevoked(
  run: AuthorityRun, files?: DevelopmentFileSource[], records?: AuthorityRecords,
) {
  if (!files?.length) return false
  const live = (run.id && records?.get?.(run.id)) || run
  return files.some(({ groupId, caseId }) => {
    if (isMaterialGroupRevokedLive(run, groupId, records) || isMaterialGroupRevokedLive(live, groupId, records)) return true
    if (!caseId) return groupId !== 'development-inputs'
    return !live.materialGroups?.some(g => g.id === groupId) ||
      !live.developmentCases?.some(e => e.groupId === groupId && e.id === caseId)
  })
}

export function comparisonGroupId(row: Pick<Comparison, 'kind' | 'source' | 'materialGroupId'>) {
  if (row.materialGroupId) return row.materialGroupId
  if (row.source === 'user' && row.kind === 'development') return 'development-inputs'
}

type MaterialRow = Pick<Comparison,
  'kind' | 'source' | 'caseId' | 'sample' | 'materialGroupId' | 'sourceRunId' | 'executionIds' | 'reusedExecutions' | 'repetitions'> & Partial<Pick<Comparison, 'check'>>

// Read a reused answer under the permissions of the actual execution and
// its inputs. A copy on a later comparison is not an independent grant.
function comparisonAccess(run: AuthorityRun, row: MaterialRow, records: AuthorityRecords) {
  const groupId = comparisonGroupId(row)
  const policy = resolveGroupSource(run, groupId, records)
  const outbound = effectiveMaterialOutbound(run, groupId, records, row.sourceRunId)
  const deny = (id: string) => {
    policy.usable = policy.allowOutboundSearch = policy.allowDistribution = false
    policy.reason ??= '无法核实来源版本 ' + id + ' 的执行记录或材料授权。'
  }
  const intersect = (source: AuthorityRun, access: MaterialSourcePolicy, producer?: string) => {
    policy.usable &&= access.usable
    policy.revoked ||= access.revoked
    policy.snapshotArchived ||= access.snapshotArchived
    policy.allowOutboundSearch &&= access.allowOutboundSearch
    policy.allowDistribution &&= access.allowDistribution
    policy.reason ??= access.reason
    restrict(outbound, effectiveMaterialOutbound(source, access.groupId, records, producer))
    return access
  }
  // An authored trial can combine files from several groups. Keep the
  // comparison's own case identity separate from each input's permission.
  const includeFiles = (source: AuthorityRun, item: MaterialRow) => {
    const refs = item.check?.trialMaterials?.files?.flatMap(file => file.developmentFiles ?? [])
    if (!refs?.length) return
    if (developmentFilesRevoked(source, refs, records)) {
      policy.revoked = true
      deny(source.id!)
    }
    for (const ref of refs) {
      const grant = resolveGroupSource(source, ref.groupId, records)
      intersect(source, grant, grant.sourceRunId)
    }
  }
  includeFiles(run, row)
  const apply = (source: AuthorityRun, item: MaterialRow) => {
    includeFiles(source, item)
    const group = comparisonGroupId(item)
    const access = resolveGroupSource(source, group, records)
    if (group && !source.materialGroups?.some(g => g.id === group)) deny(source.id!)
    return intersect(source, access, item.sourceRunId)
  }
  if (row.sourceRunId && row.sourceRunId !== run.id) {
    const source = supplier(run, row.sourceRunId, records)
    if (!source) deny(row.sourceRunId)
    else policy.sourceRunId = apply(source, row).sourceRunId
  }
  for (const side of ['candidate', 'original'] as const) {
    const ref = row.reusedExecutions?.[side]
    if (!ref || ref.sourceRunId === run.id) continue
    const producer = records.get?.(ref.sourceRunId, run.projectId)
    const id = ref.executionId
    if (!producer || producer.id !== ref.sourceRunId || row.executionIds?.[side] !== id ||
        !producer.executionHistory?.some(ticket => ticket.id === id)) {
      deny(ref.sourceRunId)
      continue
    }
    const owners = [...(producer.comparisons ?? []), ...(producer.attempts ?? []).flatMap(a => a.comparisons ?? [])]
      .filter(item => item.executionIds?.[side] === id || item.repetitions?.some(r => r.executionIds?.[side] === id))
    if (!owners.length) deny(ref.sourceRunId)
    for (const owner of owners) {
      apply(producer, owner)
      if (owner.sourceRunId && owner.sourceRunId !== producer.id) {
        const source = supplier(producer, owner.sourceRunId, records)
        if (source) apply(source, owner)
        else deny(owner.sourceRunId)
      }
    }
  }
  return { policy, outbound }
}

export function resolveComparisonSource(run: AuthorityRun, row: MaterialRow, records: AuthorityRecords = {}) {
  return comparisonAccess(run, row, records).policy
}

export function comparisonOutbound(run: Run, row: Comparison, records: AuthorityRecords): OutboundPolicy {
  const { policy, outbound } = comparisonAccess(run, row, records)
  if (!policy.usable) throw new Error(policy.reason ?? '来源材料已不可用。')
  return outbound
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

// Only retain references for the same installed component. The primary
// key is the deployed content, not a parent or human-readable skill name.
export function componentSources(skills: Skill[], producer: Run, source: 'package' | 'draft' = 'package') {
  const selected = new Set(skills.map(componentDigest))
  const refs: NonNullable<Run['reusedComponentSources']> = []
  for (const skill of producer.skills ?? (producer.skill ? [producer.skill] : [])) {
    const componentSha256 = componentDigest(skill)
    if (!selected.has(componentSha256)) continue
    // A failed installation may have an archive digest but no published ZIP.
    refs.push({ sourceRunId: producer.id, componentSha256,
      archiveSha256: source === 'package' ? producer.delivery?.archiveSha256 : undefined })
    for (const dep of producer.reusedComponentSources ?? []) {
      if ((dep.selectedSha256 ?? dep.componentSha256) === componentSha256) refs.push(dep)
    }
  }
  return refs
}

function componentSupplier(
  run: AuthorityRun, ref: NonNullable<Run['reusedComponentSources']>[number], records?: AuthorityRecords, metadataOnly = false,
) {
  const source = records?.get?.(ref.sourceRunId)
  if (!source || source.id !== ref.sourceRunId || source.id === run.id) return
  if (ref.archiveSha256 && (source.delivery?.archiveSha256 !== ref.archiveSha256 ||
      (!metadataOnly && !records?.archive?.(source.id, ref.archiveSha256)))) return
  const skills = source.skills ?? (source.skill ? [source.skill] : [])
  // A queued copy can refer to the exact prior attempt of a subsequently
  // resumed producer. An archived component must still match its own package.
  const matches = (skill: Skill) => componentDigest(skill) === ref.componentSha256
  const skill = skills.find(matches) ?? (!ref.archiveSha256
    ? source.attempts?.flatMap(a => a.skills).find(matches) : undefined)
  if (skill) return { source, skill }
}

type ExportScope = 'self' | 'project' | 'public'
type AuthorityOptions = { selected?: Skill[]; metadataOnly?: boolean; includeSession?: boolean }
export function resolveRunAuthority(run: AuthorityRun, records?: AuthorityRecords) {
  return resolvePackageAuthority(run, records, 'self', { includeSession: true })
}

// The installable archive contains selected components and their declared
// dependencies. Task inputs, probe fixtures and transcripts stay in the service.
export function resolvePackageAuthority(
  run: AuthorityRun, records?: AuthorityRecords, scope: ExportScope = 'self',
  { selected, metadataOnly, includeSession = false }: AuthorityOptions = {},
) {
  const result = directAuthority(run, records, scope, includeSession, selected)
  const digests = selected && new Set(selected.map(componentDigest))
  for (const ref of run.reusedComponentSources ?? []) {
    if (digests && !digests.has(ref.selectedSha256 ?? ref.componentSha256)) continue
    const producer = componentSupplier(run, ref, records, metadataOnly)
    if (!producer) {
      const issue = { kind: 'revoked' as const, sourceRunId: ref.sourceRunId,
        reason: '无法核实复用组件的来源版本 ' + ref.sourceRunId + ' 或原交付包。' }
      result.hardBlocks.push(issue)
      result.revokedBlocks.push(issue)
      result.outboundRestricted = true
      continue
    }
    const source = directAuthority(producer.source, records, scope, includeSession, [producer.skill])
    // Availability follows the verified ZIP. A failure of a different
    // installation never changes the rights to this component's material.
    result.hardBlocks.push(...source.hardBlocks)
    result.revokedBlocks.push(...source.revokedBlocks)
    result.distributionRestrictions.push(...source.distributionRestrictions)
    result.outboundRestricted ||= source.outboundRestricted
  }
  return result
}

// Check direct grants on this producer. Do not walk the parent/baseline tree.
function directAuthority(
  run: AuthorityRun,
  records: AuthorityRecords | undefined,
  scope: ExportScope,
  includeSession: boolean,
  selected = run.skills ?? (run.skill ? [run.skill] : []),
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
    run.conversation?.messages.some(m => m.runId === run.id && !m.afterClosingCutoff &&
      (m.withdrawnAt !== undefined || !m.allowOutboundSearch)),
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

  if (run.stage === 'ready' && run.delivery) {
    const { candidate, configuration } = run.delivery
    const skills = run.skills ?? (run.skill ? [run.skill] : [])
    if ((candidate !== undefined && candidate !== run.selectedAttempt) ||
        (configuration && configuration !== hash('sha256', JSON.stringify(skills.map(deployedComponentDigest))))) {
      addHard({ sourceRunId: runId, kind: 'revoked', reason: '交付记录与锁定候选或组件摘要不符，无法核实该版本。' })
    }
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

  const trialIssue = componentLicenseIssue(selected, records, 'trial', run)
  if (trialIssue) addHard({ sourceRunId: runId, kind: 'revoked', reason: trialIssue })
  const exportIssue = componentLicenseIssue(selected, records, scope, run)
  if (exportIssue) addDist({ sourceRunId: runId, kind: 'distribution_restricted', reason: exportIssue })
  if (scope !== 'self') for (const skill of selected) {
    for (const source of reuseSources(skill)) {
      if (needsLicenseReview(scopeOrigin(source, run))) continue
      const reason = sourceSharingIssue(source.origin, skill.name, scope)
      if (reason) addDist({ sourceRunId: runId, kind: 'distribution_restricted', reason })
    }
  }
  if (!includeSession) return { hardBlocks, revokedBlocks, distributionRestrictions, outboundRestricted }

  // Session history and knowledge include development material. Its original
  // use and disclosure restrictions still govern every read and resend.
  for (const g of run.materialGroups ?? []) {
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
  for (const group of run.materialGroups ?? []) {
    if (!group.sourceRunId) continue
    const origin = groupOrigin(run, group, records)
    const sourceRunId = group.sourceRunId
    if (!origin || origin.original.revokedAt !== undefined) {
      outboundRestricted = true
      addHard({ sourceRunId, kind: 'revoked', groupId: group.id,
        reason: `来源版本 ${sourceRunId} 的材料组「${group.label}」已被撤权或原件授权无法核实。` })
    } else {
      if (groupRestrictsSearch(run, origin.original)) outboundRestricted = true
      if (!origin.original.allowDistribution) addDist({ sourceRunId, kind: 'distribution_restricted', groupId: group.id,
        reason: `来源版本 ${sourceRunId} 的材料组「${group.label}」未获得分发授权。` })
    }
  }
  return { hardBlocks, revokedBlocks, distributionRestrictions, outboundRestricted }
}

// Apply the source permissions of the selected components to a local installation.
export function effectiveComponentOutbound(
  run: AuthorityRun, records: AuthorityRecords = {}, env: NodeJS.ProcessEnv = process.env,
) {
  const policy = effectiveOutboundPolicy(run, records, env)
  for (const ref of run.reusedComponentSources ?? []) {
    const source = componentSupplier(run, ref, records)
    restrict(policy, source && effectiveOutboundPolicy(source.source, records, env))
  }
  return policy
}

// Only information available in the development session contributes to its outbound policy.
export function effectiveSessionOutbound(
  run: AuthorityRun | undefined,
  records: AuthorityRecords = {},
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!run) return effectiveOutboundPolicy(undefined, records, env)
  const policy = effectiveComponentOutbound(run, records, env)
  const merge = (groupId?: string, producer?: string) => {
    restrict(policy, effectiveMaterialOutbound(run, groupId, records, producer, env))
  }
  for (const group of run.materialGroups ?? []) {
    if (!group.sourceRunId || isMaterialGroupRevokedLive(run, group.id, records)) continue
    merge(group.id)
  }
  for (const row of run.comparisons ?? []) {
    if (!row.sourceRunId && !row.reusedExecutions) continue
    const access = comparisonAccess(run, row, records)
    if (access.policy.usable) restrict(policy, access.outbound)
  }
  const sources = new Set([run.researchGoalRunId])
  for (const message of run.conversation?.messages ?? []) {
    if (message.runId === run.id && !message.afterClosingCutoff) sources.add(message.originRunId)
  }
  for (const id of sources) if (id && id !== run.id) merge(undefined, id)
  return policy
}

// Invalidate saved transcripts on loss of an actual input or reused answer.
export function sessionRevocations(run: Run, records?: AuthorityRecords) {
  const groups = (run.materialGroups ?? [])
    .filter(g => didSessionReadGroup(run, g.id) && isMaterialGroupRevokedLive(run, g.id, records))
    .map(g => g.id).sort()
  const answers = (run.comparisons ?? [])
    .filter(row => (row.sourceRunId || row.reusedExecutions) && !resolveComparisonSource(run, row, records).usable)
    .map(row => [row.sourceRunId, row.caseId, row.executionIds?.candidate, row.executionIds?.original]).sort()
  const messages = (run.conversation?.messages ?? [])
    .filter(m => m.runId === run.id && !m.afterClosingCutoff && m.withdrawnAt !== undefined)
    .map(m => m.id).sort()
  return { groups, answers, messages }
}

export function canRecallOutbound(source: AuthorityRun, target: AuthorityRun, records?: AuthorityRecords) {
  const from = effectiveSessionOutbound((source.id && records?.get?.(source.id)) || source, records)
  const to = effectiveSessionOutbound((target.id && records?.get?.(target.id)) || target, records)
  if (to.remoteModel && !from.remoteModel) return false
  if (!to.toolNetwork) return true
  if (!from.toolNetwork) return false
  return to.research === false || (from.research !== false && (!to.hostedSearch || from.hostedSearch))
}

// Determine whether a development/acceptance session has ingested material whose policy
// does not permit agent-initiated outbound search/download.
export function hasRestrictedSessionMaterial(
  run?: AuthorityRun,
  records?: AuthorityRecords,
): boolean {
  return !!run && resolveRunAuthority(run, records).outboundRestricted
}

type SearchAttachment = {
  groupId: string
  caseId?: string
  output?: true
  range?: [number, number]
  name: string
  encoding: 'base64' | 'utf8'
  bytes: number
  sha256: string
}

type SearchText = { expected?: string; scoring?: unknown; service?: unknown }
type SearchContext = SearchText & {
  allowed: true
  goal?: string
  dailyRequest?: string
  reference?: string
  trial?: string
  cases: (SearchText & { id: string; groupId: string; prompt?: string })[]
  messages: { id: string; sequence?: number; text: string }[]
  attachments?: SearchAttachment[]
}

// Resolve the submitted revision instead of any trial later created by an
// agent. Original case IDs, file names and ranges come only from the grant.
export function outboundAuthorizedContext(
  run: Run,
  records?: AuthorityRecords & Partial<Pick<Records, 'requirements'>>,
  env: NodeJS.ProcessEnv = process.env,
  destination?: { remoteModel: boolean; hostedSearch?: boolean },
): SearchContext | { allowed: false; reason: string } {
  if (isSnapshotArchived(run)) {
    return { allowed: false, reason: '该记录来自历史快照归档，已排除自动外发检索。' }
  }
  const allowed = (policy: OutboundPolicy) => policy.toolNetwork && policy.research !== false &&
    (!destination?.remoteModel || policy.remoteModel) && (!destination?.hostedSearch || policy.hostedSearch)
  if (!allowed(effectiveOutboundPolicy(run, records, env))) {
    return { allowed: false, reason: '当前委托或直接控制已停用该联网检索通道。' }
  }
  const result: SearchContext = { allowed: true, cases: [], messages: [] }
  const origin = run.researchGoalRunId ? records?.get?.(run.researchGoalRunId, run.projectId) : run
  if (origin?.goalAllowOutboundSearch && !isSnapshotArchived(origin) &&
      !isMaterialGroupRevokedLive(origin, rootInputs, records) &&
      !isMaterialGroupRevokedLive(run, rootInputs, records) &&
      allowed(effectiveMaterialOutbound(run, rootInputs, records ?? {}, origin.id, env)) &&
      origin.goal?.trim() && !researchSecret(origin.goal)) result.goal = origin.goal
  const groups = (run.materialGroups ?? []).filter(group => group.allowOutboundSearch || group.searchInputs?.length)
  const submitted = groups.length ? records?.requirements?.(run) : undefined
  for (const group of groups) {
    const upstream = groupOrigin(run, group, records)
    if (!upstream || isSnapshotArchived(upstream.source) || isMaterialGroupRevokedLive(run, group.id, records) ||
        !allowed(effectiveMaterialOutbound(run, group.id, records ?? {}, undefined, env))) continue
    // The grant on this revision covers its originals only. A new grant does
    // not make the supplier's past discussions or generated inputs public.
    const original = submitted?.materialGroups?.find(g => g.id === group.id)
    if (group.sourceRunId && !upstream.original.allowOutboundSearch && !upstream.original.searchInputs?.length &&
        !original?.allowOutboundSearch && !original?.searchInputs?.length) continue
    const primary = group.id === rootInputs ? submitted ?? { dailyRequest: run.dailyRequest, reference: run.reference } : undefined
    const cases = submitted ? original?.cases ?? []
      : (run.developmentCases ?? []).filter(c => c.groupId === group.id)
        .map(c => ({ ...c.case, id: c.id }))
    for (const { ref, value } of searchInventory(primary, cases)) {
      const selection = group.allowOutboundSearch ? ref : group.searchInputs?.find(item => sameInput(item, ref))
      if (!selection) continue
      const raw = ifFilesAvailable(value)
      const content = typeof raw === 'string' ? selectedText(raw, selection.range) : raw
      if (content === undefined || researchSecret(content)) continue
      const { field, caseId, file } = ref
      if (file && typeof content === 'string') {
        const task = caseId ? cases.find(item => item.id === caseId)?.fileTask : submitted?.fileTask
        const encoding = task?.encodings?.[file] ?? 'utf8'
        const data = Buffer.from(content, encoding)
        if (researchSecret(file) || researchSecret(data.toString('utf8').replaceAll('\0', ''))) continue
        ;(result.attachments ??= []).push({
          groupId: group.id, ...(caseId && { caseId }), name: file, encoding,
          ...(field === 'output' && { output: true }), ...(selection.range && { range: selection.range }),
          bytes: data.length, sha256: hash('sha256', data),
        })
      } else if (caseId) {
        let entry = result.cases.find(item => item.groupId === group.id && item.id === caseId)
        if (!entry) result.cases.push(entry = { id: caseId, groupId: group.id })
        Object.assign(entry, { [field === 'trial' ? 'prompt' : field]: content })
      } else Object.assign(result, { [field]: content })
    }
  }
  for (const m of run.conversation?.messages ?? []) {
    if (m.runId !== run.id || !m.allowOutboundSearch || m.withdrawnAt !== undefined ||
        m.afterClosingCutoff || !m.text.trim() || researchSecret(m.text)) continue
    if (m.originRunId && m.originRunId !== run.id) {
      const source = records?.get?.(m.originRunId, run.projectId)
      if (!source || source.id !== m.originRunId || isSnapshotArchived(source) ||
          !allowed(effectiveOutboundPolicy(source, records, env))) continue
      const original = source.conversation?.messages.find(item => item.id === m.id && item.runId === source.id)
      if (!original?.allowOutboundSearch || original.withdrawnAt !== undefined || original.text !== m.text) continue
    }
    result.messages.push({ id: m.id, ...(m.sequence !== undefined && { sequence: m.sequence }), text: m.text })
  }
  if (result.goal || result.trial || result.reference || result.dailyRequest || result.expected || result.scoring ||
      result.service || result.attachments?.length || result.cases.length || result.messages.length) return result
  return { allowed: false, reason: '当前没有获准用于联网检索的目标、消息或研发原件。' }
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
  const policy = effectiveSessionOutbound(run, records, env)
  if (!policy.toolNetwork || policy.research === false) {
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

// Agent-supplied requirements can contain material from the current session.
// Predetermined declarations from trusted components use their own source grant.
export function checkSessionDependencies(run: Run, records?: AuthorityRecords, packages: string[] = []) {
  const current = records?.get?.(run.id) ?? run
  if (isSnapshotArchived(current) || !effectiveSessionOutbound(current, records).toolNetwork)
    return { allowed: false as const, reason: '当前委托或来源已停止联网取包。' }
  if (run.sessionOutboundTainted || hasRestrictedSessionMaterial(current, records))
    return restrictedLookup(current, 'analysis', packages)
  return { allowed: true as const }
}

export function hostedSearchPermitted(
  run: AuthorityRun | undefined,
  records: AuthorityRecords | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isSnapshotArchived(run)) return false
  const policy = effectiveSessionOutbound(run, records, env)
  if (!policy.toolNetwork || policy.research === false || !policy.hostedSearch) return false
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

export function canRunIsolatedUse(
  run: AuthorityRun,
  records?: AuthorityRecords,
): { allowed: true } | { allowed: false; reason: string } {
  const { revokedBlocks } = resolvePackageAuthority(run, records)
  if (revokedBlocks.length) {
    return { allowed: false, reason: `${revokedBlocks[0]!.reason}，已阻止隔离执行。` }
  }
  return { allowed: true }
}

// Plan Section 6.3: Packaging & delivery gate.
export function canDeliverRun(
  run: AuthorityRun,
  records?: AuthorityRecords,
): { allowed: true; distributionRestricted?: string } | { allowed: false; reason: string } {
  const { hardBlocks, revokedBlocks, distributionRestrictions } = resolvePackageAuthority(run, records)
  const runId = run.id ?? ''
  if (revokedBlocks.length) {
    const block = revokedBlocks[0]!
    const fromOther = block.sourceRunId && block.sourceRunId !== runId
    return {
      allowed: false,
      reason: (fromOther ? '来源版本 ' + block.sourceRunId + ' 的有效撤权已阻止交付：' : '已阻止交付：') + block.reason,
    }
  }
  if (hardBlocks.length) return { allowed: true, distributionRestricted: hardBlocks[0]!.reason }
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

// Personal self-download and local library access.
// Excludes trial-only / non-distributable materials used to build the bundle, direct revocations,
// explicit user export blocks and missing required installation checks.
export function canSelfDownload(
  run: AuthorityRun,
  records?: AuthorityRecords,
): { allowed: true } | { allowed: false; reason: string } {
  return canExport(run, records, 'self')
}

function canExport(
  run: AuthorityRun, records: AuthorityRecords | undefined, scope: ExportScope, options?: AuthorityOptions,
): { allowed: true } | { allowed: false; reason: string } {
  const { hardBlocks, distributionRestrictions } = resolvePackageAuthority(run, records, scope, options)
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
  const restriction = packageUseRestriction(run, scope === 'self' ? 'self' : 'share')
  if (restriction) return { allowed: false, reason: restriction + '已阻止导出。' }
  return { allowed: true }
}

const RESTRICTIVE_LICENSE_PATTERN =
  /^(?:unknown|unlicensed|noassertion|none|n\/a|proprietary|private|internal|restricted|confidential|trial[-_\s]?only|non[-_\s]?commercial|no[-_\s]?redistribution|all\s+rights\s+reserved|conflict|see\s+license|custom)$/i

export function sourceSharingIssue(
  source: { trialOnly?: true; license?: string; source?: string },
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
  return canExport(run, records, targetScope)
}

// A library entry contains one component. Check the actual assembly for
// its transitive dependencies while verifying the full producing archive.
export function canExportEntry(
  run: Run, records: AuthorityRecords | undefined, scope: ExportScope, digest: string | undefined, metadataOnly: boolean,
): { allowed: true } | { allowed: false; reason: string } {
  const skills = run.skills ?? (run.skill ? [run.skill] : [])
  if (!skills.length) return canExport(run, records, scope, { metadataOnly })
  const root = skills.find(skill => componentDigest(skill) === digest)
  if (!root) return { allowed: false, reason: '组件与来源版本不匹配，请核实交付包。' }
  const selected = new Set([root])
  const byName = new Map(skills.map(skill => [skill.name, skill]))
  for (const skill of selected) {
    for (const edge of skill.requires ?? []) {
      const provider = byName.get(edge.name)
      if (!provider && edge.optional) continue
      if (!provider || (edge.sha256 && componentDigest(provider) !== edge.sha256))
        return { allowed: false, reason: '无法核实来源版本中的依赖 ' + edge.name + '。' }
      selected.add(provider)
    }
  }
  return canExport(run, records, scope, { selected: [...selected], metadataOnly })
}

function packageUseRestriction(run: AuthorityRun, use: PackageUse): string | undefined {
  if (run.stage !== 'ready') return
  const delivery = run.delivery
  const restriction = packageRestriction(delivery, use)
  if (restriction) return restriction
  // Check the actual package so that partial reports cannot hide a runtime or entry.
  const report = delivery?.report
  const skills = run.skills ?? (run.skill ? [run.skill] : [])
  if (needsTerminal(skills) && report?.terminal.status !== 'pass') return '缺少随包脚本所需的终端检查。'
  const declared = selectedEntries(run)
  const { entries, usageUnknown } = deliveryTargets(skills, [], declared)
  const required = entries.filter(row => row.required)
  if (required.length !== skills.filter(declaredEntryKind).length + Object.values(declared ?? {}).flat().length)
    return '无法核实本版必需入口与随包文件的对应关系。'
  if (use !== 'self' && usageUnknown?.some(name => !report?.usageUnknown?.includes(name)))
    return '缺少随包脚本用途未核实的记录。'
  for (const { component, entry, kind } of required) {
    const row = report?.entries.find(e => e.required && e.component === component && e.entry === entry && e.kind === kind)
    if (!row)
      return '缺少必需入口的验装记录（' + component + '/' + entry + '）。'
    if (use === 'self') continue
    const binding = run.deliveryProbes?.find(b => b.candidate === run.selectedAttempt && b.component === component && b.entry === entry)
    if (binding && (!row.registered || row.probeSha256 !== binding.sha256))
      return '缺少已登记的入口检查记录（' + component + '/' + entry + '）。'
  }
}

// Plan Section 6.3: Local project selection — decoupled from public-release block
// and business recommendation; checks direct revocations and required install health.
export function canSelectForProject(
  run: AuthorityRun,
  records?: AuthorityRecords,
): { allowed: true } | { allowed: false; reason: string } {
  const { revokedBlocks, distributionRestrictions } = resolvePackageAuthority(run, records)
  if (revokedBlocks.length) {
    return { allowed: false, reason: `${revokedBlocks[0]!.reason}，已阻止选用该版本。` }
  }
  const restriction = distributionRestrictions[0]?.reason ?? packageUseRestriction(run, 'select')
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
  const { revokedBlocks } = resolvePackageAuthority(run, records)
  if (revokedBlocks.length) {
    return { allowed: false, reason: `${revokedBlocks[0]!.reason}，不能作为对照基线。` }
  }
  return { allowed: true }
}
