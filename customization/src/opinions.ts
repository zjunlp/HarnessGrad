import { ifFilesAvailable } from './run-files.ts'
import type { Comparison, Run, Skill } from '../contract.ts'
import type { Runtime } from './config.ts'
import { sameDeployment } from './contrast-contract.ts'
import {
  canReceiveHistoricalSource,
  canRunIsolatedUse,
  canSelfDownload,
  canShareOrRelease,
  canUseAsBaseline,
  isRootDevelopmentRevoked,
  isMaterialGroupRevokedLive,
  resolveComparisonSource,
  resolvePackageAuthority,
  type AuthorityRecords,
} from './controls.ts'
import { selectionTarget } from './selection-target.ts'
import { digest, taskInput } from './execution.ts'
import { failedTrials } from './delivery-history.ts'
import { installedEvidence } from './delivery-observations.ts'
import { deliveryEvidenceStatus } from './delivery-status.ts'
import { releasedAssessments } from './diagnostic-observations.ts'
import { isPublicRowAuthorized, publicSubmissionIntact, verifiedPublicObservation } from './public-execution-evidence.ts'
import { resolveComparisonReceipt, type ResolvedComparisonReceipt } from './sealed-submission.ts'
import { isUngradedTrial, reusedExecution } from './assessment-score.ts'
import { citedFinding, evidenceResult, currentDisputes, disputeAffects, disputeLimitations } from './field/disputes.ts'
import { dailyLimitations, postHocLimitations } from './field/publication.ts'
import type {
  FieldLink,
  FieldReport,
  OpinionTarget,
  OriginalRef,
} from './field/types.ts'
import { securityCleanText } from './knowledge-filter.ts'
import { authorizedReview } from './knowledge-store.ts'
import { Records } from './records.ts'
import type {
  OperationCheck,
  OperationPermissions,
  OpinionEvidenceRef,
  UserOpinionInput,
  OpinionMeasurement,
  ProjectedOpinion,
} from './material-groups.ts'
import { privateContent } from './planner-data.ts'
import { publicResearch } from './public-research.ts'
import { peerExchange } from './cooperation-text.ts'

export type OpinionReader = 'user' | 'delivery' | 'development'
export const leadSelectionId = 'lead-selection'

export function comparisonCaseId(row?: Pick<Comparison, 'caseId' | 'publicCase' | 'sample'>): string | undefined {
  return row?.caseId ?? row?.publicCase?.id ?? row?.sample?.id
}

type OpinionRuntime = Partial<Pick<Runtime, 'actor' | 'planner' | 'grader'>>

export function isTextCredentialSafe(value: unknown, runtime?: OpinionRuntime): value is string {
  if (typeof value !== 'string') return false
  if (
    privateContent(value, runtime?.planner?.apiKey) ||
    (runtime?.grader && privateContent(value, runtime.grader.apiKey)) ||
    privateContent(value, runtime?.actor?.apiKey)
  ) {
    return false
  }
  if (!value.trim()) return !/[^\n\t\r ]/u.test(value)
  return Boolean(securityCleanText(value, runtime?.planner?.apiKey))
}

export function isSameDeploymentRun(run: Run, records?: AuthorityRecords): boolean {
  if (sameDeployment(run.assessment?.scope) || run.assessment?.comparison === 'repeat') return true
  const localById = new Map((run.executionHistory ?? []).map((t) => [t.id, t]))
  const cache = new Map<string, ResolvedComparisonReceipt | null>()
  const installed = (side: 'candidate' | 'original') => {
    const components = new Set<string>()
    for (const row of run.comparisons ?? []) {
      const resolved = resolveComparisonReceipt(run, row, side, { records, localById, cache })
      const ticket = resolved?.ticket
      if (
        ticket &&
        (ticket.status === 'completed' || ticket.status === 'reused') &&
        ticket.components &&
        (resolved.crossRun || row.reusedExecutions?.[side]?.executionId === ticket.id || ticket.side === side)
      ) {
        components.add(ticket.components)
      } else if (!resolved && row.reusedExecutions?.[side]?.conditions?.componentsDigest) {
        components.add(row.reusedExecutions[side]!.conditions.componentsDigest!)
      }
    }
    return components
  }
  const before = installed('original')
  const after = installed('candidate')
  return before.size === 1 && after.size === 1 && [...before].some((id) => after.has(id))
}

function findingIdFor(finding: FieldReport['findings'][number], index: number): string {
  return finding.id?.trim() || `F-${index + 1}`
}

export function resolveComparisonForRef(
  run: Run,
  ref: { caseId?: string; comparison?: number },
): { index: number; row: Comparison } | undefined {
  const rows = run.comparisons ?? []
  if (ref.caseId !== undefined) {
    const targetId = ref.caseId.trim()
    if (!targetId) return undefined
    const matches = rows.flatMap((row, idx) => comparisonCaseId(row) === targetId &&
      (ref.comparison === undefined || ref.comparison === idx + 1) ? [{ index: idx + 1, row }] : [])
    return matches.length === 1 ? matches[0] : undefined
  }
  if (
    ref.comparison !== undefined &&
    Number.isSafeInteger(ref.comparison) &&
    ref.comparison >= 1 &&
    ref.comparison <= rows.length
  ) {
    return { index: ref.comparison, row: rows[ref.comparison - 1]! }
  }
  return undefined
}

// Redact only after resolving the original citation. Preserve the distinction
// between an omitted criterion (the entire answer) and a withheld identifier.
export function publicLink<T extends { criterion?: string }>(link: T, runtime?: OpinionRuntime): T {
  return !link.criterion || isTextCredentialSafe(link.criterion, runtime) ? link : { ...link, criterion: '' }
}

export type OpinionProjection = {
  opinions: ProjectedOpinion[]
  reviewUnavailable?: true
  limitations: string[]
}

// Authorship links point only to previously issued IDs. Resolve them after
// audience filtering, so a private reply cannot change a shared projection.
export function relatedOpinions(opinions: ProjectedOpinion[], matches: (op: ProjectedOpinion) => boolean) {
  const relevant = new Set<string>()
  return opinions.filter(op => {
    if (matches(op) || (op.rebuts && relevant.has(op.rebuts)) || (op.supersedes && relevant.has(op.supersedes))) {
      relevant.add(op.id)
      return true
    }
    return false
  })
}

