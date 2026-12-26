import type { AcceptanceCase, Answer, Run, StartRequest, Verdict } from '../contract.ts'
import type { FieldAction } from './field/choice-contract.ts'
import type { FieldLink, OpinionAuthor, OpinionPurpose, OpinionTarget, OpinionValidity, OriginalRef } from './field/types.ts'

// Plan Section 4.1: strictly two material purposes — shared development and isolated user-only verification.
export type MaterialPurpose = 'development' | 'user_only'
export type MaterialReleaseTiming = 'immediate' | 'explicit_user_share'

export interface MaterialGroupInput {
  id: string
  label?: string
  purpose: MaterialPurpose
  mandatory?: boolean
  allowOutboundSearch?: boolean
  allowDistribution?: boolean
  cases?: AcceptanceCase[]
}

export interface MaterialGroupPolicy {
  id: string
  label: string
  purpose: MaterialPurpose
  releaseTiming: MaterialReleaseTiming
  mandatory: boolean
  allowOutboundSearch: boolean
  allowDistribution: boolean
  caseCount: number
  sharedCaseIds?: string[]
  revokedAt?: number
  revokedReason?: string
}

export interface DevelopmentCaseRecord {
  id: string
  groupId: string
  case: AcceptanceCase
  sharedFromUserVerification?: {
    sourceRunId: string
    sourceGroupId: string
    sourceCaseId: string
    sharedAt: number
    includeResult: boolean
    note?: string
  }
}

export interface SharedUserArtifactInfo {
  path: string
  bytes: number
  encoding?: 'base64'
  sha256: string
}

export interface SharedUserMaterialRecord {
  id: string
  sourceRunId: string
  groupId: string
  caseId: string
  sharedAt: number
  sharedBy: 'user'
  includeResult: boolean
  note?: string
  case: AcceptanceCase
  originalAvailable?: boolean
  // True when shared after this run's bundle was already packaged; feeds subsequent runs
  // without retroactively restricting the already-built original bundle (Plan §5.3).
  sharedAfterPackaging?: boolean
  sharedResult?: Pick<
    UserVerificationResult,
    'status' | 'reason' | 'targetKind' | 'targetCandidate' | 'archiveSha256' | 'executionId' | 'baselineExecutionId' | 'checkedAt' | 'method'
  > & {
    answerOutput?: string
    answerOutputLength?: number
    answerOutputTruncated?: boolean
    answerOutputSha256?: string
    baselineOutputLength?: number
    answerArtifacts?: Record<string, string>
    artifactInventory?: SharedUserArtifactInfo[]
    baselineArtifactInventory?: SharedUserArtifactInfo[]
    hasBaselineAnswer?: boolean
  }
}

export interface SharedUserOriginalRecord {
  shareId: string
  sourceRunId: string
  groupId: string
  caseId: string
  sharedAt: number
  sharedBy: 'user'
  includeResult: boolean
  note?: string
  case: AcceptanceCase
  result?: {
    status: UserVerificationResult['status']
    reason: string
    targetKind: UserVerificationResult['targetKind']
    targetCandidate?: number
    archiveSha256?: string
    executionId?: string
    baselineExecutionId?: string
    checkedAt: number
    method: UserVerificationResult['method']
    originalVerdict?: Verdict
    candidateVerdict?: Verdict
    original?: Answer
    candidate?: Answer
  }
}

export interface MaterialRecipientDisclosure {
  groupId: string
  label: string
  purpose: MaterialPurpose
  releaseTiming: MaterialReleaseTiming
  caseCount: number
  sharedCaseCount?: number
  revokedAt?: number
  recipients: {
    roles: ('author' | 'reviewer' | 'user_verifier' | 'user')[]
    models: ('planner' | 'actor' | 'grader' | 'reviewer')[]
    externalServices: string[]
  }
  notes: string
}

export interface MaterialReceipt {
  effectiveAt: number
  groups: MaterialRecipientDisclosure[]
}

export interface OutboundPolicy {
  remoteModel: boolean
  toolNetwork: boolean
  hostedSearch: boolean
  updatedAt?: number
  updatedBy?: 'commission' | 'user_control'
}

export interface UserVerificationCaseRecord {
  id: string
  groupId: string
  index: number
  mandatory: boolean
  case: AcceptanceCase
}

