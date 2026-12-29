import type { AcceptanceCase, Run, StartRequest } from '../contract.ts'
import type { FieldAction } from './field/choice-contract.ts'
import type { FieldLink, OpinionAuthor, OpinionContext, OpinionPurpose, OpinionTarget, OriginalRef } from './field/types.ts'

export type MaterialPurpose = 'development'

// A reference into a submitted original, never a caller-written replacement.
// Text offsets use UTF-16 units, as in a selection in a textarea.
export type SearchInput = {
  field: 'dailyRequest' | 'reference' | 'trial' | 'expected' | 'scoring' | 'input' | 'output' | 'service'
  caseId?: string
  file?: string
  range?: [number, number]
}

export interface MaterialGroupInput {
  id?: string
  label?: string
  purpose: MaterialPurpose
  mandatory?: boolean
  allowOutboundSearch?: boolean
  searchInputs?: (SearchInput & { caseIndex?: number })[]
  allowDistribution?: boolean
  cases?: AcceptanceCase[]
}

export interface MaterialGroupPolicy {
  // The run that supplied this group when its original material is carried forward.
  sourceRunId?: string
  id: string
  label: string
  purpose: MaterialPurpose
  mandatory: boolean
  allowOutboundSearch: boolean
  searchInputs?: SearchInput[]
  allowDistribution: boolean
  caseCount: number
  revokedAt?: number
  revokedReason?: string
}

export interface DevelopmentCaseRecord {
  id: string
  groupId: string
  case: AcceptanceCase
}