export function projectRunOpinions(
  run: Run,
  records?: AuthorityRecords,
  runtime?: OpinionRuntime,
  options: { reader?: OpinionReader; recipient?: Run } = {},
): OpinionProjection {
  const reader = options.reader ?? 'user'
  const space = run.acceptance
  const recipient = options.recipient ?? run
  const store = records instanceof Records ? records : undefined
  const permittedReport = authorizedReview(recipient, store, space?.field?.reportGrants ?? [])
  const report = permittedReport ? space?.field?.report : undefined
  const opinions: ProjectedOpinion[] = []
  const limitations: string[] = []
  if (!permittedReport && space?.field?.report) limitations.push('独立复核所依赖的材料当前不可访问。')

  // 1. Lead agent's selection rationale.
  if (run.selectionRationale?.reason?.trim()) {
    opinions.push({
      id: leadSelectionId,
      author: 'planner',
      at: run.selectionRationale.at,
      purpose: 'selection',
      target:
        run.selectionRationale.candidate > 0
          ? { kind: 'candidate', candidate: run.selectionRationale.candidate, side: 'candidate' }
          : { kind: 'baseline', side: 'original' },
      text: run.selectionRationale.reason,
      ...(run.stopReason && authorizedReview(recipient, store, run.stopReasonGrants ?? run.selectionRationale.reasonGrants ?? [])
          && isTextCredentialSafe(run.stopReason, runtime) && { authorNote: run.stopReason }),
      decision: run.selectionRationale.decision,
      ...(run.selectionRationale.evidenceRefs && { evidenceRefs: run.selectionRationale.evidenceRefs }),
      source: 'selection_rationale',
    })
  }

  // 2. Acceptance reviewer findings.
  if (report) {
    for (const [index, finding] of report.findings.entries()) {
      const id = findingIdFor(finding, index)
      opinions.push({
        id,
        at: finding.at,
        author: 'reviewer',
        purpose: finding.area,
        target: finding.target,
        condition: finding.condition,
        action: finding.action,
        assessment: finding.assessment,
        text: finding.text,
        authorNote: finding.authorNote,
        links: finding.links,
        originalRefs: finding.originalRefs,
        supersedes: finding.supersedes,
        rebuts: finding.rebuts,
        source: 'field_finding',
      })
    }
  }

  // 3. Formal opinion revisions and rebuttals.
  if (run.opinionRevisions?.length) {
    for (const rev of run.opinionRevisions) {
      if (rev.audience === 'private' && reader !== 'user') continue
      opinions.push({
        ...(rev.audience && { audience: rev.audience }),
        id: rev.id,
        at: rev.at,
        author: rev.author,
        purpose: 'note',
        target: rev.target,
        condition: rev.condition,
        text: rev.basis,
        limitations: rev.limitations,
        evidenceRefs: rev.evidenceRefs,
        originalRefs: rev.originalRefs,
        supersedes: rev.supersedes,
        rebuts: rev.rebuts,
        source: 'opinion_revision',
      })
    }
  }

  const byId = new Map(opinions.map(op => [op.id, op]))
  for (const op of opinions) {
    const previous = op.supersedes && byId.get(op.supersedes)
    if (previous && previous.author === op.author && previous.audience === op.audience)
      previous.supersededBy = op.id
    const disputed = op.rebuts && byId.get(op.rebuts)
    if (disputed) (disputed.rebuttedBy ??= []).push(op.id)
  }

  const delivery = deliveryEvidenceStatus(run.delivery)
  const restriction = resolvePackageAuthority(run, records).revokedBlocks[0]?.reason
  if (delivery) limitations.push(delivery.reason)
  if (restriction) limitations.push(restriction)
  if (report) {
    if (reader !== 'development' || options.recipient) limitations.push(...report.limitations)
    limitations.push(...postHocLimitations(report, run), ...disputeLimitations(run))
    if (run.dailyRequest && !isRootDevelopmentRevoked(run))
      limitations.push(...dailyLimitations(report, run, space?.candidate ? 'candidate' : 'original'))
  }
  for (const entry of run.delivery?.report?.entries ?? []) {
    if (entry.replay?.unrecovered)
      limitations.push(entry.component + '/' + entry.entry + ' 在 ' + entry.replay.unrecovered +
        ' 次装后业务作答中调用失败，未见同次作答恢复。入口独立检查另计。')
  }
  const sameDeployment = opinions.length && isSameDeploymentRun(run, records)
  const availableOriginal = originalAccess(run, records, runtime)
  const safe = (value: string) => isTextCredentialSafe(value, runtime)
  const evidence = opinions.length && opinionEvidence(run, records, runtime, options.recipient, permittedReport)
  for (const op of opinions) {
    if (op.source === 'selection_rationale' &&
        !authorizedReview(recipient, store, run.selectionRationale?.reasonGrants ?? []))
      op.withheld = '主 Agent 的选版依据当前不可访问。'
    else if (!safe(op.text) || (op.authorNote && !safe(op.authorNote)) || (op.condition && !safe(op.condition)))
      op.withheld = '该条意见包含受保护凭据或受限路径，按访问边界未展示原文。'
    if (op.withheld) {
      op.text = ''
      delete op.authorNote
      delete op.condition
      delete op.decision
      delete op.action
      delete op.assessment
      delete op.links
      delete op.originalRefs
      delete op.evidenceRefs
      delete op.limitations
      continue
    }
    const notices = new Set<string>()
    if (op.limitations) op.limitations = op.limitations.filter(safe)
    if (op.originalRefs?.length) {
      const cited = op.originalRefs
      op.originalRefs = cited.filter(ref => availableOriginal(ref) && (!ref.label || safe(ref.label)))
      if (op.originalRefs.length !== cited.length) notices.add('部分引用原件当前不可访问或无法核实。')
      if (!op.originalRefs.length) delete op.originalRefs
    }
    if (op.rebuts && !byId.has(op.rebuts)) notices.add('被反驳的意见当前不可访问。')
    if (op.action || op.decision) {
      if (sameDeployment) notices.add('两侧实际部署相同，重复作答无法测出换版收益。')
      if (op.target?.kind !== 'baseline') {
        if (restriction) notices.add(restriction)
        if (delivery) notices.add(delivery.reason)
      }
    }
    if (evidence) evidence(op, notices)
    if (op.links) op.links = op.links.map(link => publicLink(link, runtime))
    if (op.evidenceRefs) op.evidenceRefs = op.evidenceRefs.map(ref => publicLink(ref, runtime))
    if (notices.size) op.notices = [...notices].filter(safe)
  }
  return {
    opinions,
    ...(!permittedReport && space?.field?.report && { reviewUnavailable: true as const }),
    limitations: [...new Set(limitations.filter(safe))],
  }
}