export interface UserVerificationResult {
  caseId: string
  groupId: string
  index: number
  mandatory: boolean
  status: 'pass' | 'fail' | 'uncertain' | 'blocked' | 'unmeasured'
  reason: string
  targetKind: 'candidate' | 'baseline' | 'bare' | 'reused_bundle'
  targetCandidate?: number
  archiveSha256?: string
  executionId?: string
  baselineExecutionId?: string
  originalVerdict?: Verdict
  candidateVerdict?: Verdict
  original?: Answer
  candidate?: Answer
  checkedAt: number
  method: 'deterministic' | 'model_graded' | 'blocked'
  blockReason?: string
}

export interface UserVerificationReport {
  runId: string
  targetKind: 'candidate' | 'baseline' | 'bare' | 'reused_bundle'
  targetCandidate?: number
  archiveSha256?: string
  completedAt: number
  status: 'passed' | 'failed' | 'incomplete' | 'blocked'
  mandatoryPassed: number
  mandatoryFailed: number
  mandatoryUnmeasured: number
  optionalPassed?: number
  optionalFailed?: number
  optionalUnmeasured?: number
  recommendationConstrained: boolean
  constraintReason?: string
  results: UserVerificationResult[]
}

export interface ViewMeta {
  source: string
  sequence: number
  authGeneration: number
}

export interface OperationCheck {
  allowed: boolean
  reason?: string
  code?: string
}

export interface OperationPermissions {
  isolatedUse: OperationCheck
  selfDownload: OperationCheck
  reportDownload: OperationCheck
  selectForProject: OperationCheck
  shareProject: OperationCheck
  releasePublic: OperationCheck
  regrade: OperationCheck
  useAsBaselineAuto: OperationCheck
  useAsBaselineExplicit: OperationCheck
}

export interface ExecutionReuseConditions {
  inputDigest?: string
  environmentDigest?: string
  componentsDigest?: string
  harness?: string
  harnessVersion?: string
  model?: string
  note?: string
}

export interface ExecutionReuseRef {
  sourceRunId: string
  executionId: string
  reusedAt: number
  conditions: ExecutionReuseConditions
}

export interface OpinionEvidenceRef {
  caseId?: string
  comparison?: number
  side?: 'original' | 'candidate'
  repeat?: number
  executionId?: string
  sourceRunId?: string
  criteriaVersion?: string
  evaluationVersion?: string
  observation?: string
}

export interface ProjectedOpinion {
  id: string
  at?: number
  author: OpinionAuthor
  purpose: OpinionPurpose
  target?: OpinionTarget
  condition?: string
  action?: FieldAction
  assessment?: 'meets' | 'violates' | 'undetermined'
  decision?: 'adopt' | 'keep' | 'alternatives' | 'no_selection' | 'clarify'
  text: string
  authorNote?: string
  limitations?: string[]
  links?: FieldLink[]
  evidenceRefs?: OpinionEvidenceRef[]
  originalRefs?: OriginalRef[]
  supersedes?: string
  rebuts?: string
  validity: OpinionValidity
  validityReason?: string
  supersededBy?: string
  invalidatedFacts?: string[]
  source: 'selection_rationale' | 'field_finding' | 'opinion_revision'
}

export interface OpinionRevision {
  id: string
  at: number
  author: OpinionAuthor
  supersedes?: string
  rebuts?: string
  area?: OpinionPurpose
  target?: OpinionTarget
  action?: FieldAction
  condition?: string
  basis: string
  decision?: 'adopt' | 'keep' | 'alternatives' | 'no_selection' | 'clarify'
  evidenceRefs?: OpinionEvidenceRef[]
  originalRefs?: OriginalRef[]
  limitations: string[]
  trigger?: 'supplement' | 'regrade' | 'user_verification' | 'manual_review' | 'correction' | 'rebuttal'
}

export interface RestoreContinuity {
  mode: 'continuous' | 'snapshot'
  backupId: string
  backupCreatedAt: number
  restoredAt: number
  // Snapshot restores are immutable read-only archives (no per-run unlock per Plan §3.3 & §7.2).
  archived: boolean
  unverifiedIndependence: boolean
  restoredRunIds?: string[]
  reason?: string
}

export interface PostHocEvaluationRecord {
  attachedAt: number
  priorInspectedAt?: number
  priorBlind: false
  reason: string
}