export interface MaterialRecipientDisclosure {
  groupId: string
  label: string
  purpose: MaterialPurpose
  caseCount: number
  revokedAt?: number
  recipients: {
    roles: ('author' | 'reviewer' | 'user')[]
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
  research?: boolean
  hostedSearch: boolean
  updatedAt?: number
  updatedBy?: 'commission' | 'user_control'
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

// Authors can omit coordinates that the service can bind to an issued grade.
export type OpinionEvidenceRef = Partial<FieldLink> & { candidate?: number }

export type OpinionMeasurement = OpinionEvidenceRef & {
  status: 'pass' | 'fail' | 'uncertain'
  at?: number
  historyOf?: string
  sameCase?: true
  postHoc?: true
  installation?: { attempt: number; sample: number }
  changed?: string[]
  disputed?: true
}

export interface ProjectedOpinion extends OpinionContext {
  id: string
  audience?: 'private' | 'shared'
  at?: number
  author: OpinionAuthor
  purpose: OpinionPurpose
  target?: OpinionTarget
  condition?: string
  action?: FieldAction
  assessment?: 'meets' | 'violates' | 'undetermined'
  decision?: 'adopt' | 'keep' | 'alternatives' | 'no_selection'
  text: string
  authorNote?: string
  limitations?: string[]
  links?: FieldLink[]
  // A citation and facts on the object of the opinion have different provenance.
  measurements?: OpinionMeasurement[]
  counterexamples?: OpinionMeasurement[]
  evidenceRefs?: OpinionEvidenceRef[]
  originalRefs?: OriginalRef[]
  supersedes?: string
  rebuts?: string
  source: 'selection_rationale' | 'field_finding' | 'opinion_revision'
}

export interface OpinionRevision {
  id: string
  audience?: 'private' | 'shared'
  at: number
  author: 'user'
  supersedes?: string
  rebuts?: string
  target?: OpinionTarget
  condition?: string
  basis: string
  evidenceRefs?: OpinionEvidenceRef[]
  originalRefs?: OriginalRef[]
  limitations: string[]
}

// A local user submits only their own observations. Attribution is established
// at the entry point, including for embedded clients.
export type UserOpinionInput = Omit<OpinionRevision, 'id' | 'at' | 'author' | 'limitations'> & {
  author?: 'user'
  operationId?: string
  limitations?: string[]
}

export interface RestoreContinuity {
  mode: 'continuous' | 'snapshot'
  backupId: string
  backupCreatedAt: number
  restoredAt: number
  // Snapshot restores are immutable read-only archives (no per-run unlock per Plan §3.3 & §7.2).
  archived: boolean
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
  committedAt?: number
  addedAt: number
  scored: boolean
  delegated?: true
  postHoc?: boolean
}

export function defaultOutboundPolicy(env: NodeJS.ProcessEnv = process.env): OutboundPolicy {
  const researchOff = env.HG_CUSTOMIZATION_RESEARCH?.trim().toLowerCase() === 'off'
  const searchProvider = env.HG_CUSTOMIZATION_SEARCH_PROVIDER?.trim().toLowerCase()
  return {
    remoteModel: true,
    toolNetwork: true,
    research: !researchOff,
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
    research: requested.research ?? base.research,
    hostedSearch: requested.hostedSearch ?? base.hostedSearch,
    updatedAt: Date.now(),
    updatedBy: requested.updatedBy ?? 'commission',
  }
}

export function materialId(id?: string) {
  if (id === undefined) return crypto.randomUUID()
  if (typeof id !== 'string' || !id || id !== id.trim() || id.includes('\0') || !id.isWellFormed())
    throw new Error('材料组或案例编号必须是非空文本，不能含首尾空格或空字符。')
  return id
}

export function mandatoryDevelopment(
  run: Pick<Run, 'materialGroups' | 'trialMandatory'>, entry?: DevelopmentCaseRecord,
) {
  const group = run.materialGroups?.find(g => g.id === (entry?.groupId ?? 'development-inputs'))
  if (!entry) return run.trialMandatory ?? group?.mandatory ?? true
  return entry.case.mandatory ?? group?.mandatory ?? false
}

// Selecting an optional example binds the environment for that example only.
// It cannot determine the inputs or execution profile of an unrelated probe.
export function requiredTrialTask(run: Pick<Run, 'materialGroups' | 'trialMandatory' | 'fileTask'>) {
  return mandatoryDevelopment(run) ? run.fileTask : undefined
}

// A missing group number appends a group. A missing cases field refers to the
// identified group, whereas an explicit [] replaces its contents with nothing.
export function normalizeMaterialGroups(input: StartRequest, previous?: Run) {
  const declared = new Map<string, MaterialGroupInput & { id: string }>()
  for (const raw of input.materialGroups ?? []) {
    const id = materialId(raw.id)
    if (declared.has(id)) throw new Error('材料分组编号重复：' + id)
    if (raw.purpose !== 'development') throw new Error('材料组 ' + id + ' 仅支持 development 用途。')
    if ('verification' in raw) throw new Error('研发材料组不支持 verification。')
    if (previous && id !== 'development-inputs' && raw.cases === undefined && !previous.materialGroups?.some(g => g.id === id))
      throw new Error('无法沿用不存在的材料组 ' + id + '，请核对组号或提交 cases。')
    const cases = raw.cases?.map(item => {
      if ('verification' in item) throw new Error('研发案例不支持 verification。')
      return { ...item, id: materialId(item.id) }
    })
    declared.set(id, { ...raw, id, cases })
  }
  return declared
}

export function buildMaterialReceipt(
  groups: MaterialGroupPolicy[],
  outbound: OutboundPolicy,
  options: { remotePlanner?: boolean; remoteActor?: boolean; remoteGrader?: boolean; searchLabel?: string } = {},
): MaterialReceipt {
  const effectiveAt = Date.now()
  return {
    effectiveAt,
    groups: groups.map((group) => {
      const meta = {
        groupId: group.id,
        label: group.label,
        purpose: group.purpose,
        caseCount: group.caseCount,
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
        if (options.remotePlanner !== false) externalServices.push('定制/验收远端模型')
        if (options.remoteActor !== false) externalServices.push('答题远端模型')
        if (options.remoteGrader) externalServices.push('评分远端模型')
      }
      if ((group.allowOutboundSearch || group.searchInputs?.length) && outbound.toolNetwork && outbound.research !== false) {
        externalServices.push('公开文献、按址下载和插件发现')
        if (options.searchLabel) externalServices.push(options.searchLabel)
        if (outbound.hostedSearch) externalServices.push('模型供应商托管搜索')
      }
      return {
        ...meta,
        recipients: {
          roles: ['author', 'reviewer', 'user'],
          models: ['planner', 'actor', 'grader', 'reviewer'],
          externalServices,
        },
        notes: group.searchInputs
          ? '仅选中的原件或片段可供隔离会话检索。替换和新增的内容需另选。'
          : group.allowOutboundSearch
            ? '本组研发内容均获准检索，包括附件、研发预期答案与判据。查询可能含原文，不能上传整份文件。'
            : '主 Agent 与验收 Agent 均可按需查阅原件。本组材料不得用于外部搜索。隔离会话可用获准线索检索公开资料与插件。',
      }
    }),
  }
}

export function isTighteningOutbound(before: OutboundPolicy, patch: Partial<OutboundPolicy>): boolean {
  if (patch.remoteModel === true && !before.remoteModel) return false
  if (patch.toolNetwork === true && !before.toolNetwork) return false
  if (patch.research === true && before.research === false) return false
  if (patch.hostedSearch === true && !before.hostedSearch) return false
  return true
}