// Read a measurement once per projection. A citation records what the author
// used. Other failures are context on the object, never attributed to the author.
function opinionEvidence(
  run: Run, records: AuthorityRecords | undefined, runtime: OpinionRuntime | undefined,
  recipient: Run | undefined, permittedReport: boolean,
) {
  const allowed = (row: Comparison) => {
    const source = resolveComparisonSource(run, row, records)
    return source.usable && (!recipient || canReceiveHistoricalSource(recipient, source, records))
  }
  const laterGrades = ifFilesAvailable(() => releasedAssessments(run, records instanceof Records ? records : undefined)) ?? []

  const installed = run.delivery ? failedTrials(run.delivery).filter(item => allowed(item.row)) : []
  const evidence = collectEvidenceSlots(run, records)
  const disputes = currentDisputes(run)
  const cache = new Map<string, ResolvedComparisonReceipt | null>()
  const read = (slot: EvidenceSlot) => {
    const { first, row, side, executionId, comparison, candidate, caseId, repeat, criteriaVersion, evaluationVersion, installation } = slot
    const version = side === 'original' ? '起始版' : candidate ? '候选版 ' + candidate : '候选版'
    const label = installation ? version + ' 第 ' + installation.attempt + ' 次安装后实测 #' + installation.sample
      : slot.diagnostic ? version + ' 诊断试答 ' + executionId
      : (comparison ? '#' + comparison + ' ' + version : version + ' · ' + executionId + ' ') +
        (repeat ? '复答 ' + repeat : '首答')
    if (!allowed(first) || (first !== row && !allowed(row)))
      return { issue: label + '所用原件当前不可访问。' }
    const receipt = resolveComparisonReceipt(run, row, side, { records, localById: evidence.execById, cache })
    const ticket = receipt?.ticket
    const verified = slot.diagnostic || installation ? evidence.submissionVerified(slot)
      : ticket && row[side] && ticket.side === side && ticket.receipt?.complete &&
        ['completed', 'reused'].includes(ticket.status) && (receipt.crossRun || ticket.scope === row.kind) &&
        ifFilesAvailable(() => ticket.input === taskInput(row.check) && ticket.answerDigest === digest(row[side]))
    const issue = !verified ? label + '的实际执行或封存答卷待核实。'
      : reusedExecution(row, side, ticket) ? label + '沿用既有答卷，不计作新的同题对照。' : undefined
    const source = comparison ? run : { comparisons: [first], executionHistory: run.executionHistory }
    const measure = (criterion?: string): OpinionMeasurement | undefined => {
      if (isUngradedTrial(row)) return
      const ref = { comparison: comparison ?? 1, side, repeat, executionId, criterion }
      const result = evidenceResult(source, ref, disputes)
      return publicLink({
        comparison, candidate, side, repeat, executionId, criterion, caseId, criteriaVersion, evaluationVersion,
        ...(installation && { installation }), historyOf: first.historyOf, at: ticket?.endedAt ?? ticket?.at,
        status: result === 'fail' || result === 'pass' ? result : 'uncertain' as const,
        ...(disputeAffects(disputes, row, ref) && { disputed: true as const }),
      }, runtime)
    }
    return { ticket, issue, measure, fact: measure(), verified, label, key: first.historyOf ?? comparisonCaseId(first) }
  }
  const rows = new Map<EvidenceSlot, ReturnType<typeof read>>()
  const entry = (slot: EvidenceSlot) => {
    if (!rows.has(slot)) rows.set(slot, read(slot))
    return rows.get(slot)!
  }
  const versionOf = (slot: EvidenceSlot) => slot.side === 'original' ? 0 : slot.candidate ?? run.selectedAttempt
  return (op: ProjectedOpinion, notices: Set<string>) => {
    const cited = new Set<EvidenceSlot>()
    for (const ref of [...(op.links ?? []), ...(op.evidenceRefs ?? [])]) {
      if (!ref.comparison && !ref.caseId && !ref.observation && !ref.executionId &&
          !ref.criteriaVersion && !ref.evaluationVersion) continue
      const matches = matchingRefs(evidence, ref)
      if (!matches.length) notices.add('引用与现存答卷、执行或判分版本无法对应。')
      for (const { slot, link } of matches) {
        const row = entry(slot)
        if (row.issue) notices.add(row.issue)
        if (!row.verified) continue
        cited.add(slot)
        const measurement = row.measure?.(link.criterion)
        if (measurement?.disputed) notices.add(row.label + '有判分异议。')
        if (measurement) (op.measurements ??= []).push(measurement)
      }
    }
    const target = op.target
    const candidate = target && 'candidate' in target ? target.candidate ?? run.selectedAttempt : run.selectedAttempt
    const compare = op.decision === 'keep' || op.decision === 'alternatives' || target?.kind === 'comparison'
    if (candidate === run.selectedAttempt && (op.action || op.decision || op.assessment || target)) {
      const details = run.assessment?.gapDetails
      const gaps = details && !compare && target?.kind === 'candidate' ? details.selected
        : details && !compare && target?.kind === 'baseline' && run.selectedAttempt ? details.baseline : run.assessment?.gaps
      for (const gap of gaps ?? []) notices.add(gap)
    }
    if (!target && !cited.size && !op.action && !op.decision && !op.assessment) return

    // The locked version and the recommended version can differ. A citation
    // never widens the recommendation, even when it documents the original fault.
    const side = op.decision === 'keep' || op.action === 'retain' ? 'original'
      : op.decision === 'adopt' || op.action === 'replace' ? 'candidate'
      : op.decision === 'alternatives' || op.action === 'split' ? undefined
      : target && 'side' in target ? target.side : undefined
    const matchesVersion = (version: number | undefined) => version === 0
      ? side !== 'candidate'
      : side !== 'original' && version === candidate
    const references = [...cited].map(slot => ({ ...entry(slot), version: versionOf(slot), executionId: slot.executionId }))
    const sameCase = (version: number | undefined, key?: string, ...executions: (string | undefined)[]) =>
      references.find(ref => ref.version === version &&
        ((key && ref.key === key) || (ref.executionId && executions.includes(ref.executionId))))
    for (const slot of evidence.slots) {
      // Installation failures and later assessments have their own scope below.
      if (slot.diagnostic || slot.installation) continue
      const version = versionOf(slot)
      if (!matchesVersion(version)) continue
      const row = entry(slot)
      const fact = row.fact
      if (!fact) continue
      if (fact.status === 'pass' && !fact.disputed) continue
      const prior = sameCase(version, row.key)
      if (row.issue) notices.add(row.issue)
      if (fact.disputed) notices.add(row.label + '有判分异议。')
      const changed: string[] = []
      if (prior) {
        if (prior.fact?.criteriaVersion !== fact.criteriaVersion) changed.push('判据')
        if (prior.ticket?.input !== row.ticket?.input) changed.push('输入')
        if (prior.ticket?.components !== row.ticket?.components) changed.push('组件')
        if (prior.ticket?.environment !== row.ticket?.environment ||
            prior.ticket?.taskEnvironment !== row.ticket?.taskEnvironment) changed.push('运行环境')
      }
      const adverse = op.counterexamples ??= []
      adverse.push({ ...fact, ...(prior && { sameCase: true }), ...(changed.length && { changed }) })
    }
    for (const { row, attempt, sample } of installed) {
      const delivery = run.delivery?.history?.[attempt - 1] ?? run.delivery
      const version = delivery?.candidate ?? run.selectedAttempt
      if (!matchesVersion(version)) continue
      const link = delivery?.trialLinks?.find(item => item.sample === sample)
      const executionId = row.executionIds?.candidate
      const caseId = link?.caseId ?? comparisonCaseId(row)
      const prior = sameCase(version, caseId, link?.originalExecutionId)
      const adverse = op.counterexamples ??= []
      adverse.push({ installation: { attempt, sample }, status: 'fail', side: 'candidate', candidate: version, caseId, executionId,
        at: (executionId && evidence.execById.get(executionId)?.at) || delivery?.endedAt,
        criteriaVersion: row.grading?.version, evaluationVersion: row.candidateVerdict?.version,
        ...(prior && { sameCase: true, changed: ['重装后执行'] }) })
    }
    for (const grade of laterGrades) {
      if (grade.status === 'pass' || !matchesVersion(grade.candidate) || (!permittedReport && grade.author === 'reviewer')) continue
      const slot = evidence.slots.find(item => item.executionId === grade.execution && versionOf(item) === grade.candidate &&
        (item.row.reusedExecutions?.[item.side]?.sourceRunId ?? run.id) === grade.sourceRunId)
      if (!slot || !allowed(slot.row)) continue
      const observation = run.publicObservations?.find(item => item.executionIds?.[grade.side] === grade.execution)
      const prior = sameCase(grade.candidate, slot.first.historyOf ?? grade.caseId, grade.execution, observation?.repeatOf?.execution)
      const adverse = op.counterexamples ??= []
      adverse.push({ postHoc: true, at: grade.at, executionId: grade.execution, side: grade.side,
        comparison: slot.comparison, candidate: grade.candidate || undefined, caseId: slot.caseId,
        sourceRunId: grade.sourceRunId, criteriaVersion: grade.criteriaVersion, evaluationVersion: grade.evaluationVersion,
        repeat: grade.repeat, status: grade.status === 'fail' ? 'fail' : 'uncertain',
        ...(prior && { sameCase: true }), ...(grade.priorVersion !== grade.criteriaVersion && { changed: ['判据'] }) })
    }
  }
}