export interface SampleProvenance {
  id: string
  source: 'user' | 'agent' | 'reviewer' | 'history'
  groupId?: string
  planId?: string
  planVersion?: number
  committedAt?: number
  addedAt: number
  scored: boolean
  postHoc?: boolean
}

export const materialPurposes: readonly MaterialPurpose[] = ['development', 'user_only'] as const

export function isMaterialPurpose(value: unknown): value is MaterialPurpose {
  return value === 'development' || value === 'user_only'
}

export function releaseTimingFor(purpose: MaterialPurpose): MaterialReleaseTiming {
  return purpose === 'development' ? 'immediate' : 'explicit_user_share'
}

export function defaultOutboundPolicy(env: NodeJS.ProcessEnv = process.env): OutboundPolicy {
  const researchOff = env.HG_CUSTOMIZATION_RESEARCH?.trim().toLowerCase() === 'off'
  const searchProvider = env.HG_CUSTOMIZATION_SEARCH_PROVIDER?.trim().toLowerCase()
  return {
    remoteModel: true,
    toolNetwork: !researchOff,
    hostedSearch: !researchOff && searchProvider === 'native',
    updatedAt: Date.now(),
    updatedBy: 'commission',
  }
}

export function resolveOutboundPolicy(
  requested?: Partial<OutboundPolicy>,
  previous?: OutboundPolicy,
  env: NodeJS.ProcessEnv = process.env,
): OutboundPolicy {
  const base: OutboundPolicy = previous ? { ...previous } : defaultOutboundPolicy(env)
  if (!requested) return base
  return {
    remoteModel: requested.remoteModel ?? base.remoteModel,
    toolNetwork: requested.toolNetwork ?? base.toolNetwork,
    hostedSearch: requested.hostedSearch ?? base.hostedSearch,
    updatedAt: Date.now(),
    updatedBy: requested.updatedBy ?? 'commission',
  }
}

export function normalizeMaterialGroups(
  input: Pick<
    StartRequest,
    | 'trial'
    | 'fileTask'
    | 'reference'
    | 'validation'
    | 'additionalValidations'
    | 'validationPurpose'
    | 'materialGroups'
    | 'outboundPolicy'
  >,
  previous?: Pick<
    Run,
    | 'materialGroups'
    | 'outboundPolicy'
    | 'developmentCases'
  >,
  _keyOf?: (prompt: string, fileTask?: AcceptanceCase['fileTask']) => string,
): {
  groups: MaterialGroupPolicy[]
  userOnlyCases: UserVerificationCaseRecord[]
  developmentExtraCases: DevelopmentCaseRecord[]
} {
  const groups: MaterialGroupPolicy[] = []
  const userOnlyCases: UserVerificationCaseRecord[] = []
  const developmentExtraCases: DevelopmentCaseRecord[] = []

  // Validate unique non-empty IDs across ALL declared materialGroups before extracting overrides.
  const declaredIds = new Set<string>()
  for (const raw of input.materialGroups ?? []) {
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!id || declaredIds.has(id)) {
      throw new Error(`材料分组编号重复或无效：${raw.id}`)
    }
    declaredIds.add(id)
  }

  const priorById = new Map((previous?.materialGroups ?? []).map(g => [g.id, g]))

  const prevDev = priorById.get('development-inputs')
  const explicitDevOverride = (input.materialGroups ?? []).find(g => g.id.trim() === 'development-inputs')
  if (explicitDevOverride && explicitDevOverride.purpose !== 'development') {
    throw new Error('研发默认分组 development-inputs 的用途必须为 development。')
  }
  if (explicitDevOverride && prevDev?.revokedAt !== undefined) {
    throw new Error('材料分组 development-inputs 在上一版本已被撤权，续作不能静默恢复权限。')
  }
  const devRevoked = prevDev?.revokedAt !== undefined
  const devAllowOutbound = devRevoked
    ? false
    : explicitDevOverride?.allowOutboundSearch !== undefined
      ? explicitDevOverride.allowOutboundSearch
      : false
  const devAllowDistribution = devRevoked
    ? false
    : explicitDevOverride?.allowDistribution !== undefined
      ? explicitDevOverride.allowDistribution
      : prevDev?.allowDistribution ?? true
  groups.push({
    id: 'development-inputs',
    label: explicitDevOverride?.label?.trim() || prevDev?.label || '研发共享示例与背景资料',
    purpose: 'development',
    releaseTiming: 'immediate',
    mandatory: false,
    allowOutboundSearch: devAllowOutbound,
    allowDistribution: devAllowDistribution,
    caseCount: (input.trial?.trim() || input.fileTask ? 1 : 0) + (explicitDevOverride?.cases?.length ?? 0),
    ...(devRevoked && {
      revokedAt: prevDev.revokedAt,
      ...(prevDev.revokedReason !== undefined && { revokedReason: prevDev.revokedReason }),
    }),
  })
  if (explicitDevOverride?.cases?.length) {
    explicitDevOverride.cases.forEach((item, idx) => {
      developmentExtraCases.push({ id: `development-inputs#${idx + 1}`, groupId: 'development-inputs', case: item })
    })
  }

  // Convenience validation + additionalValidations fields.
  // Separately submitted cases default to `user_only` unless explicitly declared `development`
  // via `validationPurpose` (never guessed from content similarity per Plan §3.1 & §7.2).
  const retainedList: AcceptanceCase[] = []
  if (input.validation) retainedList.push(input.validation)
  if (input.additionalValidations?.length) retainedList.push(...input.additionalValidations)

  if (retainedList.length) {
    const purpose: MaterialPurpose = input.validationPurpose ?? 'user_only'
    const groupId = 'validation-cases'
    const prevGroup = priorById.get(groupId)
    if (prevGroup?.revokedAt !== undefined) {
      throw new Error('材料分组 validation-cases 在上一版本已被撤权，续作不能静默恢复权限；请另建分组并重新授权。')
    }
    if (prevGroup?.purpose === 'user_only' && purpose === 'development') {
      throw new Error('材料分组 validation-cases 在上一版本为 user_only，续作不能静默将其放宽为 development。')
    }
    const prevDevGroup =
      prevGroup?.purpose === 'development' && prevGroup.revokedAt === undefined ? prevGroup : undefined
    const group: MaterialGroupPolicy = {
      id: groupId,
      label: purpose === 'development' ? '研发共享用例' : '用户单独核验材料',
      purpose,
      releaseTiming: releaseTimingFor(purpose),
      mandatory: purpose === 'user_only',
      allowOutboundSearch: purpose === 'development' ? (prevDevGroup?.allowOutboundSearch ?? false) : false,
      allowDistribution: purpose === 'development' ? (prevDevGroup?.allowDistribution ?? true) : false,
      caseCount: retainedList.length,
    }
    groups.push(group)
    retainedList.forEach((item, idx) => {
      const caseId = item.id?.trim() || `${group.id}#${idx + 1}`
      if (purpose === 'user_only') {
        userOnlyCases.push({
          id: caseId,
          groupId: group.id,
          index: userOnlyCases.length + 1,
          mandatory: true,
          case: item,
        })
      } else {
        developmentExtraCases.push({ id: caseId, groupId: group.id, case: item })
      }
    })
  }

  // Explicit per-group materials (can mix development and user_only in one commission).
  const seenIds = new Set(groups.map(g => g.id))
  for (const raw of input.materialGroups ?? []) {
    const id = raw.id.trim()
    if (id === 'development-inputs') continue
    if (!id || seenIds.has(id)) {
      throw new Error(`材料分组编号重复或无效：${raw.id}`)
    }
    if (!isMaterialPurpose(raw.purpose)) {
      throw new Error(`材料分组 ${id} 的用途无效，仅支持 development 或 user_only。`)
    }
    const prevGroup = priorById.get(id)
    if (prevGroup?.revokedAt !== undefined) {
      throw new Error(`材料分组 ${id} 在上一版本已被撤权，续作不能静默恢复权限；请另建分组并重新授权。`)
    }
    if (prevGroup?.purpose === 'user_only' && raw.purpose === 'development') {
      throw new Error(`材料分组 ${id} 在上一版本为 user_only，续作不能将其用途静默放宽为 development。`)
    }
    seenIds.add(id)
    const cases = raw.cases ?? []
    const mandatory = raw.mandatory ?? (raw.purpose === 'user_only')
    const allowOutboundSearch =
      raw.purpose === 'development'
        ? (raw.allowOutboundSearch ?? prevGroup?.allowOutboundSearch ?? false)
        : false
    const allowDistribution =
      raw.purpose === 'development'
        ? (prevGroup?.allowDistribution === false
            ? false
            : (raw.allowDistribution ?? prevGroup?.allowDistribution ?? true))
        : false
    const group: MaterialGroupPolicy = {
      id,
      label: raw.label?.trim() || id,
      purpose: raw.purpose,
      releaseTiming: releaseTimingFor(raw.purpose),
      mandatory,
      allowOutboundSearch,
      allowDistribution,
      caseCount: cases.length,
    }
    groups.push(group)
    cases.forEach((item, idx) => {
      const caseId = item.id?.trim() || `${id}#${idx + 1}`
      if (raw.purpose === 'user_only') {
        userOnlyCases.push({
          id: caseId,
          groupId: id,
          index: userOnlyCases.length + 1,
          mandatory,
          case: item,
        })
      } else {
        developmentExtraCases.push({ id: caseId, groupId: id, case: item })
      }
    })
  }

  return { groups, userOnlyCases, developmentExtraCases }
}