function validSourceRunIds(run: Run): Set<string> {
  const ids = new Set<string>()
  const add = (value?: string) => {
    if (value?.trim()) ids.add(value.trim())
  }
  add(run.id)
  add(run.baselineId)
  add(run.parentId)
  add(run.priorDeliveryReview?.runId)
  add(run.conversation?.previousRunId)
  for (const row of run.comparisons ?? []) {
    add(row.sourceRunId)
    add(row.reusedExecutions?.original?.sourceRunId)
    add(row.reusedExecutions?.candidate?.sourceRunId)
    add(row.originalVerdict?.reusedFrom?.sourceRunId)
    add(row.candidateVerdict?.reusedFrom?.sourceRunId)
    for (const rep of row.repetitions ?? []) {
      add(rep.sourceRunId)
      add(rep.reusedExecutions?.original?.sourceRunId)
      add(rep.reusedExecutions?.candidate?.sourceRunId)
      add(rep.originalVerdict?.reusedFrom?.sourceRunId)
      add(rep.candidateVerdict?.reusedFrom?.sourceRunId)
    }
  }
  for (const exec of run.executionHistory ?? []) add(exec.reusedFrom?.runId)
  return ids
}

function originalIds(run: Run, baseline: Skill[] = []) {
  const validByKind = new Map<OriginalRef['kind'], Set<string>>([
    ['case', new Set()],
    ['plan', new Set()],
    ['material', new Set()],
    ['component', new Set()],
    ['source', new Set()],
    ['delivery', new Set()],
    ['recomputation', new Set()],
  ])
  const add = (kind: OriginalRef['kind'], value?: string) => {
    if (value?.trim()) validByKind.get(kind)!.add(value.trim())
  }

  // case
  for (const [idx, row] of (run.comparisons ?? []).entries()) {
    add('case', String(idx + 1))
    add('case', comparisonCaseId(row))
    for (const key of Object.keys(row.check.fileTask?.inputs ?? {})) add('material', key)
    add('material', row.materialGroupId)
    add('component', row.check.fileTask?.environment)
    for (const c of row.original?.environment?.components ?? []) add('component', c.id)
    for (const c of row.candidate?.environment?.components ?? []) add('component', c.id)
    for (const sid of row.review?.sourceEvidenceIds ?? []) add('source', sid)
  }
  for (const row of [...(run.unmeasuredProbes ?? []), ...(run.publicObservations ?? [])]) {
    add('case', comparisonCaseId(row))
    for (const key of Object.keys(row.check.fileTask?.inputs ?? {})) add('material', key)
  }
  for (const attempt of run.attempts ?? []) {
    for (const row of attempt.comparisons ?? []) add('case', comparisonCaseId(row))
  }
  for (const c of run.acceptance?.cases ?? []) add('case', c.id)
  for (const entry of run.developmentCases ?? []) {
    add('case', entry.id)
    add('material', entry.id)
    add('material', entry.groupId)
  }
  add('case', run.primaryCaseId)
  add('case', run.trialId)
  add('case', run.repairTargetCaseId)

  // plan
  for (const cond of run.acceptance?.conditions ?? []) add('plan', cond.id)

  // material
  for (const group of run.materialGroups ?? []) add('material', group.id)
  for (const key of Object.keys(run.fileTask?.inputs ?? {})) add('material', key)
  for (const key of Object.keys(run.fileTask?.outputs ?? {})) add('material', key)
  if (run.goal?.trim()) add('material', 'goal')
  if (run.reference !== undefined) add('material', 'reference')
  if (run.trial !== undefined) add('material', 'trial')
  if (run.dailyRequest !== undefined) add('material', 'dailyRequest')
  if (run.protocol !== undefined) add('material', 'protocol')

  // component
  const allSkills: Skill[] = [
    ...(run.skills ?? []),
    ...(run.skill ? [run.skill] : []),
    ...baseline,
    ...(run.attempts?.flatMap((a) => a.skills) ?? []),
  ]
  for (const skill of allSkills) {
    add('component', skill.name)
    add('component', skill.origin?.id)
    add('component', skill.origin?.upstreamId)
    for (const path of Object.keys(skill.files ?? {})) {
      add('component', path)
      add('component', `${skill.name}:${path}`)
      add('component', `${skill.name}/${path}`)
    }
  }
  for (const disc of run.discoveries ?? []) {
    add('component', disc.name)
    add('component', disc.catalogId)
  }
  add('component', run.fileTask?.environment)

  // source
  for (const src of [...(run.sources ?? []), ...(run.acceptance?.resources?.sources ?? [])]) {
    add('source', src.id)
    add('source', src.url)
  }
  for (const ev of [...(run.evidence ?? []), ...(run.acceptance?.resources?.evidence ?? [])]) {
    add('source', ev.id)
  }
  for (const finding of [...(run.findings ?? []), ...(run.acceptance?.resources?.findings ?? [])]) {
    add('source', finding.id)
  }
  for (const ex of run.collaboration?.exchanges ?? []) add('source', ex.id)
  for (const proof of run.acceptance?.proofs ?? []) add('source', proof.id)

  // delivery
  if (run.delivery) {
    add('delivery', 'delivery')
    add('delivery', 'report')
    add('delivery', run.delivery.archiveSha256)
    add('delivery', run.delivery.report?.archiveSha256)
    for (const entry of run.delivery.report?.entries ?? []) {
      add('delivery', entry.entry)
      add('delivery', `${entry.component}:${entry.entry}`)
    }
  }
  for (const probe of run.deliveryProbes ?? []) {
    add('delivery', probe.sha256)
    add('delivery', probe.entry)
    add('delivery', `${probe.component}:${probe.entry}`)
  }

  // recomputation
  for (let i = 0; i < (run.acceptance?.field?.calculations?.length ?? 0); i++) {
    add('recomputation', String(i + 1))
    add('recomputation', `#${i + 1}`)
  }
  for (const proof of run.acceptance?.proofs ?? []) {
    if (proof.kind === 'recompute_records') add('recomputation', proof.id)
  }
  return validByKind
}

function originalAccess(run: Run, records?: AuthorityRecords, runtime?: OpinionRuntime) {
  const store = records instanceof Records ? records : undefined
  const issued = new Map<Run, ReturnType<typeof originalIds>>()
  function exists(owner: Run, kind: OriginalRef['kind'], id: string) {
    if (!issued.has(owner)) issued.set(owner, originalIds(owner))
    return issued.get(owner)!.get(kind)?.has(id)
  }
  let availableSources: Set<string> | undefined
  function visibleSource(id: string) {
    if (!availableSources) {
      const { visible, findings, sources } = publicResearch(run, records)
      availableSources = new Set([
        ...visible, ...findings.map(f => f.id),
        ...sources.flatMap(s => s.id ? [s.id, s.url] : [s.url]),
        ...(run.collaboration?.exchanges ?? [])
          .filter(e => peerExchange({ run, records: store }, runtime?.planner?.apiKey ?? '', e)).map(e => e.id),
        ...(run.acceptance?.proofs ?? []).filter(p => !p.id.startsWith('ace-')).map(p => p.id),
      ])
    }
    return availableSources.has(id)
  }
  const originals = new Map<string, boolean>()
  function availableOriginal(ref: OriginalRef) {
    const id = ref.id.trim()
    const key = JSON.stringify([ref.sourceRunId, ref.kind, id])
    if (originals.has(key)) return originals.get(key)!
    let available = isTextCredentialSafe(id, runtime)
    if (ref.kind === 'source') available &&= visibleSource(id)
    // Original references carry no permission of their own. Recheck the
    // original and the local grant even if the two runs share identifiers.
    const origin = ref.sourceRunId && ref.sourceRunId !== run.id ? records?.get?.(ref.sourceRunId, run.projectId) : run
    if (!origin || (ref.sourceRunId && origin.id !== ref.sourceRunId)) available = false
    else for (const owner of origin === run ? [run] : [run, origin]) {
      // The baseline component may belong to a different locked package.
      if (ref.kind !== 'component' && !exists(owner, ref.kind, id)) available = false
      if (ref.kind === 'material' || ref.kind === 'case') {
        const live = records?.get?.(owner.id, owner.projectId) ?? owner
        const revoked = (groupId: string) => isMaterialGroupRevokedLive(live, groupId, records)
        if (ref.kind === 'material' && owner.materialGroups?.some(g => g.id === id && revoked(g.id))) available = false
        if ((ref.kind === 'material' && (['goal', 'reference', 'trial', 'dailyRequest', 'protocol'].includes(id) ||
            Object.hasOwn(owner.fileTask?.inputs ?? {}, id) || Object.hasOwn(owner.fileTask?.outputs ?? {}, id)) ||
            ref.kind === 'case' && owner.trialId === id) && revoked('development-inputs')) available = false
        if (owner.developmentCases?.some(c => (c.id === id ||
            ref.kind === 'material' && Object.hasOwn(c.case.fileTask?.inputs ?? {}, id)) && revoked(c.groupId))) available = false
        if (owner.comparisons?.some((row, i) => (ref.kind === 'case'
          ? id === String(i + 1) || comparisonCaseId(row) === id
          : Object.hasOwn(row.check.fileTask?.inputs ?? {}, id)) && !resolveComparisonSource(owner, row, records).usable))
          available = false
      }
    }
    originals.set(key, available)
    return available
  }
  return availableOriginal
}