export function buildMaterialReceipt(
  groups: MaterialGroupPolicy[],
  outbound: OutboundPolicy,
  options: { remotePlanner?: boolean; remoteActor?: boolean; searchLabel?: string } = {},
): MaterialReceipt {
  const effectiveAt = Date.now()
  return {
    effectiveAt,
    groups: groups.map((group) => {
      const sharedCaseCount = group.sharedCaseIds?.length ?? 0
      const meta = {
        groupId: group.id,
        label: group.label,
        purpose: group.purpose,
        releaseTiming: group.releaseTiming,
        caseCount: group.caseCount,
        ...(sharedCaseCount > 0 && { sharedCaseCount }),
        ...(group.revokedAt !== undefined && { revokedAt: group.revokedAt }),
      }
      if (group.revokedAt !== undefined) {
        return {
          ...meta,
          recipients: { roles: ['user'], models: [], externalServices: [] },
          notes: `该材料组已被撤权（${group.revokedReason || '用户撤回授权'}），已阻止受影响的新读取、外发与分发。`,
        }
      }
      const externalServices: string[] = []
      if (outbound.remoteModel) {
        if (options.remotePlanner !== false && group.purpose === 'development')
          externalServices.push('定制/验收远端模型')
        if (options.remoteActor !== false) externalServices.push('答题远端模型')
      }
      if (group.purpose === 'development' && group.allowOutboundSearch && outbound.toolNetwork) {
        externalServices.push(options.searchLabel ? `联网检索（${options.searchLabel}）` : '联网检索与公开下载')
      }
      if (group.purpose === 'development' && group.allowOutboundSearch && outbound.hostedSearch) {
        externalServices.push('模型供应商托管搜索')
      }
      if (group.purpose === 'development') {
        return {
          ...meta,
          recipients: {
            roles: ['author', 'reviewer', 'user'],
            models: ['planner', 'actor', 'grader', 'reviewer'],
            externalServices,
          },
          notes: group.allowOutboundSearch
            ? '研发共享材料：主 Agent 与验收 Agent 均可按需查阅原件，允许在当前联网授权范围内配合检索。'
            : '研发共享材料：主 Agent 与验收 Agent 均可按需查阅原件；禁止将该组材料传入外部搜索，受限会话仅可由独立干净联网会话凭获准线索检索公开资料与插件。',
        }
      }
      return {
        ...meta,
        recipients: {
          roles: ['user_verifier', 'user'],
          models: ['actor', 'grader'],
          externalServices,
        },
        notes: sharedCaseCount > 0
          ? `用户单独核验材料：仅在固定版本上单独执行，结果仅交给有权用户（其中 ${sharedCaseCount} 条已由用户明确另行分享给研发，其余继续严格隔离）。`
          : '用户单独核验材料：与研发会话、普通验收、消息和交付说明严格隔离，无自动回流；结果仅交给有权用户，用户可明确选择个别条目另行分享。',
      }
    }),
  }
}

export function isTighteningOutbound(before: OutboundPolicy, patch: Partial<OutboundPolicy>): boolean {
  if (patch.remoteModel === true && !before.remoteModel) return false
  if (patch.toolNetwork === true && !before.toolNetwork) return false
  if (patch.hostedSearch === true && !before.hostedSearch) return false
  return true
}