export function validateOriginalRefs(
  run: Run,
  refs: OriginalRef[],
  options?: { baseline?: Skill[]; records?: AuthorityRecords },
): { ok: true } | { ok: false; error: string } {
  const sourceRuns = validSourceRunIds(run)
  const validByKind = originalIds(run, options?.baseline)
  const sources = new Map<string, ReturnType<typeof originalIds>>()
  for (const ref of refs) {
    const id = ref.id?.trim()
    if (!id) {
      return { ok: false, error: 'originalRefs 条目缺少有效的 id。' }
    }
    const origin = ref.sourceRunId?.trim()
    if (origin !== undefined && !sourceRuns.has(origin)) {
      return { ok: false, error: `originalRefs 中的 sourceRunId（${ref.sourceRunId}）与当前运行来源不匹配。` }
    }
    const allowed = validByKind.get(ref.kind)
    if (!allowed || !allowed.has(id)) {
      return { ok: false, error: `originalRefs 引用的 ${ref.kind} 对象（${id}）在当前运行中不存在。` }
    }
    if (origin && origin !== run.id) {
      if (!sources.has(origin)) {
        const source = options?.records?.get?.(origin)
        if (source?.id === origin) sources.set(origin, originalIds(source))
      }
      if (!sources.get(origin)?.get(ref.kind)?.has(id))
        return { ok: false, error: `originalRefs 无法在指定来源 ${origin} 核实 ${ref.kind} 对象（${id}）。` }
    }
  }
  return { ok: true }
}

type EvidenceSlot = {
  candidate?: number
  diagnostic?: true
  installation?: OpinionMeasurement['installation']
  first: Comparison
  comparison?: number
  caseId?: string
  repeat?: number
  side: FieldLink['side']
  executionId?: string
  sourceRunIds: Set<string>
  row: Comparison
  criteriaVersion?: string
  evaluationVersion?: string
}

function collectEvidenceSlots(run: Run, records?: AuthorityRecords) {
  const issued = new Map<string, FieldLink>()
  for (const finding of run.acceptance?.field?.report?.findings ?? []) {
    for (const link of finding.links) issued.set(link.observation, link)
  }
  for (const dispute of run.acceptance?.field?.disputes ?? []) {
    if (!issued.has(dispute.link.observation))
      issued.set(dispute.link.observation, dispute.link)
  }

  const execById = new Map((run.executionHistory ?? []).map((e) => [e.id, e]))
  const slots: EvidenceSlot[] = []

  const addIfNonEmpty = (set: Set<string>, value?: string) => {
    if (value?.trim()) set.add(value.trim())
  }

  const addRow = (row: Comparison, location: Pick<EvidenceSlot, 'comparison' | 'candidate' | 'diagnostic' | 'installation'>) => {
    const parentCaseId = comparisonCaseId(row)
    const entries: Array<[Comparison, number | undefined]> = [
      [row, undefined],
      ...(row.repetitions ?? []).map((rep, rIdx): [Comparison, number] => [rep, rIdx + 1]),
    ]
    for (const [item, repeatNo] of entries) {
      const slotCaseId = comparisonCaseId(item) ?? parentCaseId
      for (const side of ['original', 'candidate'] as const) {
        if ((location.candidate || location.installation) && side === 'original') continue
        const verdict = side === 'candidate' ? item.candidateVerdict : item.originalVerdict
        const execId = item.executionIds?.[side]
        const reuse = item.reusedExecutions?.[side]
        if (!item[side] && !verdict && !execId && !reuse) continue

        const executionId = execId ?? reuse?.executionId
        const localExec = execId ? execById.get(execId) : undefined
        const sourceRunIds = new Set<string>()
        addIfNonEmpty(sourceRunIds, run.id)
        addIfNonEmpty(sourceRunIds, item.sourceRunId)
        addIfNonEmpty(sourceRunIds, row.sourceRunId)
        addIfNonEmpty(sourceRunIds, reuse?.sourceRunId)
        addIfNonEmpty(sourceRunIds, verdict?.reusedFrom?.sourceRunId)
        addIfNonEmpty(sourceRunIds, localExec?.reusedFrom?.runId)

        slots.push({
          ...location, first: row,
          caseId: slotCaseId,
          repeat: repeatNo,
          side,
          executionId,
          sourceRunIds,
          row: item,
          criteriaVersion: item.grading?.version ?? verdict?.version,
          evaluationVersion: verdict?.version,
        })
      }
    }
  }

  run.comparisons?.forEach((row, i) => addRow(row, { comparison: i + 1 }))
  run.attempts?.forEach((attempt, i) => {
    if (run.selectedAttempt === i + 1) return
    for (const row of attempt.comparisons ?? [])
      if (row.kind === 'development') addRow(row, { candidate: i + 1 })
  })

  // An execution ticket alone does not establish that there is a public answer.
  for (const row of run.publicObservations ?? [])
    addRow(row, { diagnostic: true, candidate: row.candidateNo || undefined })
  const installed = installedEvidence(run)
  if (installed) {
    for (const { row, attempt, sample, candidate } of installed.submissions.values())
      addRow(row, { installation: { attempt, sample }, candidate })
  }

  // Check the original only for a cited submission. Neither a diagnostic nor an
  // installed trial is a numbered comparison, and each has its own binding.
  const submissionVerified = ({ row, diagnostic, installation, executionId }: EvidenceSlot) =>
    ifFilesAvailable(() => {
      if (!executionId) return false
      if (diagnostic) return verifiedPublicObservation(run, records ?? {}, executionId)?.diagnostic === row
      if (!installation || !row.candidate || !isPublicRowAuthorized(run, row, records)) return false
      const ticket = execById.get(executionId)
      return !!ticket && installed?.verified(ticket) &&
        publicSubmissionIntact(run, ticket, row.candidate, records instanceof Records ? records.environmentRoot : undefined)
    })
  return { issued, slots, execById, selected: run.selectedAttempt, submissionVerified }
}

// An observation and any supplied coordinates must identify the same measurement.
function matchingRefs({ issued, slots, selected }: ReturnType<typeof collectEvidenceSlots>, ref: OpinionEvidenceRef) {
  const observation = ref.observation ? issued.get(ref.observation) : undefined
  if (ref.observation && !observation) return []
  if (observation) {
    if (ref.repeat !== undefined && observation.repeat !== ref.repeat) return []
    for (const key of ['comparison', 'caseId', 'side', 'executionId', 'sourceRunId', 'criteriaVersion', 'evaluationVersion'] as const)
      if (ref[key] !== undefined && observation[key] !== undefined && ref[key] !== observation[key]) return []
    const { criterion: _criterion, ...coordinates } = observation
    ref = { ...coordinates, ...ref }
  }
  const matches: { slot: EvidenceSlot; link: OpinionEvidenceRef }[] = []
  for (const slot of slots) {
    const { comparison, caseId, side, repeat, executionId, row, criteriaVersion, evaluationVersion } = slot
    if ((slot.diagnostic || slot.installation) && !ref.executionId) continue
    if (slot.candidate && !ref.executionId && !ref.candidate) continue
    if (ref.candidate !== undefined && (side !== 'candidate' || (slot.candidate ?? selected) !== ref.candidate)) continue
    if (ref.comparison !== undefined && comparison !== ref.comparison) continue
    if (ref.caseId !== undefined && caseId !== ref.caseId) continue
    if ((ref.repeat !== undefined || ref.comparison !== undefined || ref.caseId !== undefined) &&
        repeat !== ref.repeat) continue
    if (ref.side !== undefined && side !== ref.side) continue
    if (ref.executionId !== undefined && executionId !== ref.executionId) continue
    if (ref.sourceRunId !== undefined && !slot.sourceRunIds.has(ref.sourceRunId)) continue
    if (ref.criteriaVersion && ref.criteriaVersion !== criteriaVersion) continue
    if (ref.evaluationVersion && ref.evaluationVersion !== evaluationVersion) continue
    if (ref.criterion && !citedFinding(row, side, ref.criterion)) continue
    matches.push({ slot, link: {
      ...ref, ...(comparison && { comparison }), ...(slot.candidate && { candidate: slot.candidate }), ...(caseId && { caseId }), side,
      ...(!ref.sourceRunId && row.reusedExecutions?.[side] && { sourceRunId: row.reusedExecutions[side].sourceRunId }),
      ...(repeat && { repeat }), ...(executionId && { executionId }),
      ...(criteriaVersion && { criteriaVersion }), ...(evaluationVersion && { evaluationVersion }),
    } })
  }
  return matches
}

export function validateEvidenceRefs(
  run: Run,
  refs: OpinionEvidenceRef[],
  records?: AuthorityRecords,
): { ok: true; evidenceRefs: OpinionEvidenceRef[] } | { ok: false; error: string } {
  const sourceRuns = validSourceRunIds(run)
  const slots = collectEvidenceSlots(run, records)

  const evidenceRefs: OpinionEvidenceRef[] = []
  for (const raw of refs) {
    const ref = { ...raw }
    const hasAnyKey =
      ref.caseId !== undefined ||
      ref.comparison !== undefined ||
      ref.executionId !== undefined ||
      ref.sourceRunId !== undefined ||
      ref.criteriaVersion !== undefined ||
      ref.evaluationVersion !== undefined ||
      ref.observation !== undefined
    if (!hasAnyKey) {
      return { ok: false, error: 'evidenceRefs 条目至少需要指定一项有效引用标识。' }
    }
    if (ref.repeat !== undefined && ref.caseId === undefined && ref.comparison === undefined) {
      return { ok: false, error: 'evidenceRefs 指定 repeat 时必须同时指定 caseId 或 comparison。' }
    }
    if (ref.comparison !== undefined && (!Number.isSafeInteger(ref.comparison) || ref.comparison < 1)) {
      return { ok: false, error: `evidenceRefs 中的 comparison（${ref.comparison}）无效。` }
    }
    if (ref.repeat !== undefined && (!Number.isSafeInteger(ref.repeat) || ref.repeat < 1)) {
      return { ok: false, error: `evidenceRefs 中的 repeat（${ref.repeat}）无效。` }
    }
    for (const [label, value] of [
      ['criterion', ref.criterion],
      ['caseId', ref.caseId],
      ['executionId', ref.executionId],
      ['observation', ref.observation],
      ['sourceRunId', ref.sourceRunId],
      ['criteriaVersion', ref.criteriaVersion],
      ['evaluationVersion', ref.evaluationVersion],
    ] as const) {
      if (value === undefined) continue
      if (typeof value !== 'string' || !value.trim()) {
        return { ok: false, error: `evidenceRefs 中的 ${label} 不能为空。` }
      }
      ref[label] = value.trim()
    }

    const hasSlotField =
      ref.criterion !== undefined ||
      ref.caseId !== undefined ||
      ref.comparison !== undefined ||
      ref.repeat !== undefined ||
      ref.side !== undefined ||
      ref.executionId !== undefined ||
      ref.observation !== undefined ||
      ref.criteriaVersion !== undefined ||
      ref.evaluationVersion !== undefined

    if (!hasSlotField) {
      const src = ref.sourceRunId!.trim()
      if (!sourceRuns.has(src)) {
        return { ok: false, error: `evidenceRefs 中的 sourceRunId（${ref.sourceRunId}）与当前运行来源不匹配。` }
      }
      evidenceRefs.push(ref)
      continue
    }

    const matches = matchingRefs(slots, ref)
    const matched = matches.map(m => m.link)
    if (matched.length > 1 && ((!ref.comparison && !ref.caseId) || new Set(matched.map(m => m.comparison)).size > 1)) {
      return { ok: false, error: '引用对应多条实测记录，请明确指定案例、侧别和复答次序。' }
    }
    if (!matched.length) {
      return {
        ok: false,
        error: 'evidenceRefs 中的引用字段未匹配到当前运行的同一实测槽位（请核对案例、侧别、复答次序、执行编号、criterion 判项编号、判据/评判版本、来源运行或 observation 是否属于同一条记录）。',
      }
    }
    if (matches.some(({ slot }) => (slot.diagnostic || slot.installation) && !slots.submissionVerified(slot)))
      return { ok: false, error: '无法核实所引答卷的原件、执行记录或访问权限。' }
    evidenceRefs.push(...matched)
  }
  return { ok: true, evidenceRefs }
}

function validCandidateNumbers(run: Run): Set<number> {
  const candidates = new Set<number>()
  const add = (n?: number) => {
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 1) candidates.add(n)
  }
  add(run.selectedAttempt)
  add(run.acceptance?.candidate)
  add(run.selectionRationale?.candidate)
  add(run.delivery?.candidate)
  if (run.attempts?.length) {
    for (let i = 0; i < run.attempts.length; i++) {
      add(i + 1)
    }
  }
  for (const item of run.contrasts ?? []) add(item.candidate)
  if (run.skills?.length || run.versionKind === 'bare') add(1)
  return candidates
}

export function validateOpinionRevisionInput(
  run: Run,
  input: UserOpinionInput,
  records?: AuthorityRecords,
): { ok: true; target?: OpinionTarget; evidenceRefs?: OpinionEvidenceRef[] } | { ok: false; error: string } {
  if (!input.basis.trim()) {
    return { ok: false, error: '需要提供非空的意见依据（basis）。' }
  }
  const projected = (input.supersedes || input.rebuts) ? projectRunOpinions(run, records, undefined, {
    reader: input.audience === 'shared' ? 'development' : 'user',
  }) : { opinions: [] }
  const byId = new Map(projected.opinions.map((op) => [op.id, op]))

  let supersededOp: ProjectedOpinion | undefined
  if (input.supersedes) {
    const target = byId.get(input.supersedes)
    if (!target) {
      return { ok: false, error: `要更正的原意见 ${input.supersedes} 不存在。` }
    }
    if (target.author !== 'user') {
      return {
        ok: false,
        error: `不能替原作者（${target.author}）修改意见 ${input.supersedes}；其他角色请使用 rebuts 署名提出反驳。`,
      }
    }
    if ((target.audience ?? 'shared') !== (input.audience ?? 'private'))
      return { ok: false, error: '更正须与原意见使用相同的可见范围。如需单独记录请使用 rebuts。' }
    if (target.supersededBy) {
      return {
        ok: false,
        error: `意见 ${input.supersedes} 已被 ${target.supersededBy} 替代，不再是当前版本；请指向最新有效意见。`,
      }
    }
    supersededOp = target
  }

  if (input.rebuts) {
    if (!byId.has(input.rebuts)) {
      return { ok: false, error: `要反驳的目标意见 ${input.rebuts} 不存在。` }
    }
  }

  let target = input.target ?? supersededOp?.target ?? (input.rebuts ? byId.get(input.rebuts)?.target : undefined)
  if (target?.kind === 'candidate' || target?.kind === 'comparison') {
    const known = validCandidateNumbers(run)
    if (!known.size) return { ok: false, error: '当前运行没有候选版本。' }
    if (target.candidate !== undefined && !known.has(target.candidate))
      return { ok: false, error: '指定的候选版本编号不存在。' }
    if (target.kind === 'candidate' && target.side && target.side !== 'candidate')
      return { ok: false, error: '指定的候选版本与侧别不符。' }
    const candidate = target.candidate ?? run.selectedAttempt ?? (known.size === 1 ? [...known][0] : undefined)
    if (!candidate) return { ok: false, error: '请指定所指候选版本的编号。' }
    target = target.kind === 'candidate' ? { kind: 'candidate', side: 'candidate', candidate }
      : { kind: 'comparison', sides: ['original', 'candidate'], candidate }
  } else if (target?.kind === 'baseline') {
    if (target.side && target.side !== 'original') return { ok: false, error: '起始版本与侧别不符。' }
    target = { kind: 'baseline', side: 'original' }
  } else if (target?.kind === 'run') target = { kind: 'run' }
  if (input.originalRefs?.length) {
    const origCheck = validateOriginalRefs(run, input.originalRefs, { records })
    if (!origCheck.ok) return origCheck
    if (!input.originalRefs.every(originalAccess(run, records)))
      return { ok: false, error: '部分原件当前不可访问，请核对原件授权。' }
  }

  if (!input.evidenceRefs?.length) return { ok: true, target }
  const checked = validateEvidenceRefs(run, input.evidenceRefs, records)
  return checked.ok ? { ...checked, target } : checked
}

function toCheck(res: { allowed: true } | { allowed: false; reason: string }, code?: string): OperationCheck {
  return res.allowed ? { allowed: true } : { allowed: false, reason: res.reason, ...(code && { code }) }
}

export function computeOperationPermissions(
  run: Run,
  records?: AuthorityRecords,
): OperationPermissions {
  const isReady = run.stage === 'ready'
  const isFinished = isReady || run.stage === 'unchanged'
  const hasBundle = isReady && Boolean(run.delivery?.archiveSha256)
  const hasArchive = hasBundle && (!records?.archive || Boolean(records.archive(run.id, run.delivery?.archiveSha256)))

  // 1. Isolated local tryout / workbench: NOT blocked by block_publication or trialOnly!
  let isolatedUse: OperationCheck
  if (!hasBundle) {
    isolatedUse = { allowed: false, reason: '当前运行没有已打包的交付组件，无法启动隔离试用或工作台。', code: 'no_bundle' }
  } else if (!hasArchive) {
    isolatedUse = { allowed: false, reason: '交付归档文件缺失或无法核实，已暂停隔离试用与工作台。', code: 'missing_archive' }
  } else {
    isolatedUse = toCheck(canRunIsolatedUse(run, records), 'blocked')
  }

  // 2. Personal self-download (ZIP): blocked by block_publication, trialOnly, allowDistribution:false, revoked.
  let selfDownload: OperationCheck
  if (!hasBundle) {
    selfDownload = { allowed: false, reason: '当前运行未生成可下载的交付包。', code: 'no_bundle' }
  } else if (!hasArchive) {
    selfDownload = { allowed: false, reason: '交付归档文件缺失或无法核实，已阻止下载。', code: 'missing_archive' }
  } else {
    selfDownload = toCheck(canSelfDownload(run, records), 'blocked')
  }

  // 3. Read-only delivery/assessment report (?format=report): allowed for completed runs even under block_publication or archive.
  const reportDownload: OperationCheck = isFinished
    ? { allowed: true }
    : { allowed: false, reason: '运行尚未结束，暂不能导出只读报告。', code: 'not_finished' }

  const target = selectionTarget(run, records, hasArchive)
  const selectForProject = toCheck(target, target.allowed ? undefined : target.code)

  // 5. Project share & public release: fail-closed on missing bundle/archive or missing license/required probes.
  const shareProject: OperationCheck = !hasBundle
    ? { allowed: false, reason: '当前运行没有可分享的交付包。', code: 'no_bundle' }
    : !hasArchive
      ? { allowed: false, reason: '交付归档文件缺失或无法核实，已阻止项目分享。', code: 'missing_archive' }
      : toCheck(canShareOrRelease(run, records, 'project'), 'blocked')

  const releasePublic: OperationCheck = !hasBundle
    ? { allowed: false, reason: '当前运行没有可公开发布的交付包。', code: 'no_bundle' }
    : !hasArchive
      ? { allowed: false, reason: '交付归档文件缺失或无法核实，已阻止公开发布。', code: 'missing_archive' }
      : toCheck(canShareOrRelease(run, records, 'public'), 'blocked')

  // 6. Baseline reuse (auto vs explicit).
  const useAsBaselineAuto = toCheck(canUseAsBaseline(run, records, { explicit: false }), 'blocked')
  const useAsBaselineExplicit = toCheck(canUseAsBaseline(run, records, { explicit: true }), 'blocked')

  return {
    isolatedUse,
    selfDownload,
    reportDownload,
    selectForProject,
    shareProject,
    releasePublic,
    useAsBaselineAuto,
    useAsBaselineExplicit,
  }
}
