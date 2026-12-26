import type { Comparison, Run, Skill, Verdict } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import type { Runtime } from './config.ts'
import { sameDeployment } from './contrast-contract.ts'
import {
  canRegradeComparison,
  canRunIsolatedUse,
  canSelectForProject,
  canSelfDownload,
  canShareOrRelease,
  canUseAsBaseline,
  isRootDevelopmentRevoked,
  isSnapshotArchived,
  resolveRunAuthority,
  type AuthorityRecords,
} from './controls.ts'
import { deliveryEvidenceStatus } from './delivery-attempt.ts'
import { failedInstallationChecks } from './delivery-report.ts'
import {
  selectionFor,
  type FieldAction,
  type FieldChoices,
  type ReplacementAction,
  type ReuseAction,
  type ScopedReplacementChoice,
  type ScopedReuseChoice,
} from './field/choice-contract.ts'
import { resolveComparisonReceipt, type ResolvedComparisonReceipt } from './sealed-submission.ts'
import { dailyLimitations } from './field/publication.ts'
import type {
  FieldLink,
  FieldReport,
  OpinionAuthor,
  OpinionPurpose,
  OpinionTarget,
  OpinionValidity,
  OriginalRef,
} from './field/types.ts'
import { securityCleanText } from './knowledge-filter.ts'
import type {
  OperationCheck,
  OperationPermissions,
  OpinionEvidenceRef,
  OpinionRevision,
  ProjectedOpinion,
  UserVerificationReport,
} from './material-groups.ts'
import { privateContent, securitySecret } from './planner-data.ts'

export type OpinionReader = 'user' | 'delivery' | 'development'

export function comparisonCaseId(row?: Pick<Comparison, 'caseId' | 'publicCase' | 'sample'>): string | undefined {
  return row?.caseId ?? row?.publicCase?.id ?? row?.sample?.id
}

export function hasRunCandidate(run: Pick<Run, 'skills' | 'selectedAttempt' | 'versionKind'>): boolean {
  return Boolean(run.skills?.length || run.selectedAttempt || run.versionKind === 'bare')
}

export function isTextCredentialSafe(value: unknown, runtime?: Runtime): value is string {
  if (typeof value !== 'string') return false
  if (
    privateContent(value, runtime?.planner?.apiKey) ||
    privateContent(value, runtime?.actor?.apiKey) ||
    securitySecret(value, runtime?.planner?.apiKey) ||
    securitySecret(value, runtime?.actor?.apiKey)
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

function inferTargetFromLinks(
  links: FieldLink[] | undefined,
  candidate?: number,
): OpinionTarget | undefined {
  if (!links?.length) return undefined
  const sides = [...new Set(links.map((l) => l.side))] as ('candidate' | 'original')[]
  if (sides.length === 2) return { kind: 'comparison', ...(candidate !== undefined && { candidate }), sides }
  if (sides[0] === 'candidate') return { kind: 'candidate', ...(candidate !== undefined && { candidate }), side: 'candidate' }
  return { kind: 'baseline', side: 'original' }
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
    const idx = rows.findIndex((row) => comparisonCaseId(row) === targetId)
    return idx >= 0 ? { index: idx + 1, row: rows[idx]! } : undefined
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

type VerdictState = 'pass' | 'fail' | 'uncertain' | 'ungraded'

function verdictState(verdict?: Verdict): VerdictState {
  if (!verdict || verdict.ungraded) return 'ungraded'
  return verdict.status
}

function revisionTransitionForSide(
  targetRow: Comparison,
  side: 'original' | 'candidate',
  ref: OpinionEvidenceRef,
  op: ProjectedOpinion,
): {
  applied: boolean
  before?: VerdictState
  after: VerdictState
  criteriaDriftedWithoutProof: boolean
} {
  const afterVerdict = side === 'candidate' ? targetRow.candidateVerdict : targetRow.originalVerdict
  const after = verdictState(afterVerdict)
  const currentVersion = ref.evaluationVersion
    ? afterVerdict?.version
    : (targetRow.grading?.version ?? afterVerdict?.version)
  const refVersion = ref.evaluationVersion ?? ref.criteriaVersion
  const allApplied = (targetRow.revisions ?? []).filter((rev) => !rev.status || rev.status === 'applied')

  let relevant = allApplied
  if (refVersion) {
    const matchIdx = allApplied.findIndex((rev) => {
      const priorVerdict = side === 'candidate' ? rev.candidate : rev.original
      const priorVersion = ref.evaluationVersion
        ? priorVerdict?.version
        : (rev.grading?.version ?? priorVerdict?.version)
      return priorVersion === refVersion
    })
    if (matchIdx >= 0) {
      relevant = allApplied.slice(matchIdx)
    } else if (currentVersion && refVersion === currentVersion) {
      relevant = op.at !== undefined ? allApplied.filter((rev) => rev.at > op.at!) : []
    }
  } else if (op.at !== undefined) {
    relevant = allApplied.filter((rev) => rev.at >= op.at!)
  }

  if (!relevant.length) {
    const criteriaDriftedWithoutProof = Boolean(
      (ref.criteriaVersion && targetRow.grading?.version && ref.criteriaVersion !== targetRow.grading.version) ||
        (ref.evaluationVersion && afterVerdict?.version && ref.evaluationVersion !== afterVerdict.version),
    )
    return { applied: false, after, criteriaDriftedWithoutProof }
  }

  const first = relevant[0]!
  const beforeVerdict = side === 'candidate' ? first.candidate : first.original
  return {
    applied: true,
    before: verdictState(beforeVerdict),
    after,
    criteriaDriftedWithoutProof: false,
  }
}

function flipContradictsOpinion(
  op: ProjectedOpinion,
  side: 'original' | 'candidate',
  before: VerdictState,
  after: 'pass' | 'fail',
): boolean {
  if (before === after) return false
  if (op.purpose === 'batch') {
    if (op.assessment === 'meets') return after === 'fail'
    if (op.assessment === 'violates') return after === 'pass'
    return false
  }
  if (op.purpose === 'replacement') {
    if (op.action === 'replace') {
      return (side === 'candidate' && after === 'fail') || (side === 'original' && after === 'pass')
    }
    if (op.action === 'retain') {
      return (side === 'candidate' && after === 'pass') || (side === 'original' && after === 'fail')
    }
    if (op.action === 'split') return true
  }
  if (op.purpose === 'reuse') {
    const targetSide: 'candidate' | 'original' =
      op.target?.kind === 'candidate'
        ? 'candidate'
        : op.target?.kind === 'baseline'
          ? 'original'
          : side
    if (op.action === 'use' || op.action === 'trial') {
      return side === targetSide && after === 'fail'
    }
    if (op.action === 'avoid') {
      return side === targetSide && after === 'pass'
    }
  }
  if (op.decision === 'adopt') {
    return (side === 'candidate' && after === 'fail') || (side === 'original' && after === 'pass')
  }
  if (op.decision === 'keep') {
    return (side === 'candidate' && after === 'pass') || (side === 'original' && after === 'fail')
  }
  if (op.decision === 'alternatives') return true
  return false
}

function opinionDependsOnCandidateUse(op: ProjectedOpinion): boolean {
  if (op.source === 'selection_rationale') {
    return op.decision !== 'keep' && op.decision !== 'no_selection'
  }
  if (op.purpose === 'reuse') {
    const isCandidate =
      op.target?.kind === 'candidate' ||
      op.target?.kind === 'comparison' ||
      op.links?.some((l) => l.side === 'candidate') ||
      op.evidenceRefs?.some((r) => r.side === 'candidate')
    return Boolean(isCandidate && (op.action === 'use' || op.action === 'trial'))
  }
  if (op.purpose === 'replacement') {
    return op.action === 'replace' || op.action === 'split'
  }
  if (op.decision === 'adopt' || op.decision === 'alternatives') return true
  return false
}

function opinionClaimsSwitch(op: ProjectedOpinion): boolean {
  if (op.purpose === 'replacement' && (op.action === 'replace' || op.action === 'retain' || op.action === 'split')) {
    return true
  }
  if (op.source === 'opinion_revision' && (op.decision === 'adopt' || op.decision === 'alternatives')) {
    return true
  }
  return false
}

function allEvidenceRefs(op: ProjectedOpinion): OpinionEvidenceRef[] {
  const refs: OpinionEvidenceRef[] = []
  for (const l of op.links ?? []) {
    refs.push({
      comparison: l.comparison,
      caseId: l.caseId,
      side: l.side,
      repeat: l.repeat,
      executionId: l.executionId,
      sourceRunId: l.sourceRunId,
      criteriaVersion: l.criteriaVersion,
      evaluationVersion: l.evaluationVersion,
      observation: l.observation,
    })
  }
  for (const r of op.evidenceRefs ?? []) refs.push(r)
  return refs
}

export function sanitizeChoices(choices: FieldChoices, runtime?: Runtime): FieldChoices {
  const cleanCondition = (condition?: string, validity?: string) => {
    if (!condition || validity === 'withheld_access') return undefined
    return isTextCredentialSafe(condition, runtime) ? condition : undefined
  }
  return {
    batch: { ...choices.batch },
    reuse: choices.reuse.map(({ condition, validityReason, ...item }) => {
      const safeCondition = cleanCondition(condition, item.validity)
      const safeReason =
        validityReason && isTextCredentialSafe(validityReason, runtime) ? validityReason : undefined
      return {
        ...item,
        ...(safeCondition && { condition: safeCondition }),
        ...(safeReason && { validityReason: safeReason }),
      }
    }),
    replacement: choices.replacement.map(({ condition, validityReason, ...item }) => {
      const safeCondition = cleanCondition(condition, item.validity)
      const safeReason =
        validityReason && isTextCredentialSafe(validityReason, runtime) ? validityReason : undefined
      return {
        ...item,
        ...(safeCondition && { condition: safeCondition }),
        ...(safeReason && { validityReason: safeReason }),
      }
    }),
    ...(choices.reviewedPairs !== undefined && { reviewedPairs: choices.reviewedPairs }),
  }
}

export type OpinionProjection = {
  opinions: ProjectedOpinion[]
  choices?: FieldChoices
  businessDecision?: Run['decision']
  decision?: Run['decision']
  unverifiedDeliveryReason?: string
  limitations: string[]
  suspensionNotice?: string
  supplementRestriction?: NonNullable<Run['delivery']>['supplementRestriction']
  userVerificationConstraint?: {
    status: 'failed' | 'incomplete' | 'blocked' | 'missing'
    reason: string
  }
}

function failedSupplementInfo(
  run: Run,
  records?: AuthorityRecords,
): NonNullable<Run['delivery']>['supplementRestriction'] | undefined {
  if (run.delivery?.supplementRestriction) return run.delivery.supplementRestriction
  const sha = run.delivery?.archiveSha256
  if (!sha || !records?.deliverySupplements) return undefined
  const supplements = records.deliverySupplements(run.id, sha)
  if (!supplements.length) return undefined
  const failedEntries: string[] = []
  let latestFailedAt = 0
  for (const supplement of supplements) {
    const issues = failedInstallationChecks(supplement.report)
    failedEntries.push(...issues)
    if (issues.length) latestFailedAt = Math.max(latestFailedAt, supplement.at)
  }
  if (!failedEntries.length) return undefined
  const uniqueFailed = [...new Set(failedEntries)]
  return {
    at: latestFailedAt || Date.now(),
    archiveSha256: sha,
    failedEntries: uniqueFailed,
    reason: `同包补验证明必需入口或安装条件已失败（${uniqueFailed.join('、')}），已立即限制该交付包可用性并撤回依赖该包的候选版建议（原始交付记录与 ZIP 未修改）。`,
  }
}

function failedRequiredDeliveryReason(
  run: Run,
  supplement?: NonNullable<Run['delivery']>['supplementRestriction'],
): { fact: 'delivery_counterevidence' | 'required_entry_failed'; reason: string } | undefined {
  if (supplement) return { fact: 'required_entry_failed', reason: supplement.reason }
  const status = deliveryEvidenceStatus(run.delivery)
  if (!status || status.kind === 'unverified') return undefined
  if (status.kind === 'counterevidence') {
    return { fact: 'delivery_counterevidence', reason: status.reason }
  }
  // During a retryable packaging attempt whose prior delivery report was cleared
  // for retry, do not retroactively wipe the saved task decision before re-running.
  if (
    run.phase === 'packaging' &&
    run.stage !== 'ready' &&
    !run.delivery?.report &&
    !run.delivery?.supplementRestriction
  ) {
    return undefined
  }
  return { fact: 'required_entry_failed', reason: status.reason }
}

function resolveUserVerificationConstraint(
  run: Run,
  records: AuthorityRecords | undefined,
  report: UserVerificationReport | undefined,
): OpinionProjection['userVerificationConstraint'] | undefined {
  const targetFinished = run.stage === 'ready' || run.stage === 'unchanged'
  if (report) {
    if (report.mandatoryFailed > 0) {
      return {
        status: 'failed',
        reason: `用户单独核验中有 ${report.mandatoryFailed} 项必检未通过，已限制受影响的候选版建议（原始研发意见与不相关结论保持不变）。`,
      }
    }
    if (report.mandatoryUnmeasured > 0 || report.status === 'blocked' || report.status === 'incomplete') {
      return {
        status: report.status === 'blocked' ? 'blocked' : 'incomplete',
        reason:
          report.constraintReason ||
          `用户单独核验存在 ${report.mandatoryUnmeasured} 项必检未完成或受阻，相关候选版建议待核实（不宣称全面达标）。`,
      }
    }
    return undefined
  }
  if (targetFinished && records?.userVerificationCases) {
    const mandatoryCases = records.userVerificationCases(run.id).filter((c) => c.mandatory)
    if (mandatoryCases.length) {
      return {
        status: 'missing',
        reason: `用户指定的 ${mandatoryCases.length} 项必检核验尚未完成，对应承诺未满足，受影响的候选版建议暂不可作为最终推荐。`,
      }
    }
  }
  return undefined
}

export function projectRunOpinions(
  run: Run,
  records?: AuthorityRecords,
  runtime?: Runtime,
  options: { reader?: OpinionReader; space?: AcceptanceSpace; userVerification?: UserVerificationReport } = {},
): OpinionProjection {
  const reader = options.reader ?? 'user'
  const space = options.space ?? run.acceptance
  const report = space?.field?.report
  const candidateNo = space?.candidate ?? run.selectedAttempt
  const opinions: ProjectedOpinion[] = []
  const limitations: string[] = []

  // 1. Lead agent's selection rationale (only on top-level run projection).
  if (space === run.acceptance && run.selectionRationale?.reason?.trim()) {
    opinions.push({
      id: 'lead-selection',
      author: 'planner',
      purpose: 'selection',
      target:
        run.selectionRationale.candidate > 0
          ? { kind: 'candidate', candidate: run.selectionRationale.candidate, side: 'candidate' }
          : { kind: 'baseline', side: 'original' },
      text: run.selectionRationale.reason,
      decision: run.recommendation ?? (run.decision === 'adopt' || run.decision === 'keep' || run.decision === 'alternatives' || run.decision === 'no_selection' ? run.decision : undefined),
      validity: 'valid',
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
        author: finding.author ?? 'reviewer',
        purpose: finding.area,
        target: finding.target ?? inferTargetFromLinks(finding.links, candidateNo),
        condition: finding.condition,
        action: finding.action,
        assessment: finding.assessment,
        text: finding.text,
        authorNote: finding.authorNote,
        links: finding.links,
        originalRefs: finding.originalRefs,
        supersedes: finding.supersedes,
        rebuts: finding.rebuts,
        validity: 'valid',
        source: 'field_finding',
      })
    }
  }

  // 3. Formal opinion revisions / rebuttals (only on top-level run projection).
  if (space === run.acceptance && run.opinionRevisions?.length) {
    for (const rev of run.opinionRevisions) {
      opinions.push({
        id: rev.id,
        at: rev.at,
        author: rev.author,
        purpose: rev.area ?? (rev.rebuts ? 'note' : rev.decision ? 'selection' : 'note'),
        target: rev.target,
        condition: rev.condition,
        action: rev.action,
        decision: rev.decision,
        text: rev.basis,
        limitations: rev.limitations,
        evidenceRefs: rev.evidenceRefs,
        originalRefs: rev.originalRefs,
        supersedes: rev.supersedes,
        rebuts: rev.rebuts,
        validity: 'valid',
        source: 'opinion_revision',
      })
    }
  }

  // Apply explicit same-author supersedes links (never altering other opinions).
  const byId = new Map(opinions.map((op) => [op.id, op]))
  for (const op of opinions) {
    if (!op.supersedes) continue
    const target = byId.get(op.supersedes)
    if (target && target.author === op.author) {
      target.validity = 'superseded'
      target.supersededBy = op.id
      target.validityReason = `已被原作者于意见 ${op.id} 正式更正。`
    }
  }

  // Gather current facts for per-opinion invalidation.
  const sameDeploy = space === run.acceptance && isSameDeploymentRun(run, records)
  const supplement = space === run.acceptance ? failedSupplementInfo(run, records) : undefined
  const deliveryFailure = space === run.acceptance ? failedRequiredDeliveryReason(run, supplement) : undefined
  const deliveryStatus = space === run.acceptance ? deliveryEvidenceStatus(run.delivery) : undefined
  const unverifiedDelivery = deliveryStatus?.kind === 'unverified' ? deliveryStatus : undefined
  const authority = space === run.acceptance ? resolveRunAuthority(run, records) : undefined
  const revokedReason = authority?.revokedBlocks[0]?.reason
  const suspendedSet = new Set(run.regradeSuspension?.affectedComparisons ?? [])
  const userReport =
    reader === 'user' && space === run.acceptance
      ? (options.userVerification ?? records?.userVerificationReport?.(run.id))
      : undefined
  const userConstraint =
    reader === 'user' && space === run.acceptance
      ? resolveUserVerificationConstraint(run, records, userReport)
      : undefined

  const markInvalid = (
    op: ProjectedOpinion,
    nextValidity: Exclude<OpinionValidity, 'valid' | 'superseded'>,
    fact: string,
    reason: string,
  ) => {
    if (op.validity === 'superseded') return
    const facts = (op.invalidatedFacts ??= [])
    if (!facts.includes(fact)) facts.push(fact)
    // Priority: withheld_access > invalidated > pending_review
    if (
      op.validity === 'valid' ||
      (op.validity === 'pending_review' && (nextValidity === 'invalidated' || nextValidity === 'withheld_access')) ||
      (op.validity === 'invalidated' && nextValidity === 'withheld_access')
    ) {
      op.validity = nextValidity
      op.validityReason = reason
    }
  }

  for (const op of opinions) {
    // A. Real credential safety check (never hides clean text for commitment gaps or sameDeployment).
    if (!isTextCredentialSafe(op.text, runtime) || (op.authorNote && !isTextCredentialSafe(op.authorNote, runtime))) {
      markInvalid(op, 'withheld_access', 'credential_protected', '该条意见包含受保护凭据或受限路径，按访问边界未展示原文。')
      op.text = ''
      delete op.authorNote
      continue
    }
    if (op.validity === 'superseded') continue

    // B. Identical deployments on both sides: cannot claim switch gain, keep factual text & reuse intact.
    if (sameDeploy && opinionClaimsSwitch(op)) {
      markInvalid(
        op,
        'invalidated',
        'same_deployment',
        '两侧实际部署相同，重复作答不能声称测出了换版收益；原意见保留供查阅，不再作为换版推荐。',
      )
    }

    // C. Failed required entry / installation / delivery counterevidence: invalidate ONLY candidate-dependent opinions.
    if (deliveryFailure && opinionDependsOnCandidateUse(op)) {
      markInvalid(op, 'invalidated', deliveryFailure.fact, deliveryFailure.reason)
    }

    // D. Direct material revocation on the run: invalidate candidate adoption/use opinions depending on revoked materials.
    if (revokedReason && opinionDependsOnCandidateUse(op)) {
      markInvalid(op, 'invalidated', 'material_revoked', `${revokedReason}，依赖该材料的建议已失效。`)
    }

    // E. Partial regrade suspension & directional formal regrade flip checks on cited (case, side, repeat).
    const refs = allEvidenceRefs(op)
    if (space === run.acceptance && suspendedSet.size && !refs.length && op.source === 'selection_rationale') {
      markInvalid(
        op,
        'pending_review',
        'regrade_suspended',
        `案例 ${[...suspendedSet].map((n) => '#' + n).join('、')} 处于共同判据重判暂缓范围，该选版理由待核实。`,
      )
    }
    if (refs.length && space === run.acceptance) {
      const citedRepeats = new Set(
        refs
          .filter((r) => r.repeat !== undefined)
          .map((r) => {
            const res = resolveComparisonForRef(run, r)
            const c = res?.index ?? (r.caseId === undefined ? r.comparison : undefined)
            return c !== undefined ? `${c}:${r.side ?? '*'}:${r.repeat}` : ''
          })
          .filter(Boolean),
      )
      for (const ref of refs) {
        const resolved = resolveComparisonForRef(run, ref)
        const compNo = resolved?.index ?? (ref.caseId === undefined ? ref.comparison : undefined)
        if (compNo !== undefined && suspendedSet.has(compNo)) {
          markInvalid(
            op,
            'pending_review',
            'regrade_suspended',
            `引用的案例 #${compNo} 处于共同判据重判暂缓范围，该条意见待核实。`,
          )
        }
        if (!resolved) continue
        const targetRow =
          ref.repeat !== undefined && ref.repeat >= 1
            ? resolved.row.repetitions?.[ref.repeat - 1]
            : resolved.row
        if (!targetRow) continue

        const sides: ('original' | 'candidate')[] = ref.side
          ? [ref.side]
          : (['original', 'candidate'] as const).filter(
              (s) => Boolean(targetRow[s] || (s === 'candidate' ? targetRow.candidateVerdict : targetRow.originalVerdict)),
            )

        for (const side of sides) {
          const transition = revisionTransitionForSide(targetRow, side, ref, op)
          if (transition.applied && transition.before !== transition.after) {
            if (transition.after === 'uncertain' || transition.after === 'ungraded') {
              markInvalid(
                op,
                'pending_review',
                'regrade_uncertain',
                `正式重判使该意见引用的案例 #${resolved.index} 结论变为未定，该条意见待复核。`,
              )
            } else if (ref.repeat !== undefined) {
              markInvalid(
                op,
                'invalidated',
                'regrade_overturned',
                `正式重判改变了该意见明确引用的案例 #${resolved.index} 第 ${ref.repeat} 次复答结论，原意见保留供查阅，不再作为该范围的当前推荐。`,
              )
            } else if (flipContradictsOpinion(op, side, transition.before!, transition.after)) {
              markInvalid(
                op,
                'invalidated',
                'regrade_overturned',
                `正式重判推翻了该意见引用的案例 #${resolved.index} 结果，原意见保留供查阅，不再作为该范围的当前推荐。`,
              )
            } else {
              markInvalid(
                op,
                'pending_review',
                'regrade_changed',
                `正式重判改变了该意见引用的案例 #${resolved.index} 结果，原意见待复核。`,
              )
            }
          } else if (!transition.applied && transition.criteriaDriftedWithoutProof) {
            markInvalid(
              op,
              'pending_review',
              'criteria_changed',
              `案例 #${resolved.index} 的判据版本已更新，该意见引用的旧判据结果待复核。`,
            )
          }

          // When citing only a first answer (`ref.repeat === undefined`), never mechanically
          // overturn the opinion for an uncited repeat flip; surface the repeat counterexample
          // as a factual limitation alongside the intact opinion for author and user review.
          if (ref.repeat === undefined && resolved.row.repetitions?.length) {
            for (const [repIndex, rep] of resolved.row.repetitions.entries()) {
              const repNo = repIndex + 1
              if (
                citedRepeats.has(`${resolved.index}:${side}:${repNo}`) ||
                citedRepeats.has(`${resolved.index}:*:${repNo}`)
              ) {
                continue
              }
              const repTransition = revisionTransitionForSide(
                rep,
                side,
                { ...ref, criteriaVersion: undefined, evaluationVersion: undefined },
                op,
              )
              if (!repTransition.applied || repTransition.before === repTransition.after) continue
              if (
                repTransition.after === 'fail' ||
                repTransition.after === 'uncertain' ||
                repTransition.after === 'ungraded'
              ) {
                limitations.push(
                  `正式重判使案例 #${resolved.index}（${side === 'candidate' ? '候选版' : '起始版'}）未被意见 ${op.id} 引用的第 ${repNo} 次同题复答变为${repTransition.after === 'fail' ? '未通过' : '未定'}，原意见与该复答反例一并保留供作者与用户核对。`,
                )
              }
            }
          }
        }
      }
    }

    // F. Mandatory user-only checks (STRICTLY reader === 'user'; never leaked into delivery/development!).
    if (userConstraint && opinionDependsOnCandidateUse(op)) {
      if (userConstraint.status === 'failed') {
        markInvalid(op, 'invalidated', 'mandatory_user_check_failed', userConstraint.reason)
      } else {
        markInvalid(op, 'pending_review', 'mandatory_user_check_incomplete', userConstraint.reason)
      }
    }
  }

  // Project multi-scoped FieldChoices solely from projected opinions[] validity
  // so opinions[id], field.findings[id], and field.choices.*[id] never disagree.
  let projectedChoices: FieldChoices | undefined
  if (report?.choices) {
    const opinionById = new Map(opinions.map((op) => [op.id, op]))
    const reuse: ScopedReuseChoice[] = report.choices.reuse.map((item) => {
      const linked = item.findingId ? opinionById.get(item.findingId) : undefined
      if (!linked) return { ...item }
      const { validity: _v, validityReason: _r, ...cleanItem } = item
      return {
        ...cleanItem,
        validity: linked.validity,
        ...(linked.validityReason && { validityReason: linked.validityReason }),
      }
    })
    const replacement: ScopedReplacementChoice[] = report.choices.replacement.map((item) => {
      const linked = item.findingId ? opinionById.get(item.findingId) : undefined
      if (!linked) return { ...item }
      const { validity: _v, validityReason: _r, ...cleanItem } = item
      return {
        ...cleanItem,
        validity: linked.validity,
        ...(linked.validityReason && { validityReason: linked.validityReason }),
      }
    })
    // Include valid standalone/superseding opinion_revisions that declare explicit reuse/replacement actions.
    // Never silently default an unspecified reuse target to 'candidate'.
    for (const op of opinions) {
      if (op.source !== 'opinion_revision' || op.validity !== 'valid') continue
      if (op.purpose === 'reuse' && (op.action === 'trial' || op.action === 'use' || op.action === 'avoid')) {
        const resolvedTarget =
          op.target?.kind === 'candidate' || op.target?.kind === 'baseline'
            ? op.target
            : op.supersedes
              ? byId.get(op.supersedes)?.target
              : undefined
        if (resolvedTarget?.kind === 'candidate' || resolvedTarget?.kind === 'baseline') {
          reuse.push({
            findingId: op.id,
            side: resolvedTarget.kind === 'baseline' ? 'original' : 'candidate',
            action: op.action as ReuseAction,
            ...(op.condition && { condition: op.condition }),
            validity: op.validity,
          })
        }
      } else if (op.purpose === 'replacement' && (op.action === 'replace' || op.action === 'retain' || op.action === 'split')) {
        replacement.push({
          findingId: op.id,
          action: op.action as ReplacementAction,
          ...(op.condition && { condition: op.condition }),
          validity: op.validity,
        })
      }
    }
    const activeReviewedPairs = replacement
      .filter((item) => !item.validity || item.validity === 'valid')
      .reduce((max, item) => Math.max(max, item.reviewedPairs ?? 0), 0)
    const rawChoices: FieldChoices = {
      batch: { ...report.choices.batch },
      reuse,
      replacement,
      ...(activeReviewedPairs
        ? { reviewedPairs: activeReviewedPairs }
        : report.choices.reviewedPairs && replacement.some((r) => !r.validity || r.validity === 'valid')
          ? { reviewedPairs: report.choices.reviewedPairs }
          : {}),
    }
    projectedChoices = sanitizeChoices(rawChoices, runtime)
  }

  // Separate business decision (from opinions & true factual invalidations) from
  // top-level operational decision (which is also constrained by unverified technical probes).
  let businessDecision = run.decision
  if (projectedChoices && businessDecision !== 'clarify') {
    businessDecision = selectionFor(projectedChoices)
  } else if (space === run.acceptance && businessDecision !== 'clarify') {
    const validSelectionOpinions = opinions.filter(
      (op) => op.purpose === 'selection' && op.validity === 'valid' && op.decision,
    )
    const leadSelection = byId.get('lead-selection')
    const hasServiceRegradeSelection = Boolean(
      run.opinionRevisions?.some(
        (rev) =>
          rev.author === 'service' &&
          rev.trigger === 'regrade' &&
          (rev.area === 'selection' || rev.decision !== undefined),
      ),
    )
    const baseClosingDecision =
      run.decision === 'adopt' ||
      run.decision === 'keep' ||
      run.decision === 'alternatives' ||
      run.decision === 'no_selection'
        ? run.decision
        : undefined
    // Aggregate all active non-superseded selection opinions order-independently.
    const activeDecisions = new Set<NonNullable<Run['decision']>>()
    for (const op of validSelectionOpinions) {
      if (op.decision && op.decision !== 'clarify') activeDecisions.add(op.decision)
    }
    if (!leadSelection && !hasServiceRegradeSelection && baseClosingDecision) {
      activeDecisions.add(baseClosingDecision)
    }
    if (activeDecisions.size === 1) {
      businessDecision = [...activeDecisions][0]
    } else if (activeDecisions.size > 1) {
      businessDecision = 'no_selection'
      limitations.push('存在未通过明确替代关系解决的并列选版意见分歧，保留全部有效意见供核对，暂不给出单一选版结论。')
    }
    if (
      (sameDeploy || deliveryFailure || revokedReason || userConstraint || run.regradeSuspension) &&
      (businessDecision === 'adopt' || businessDecision === 'alternatives')
    ) {
      businessDecision = 'no_selection'
    }
  }

  let decision = businessDecision
  if (unverifiedDelivery) {
    if (decision === 'adopt' || decision === 'alternatives') {
      decision = 'no_selection'
    }
    limitations.push(unverifiedDelivery.reason)
  }

  // Single source of truth for projected limitations (deduplicated, credential-safe).
  if (reader !== 'development' && report?.limitations?.length) {
    for (const note of report.limitations) {
      if (isTextCredentialSafe(note, runtime)) limitations.push(note)
    }
  }
  for (const op of opinions) {
    if (op.source === 'opinion_revision' && op.validity === 'valid' && op.limitations?.length) {
      for (const note of op.limitations) {
        if (isTextCredentialSafe(note, runtime)) limitations.push(note)
      }
    }
  }
  if (report && run.dailyRequest && !isRootDevelopmentRevoked(run)) {
    const dailyNotes = dailyLimitations(
      { ...report, ...(projectedChoices && { choices: projectedChoices }) },
      space === run.acceptance ? run : undefined,
      space?.candidate ? 'candidate' : 'original',
    )
    limitations.push(...dailyNotes)
  }
  if (opinions.some((op) => op.validity === 'withheld_access')) {
    limitations.push('部分意见包含受保护凭据或受限路径，按访问边界未展示原文，对应建议未计入汇总。')
  }
  let suspensionNotice: string | undefined
  if (space === run.acceptance && run.regradeSuspension) {
    const gaps = run.regradeSuspension.gaps.length
      ? run.regradeSuspension.gaps
      : run.regradeSuspension.failedComparisons.length
        ? run.regradeSuspension.failedComparisons.map((f) => `案例 #${f.comparison} 重判失败：${f.reason}`)
        : run.regradeSuspension.affectedComparisons.map((c) => `案例 #${c} 尚待按同批共同判据完成重判`)
    suspensionNotice = '共同判据重判存在未完成项，已暂缓受影响比较与建议，不混用新旧分数：' + gaps.join('；')
    limitations.push(suspensionNotice, ...gaps)
  }
  if (supplement) limitations.push(supplement.reason)
  if (userConstraint) limitations.push(userConstraint.reason)

  return {
    opinions,
    ...(projectedChoices && { choices: projectedChoices }),
    businessDecision,
    decision,
    ...(unverifiedDelivery && { unverifiedDeliveryReason: unverifiedDelivery.reason }),
    limitations: [...new Set(limitations)],
    ...(suspensionNotice && { suspensionNotice }),
    ...(supplement && { supplementRestriction: supplement }),
    ...(userConstraint && { userVerificationConstraint: userConstraint }),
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
  for (const exec of run.executionHistory ?? []) {
    add(exec.reusedFrom?.runId)
  }
  for (const item of run.sharedUserMaterials ?? []) add(item.sourceRunId)
  for (const item of run.developmentCases ?? []) add(item.sharedFromUserVerification?.sourceRunId)
  return ids
}

function rowGradingVersions(row: Comparison, side?: 'original' | 'candidate'): Set<string> {
  const versions = new Set<string>()
  const add = (value?: string) => {
    if (value?.trim()) versions.add(value.trim())
  }
  add(row.grading?.version)
  if (!side || side === 'original') add(row.originalVerdict?.version)
  if (!side || side === 'candidate') add(row.candidateVerdict?.version)
  for (const rev of row.revisions ?? []) {
    add(rev.version)
    add(rev.grading?.version)
    if (!side || side === 'original') add(rev.original?.version)
    if (!side || side === 'candidate') add(rev.candidate?.version)
  }
  return versions
}

export function validateOriginalRefs(
  run: Run,
  refs: OriginalRef[],
  options?: { baseline?: Skill[] },
): { ok: true } | { ok: false; error: string } {
  const sourceRuns = validSourceRunIds(run)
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
    add('plan', row.planId)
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
  for (const entry of run.sharedUserMaterials ?? []) {
    add('case', entry.id)
    add('case', entry.caseId)
    add('material', entry.id)
    add('material', entry.groupId)
  }
  add('case', run.primaryCaseId)
  add('case', run.repairTargetCaseId)
  add('case', run.validation?.id)
  for (const v of run.additionalValidations ?? []) add('case', v.id)

  // plan
  if (run.trialPlan) {
    add('plan', 'trialPlan')
    for (const item of run.trialPlan.items) add('plan', item.id)
  }
  if (run.acceptance?.casePlan) {
    add('plan', 'casePlan')
    for (const item of run.acceptance.casePlan.items) add('plan', item.id)
  }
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
    ...(options?.baseline ?? []),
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
    for (const sup of run.delivery.supplements ?? []) add('delivery', sup.archiveSha256)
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
  for (const ref of run.acceptance?.field?.references ?? []) add('recomputation', ref.receipt)
  for (const ref of run.acceptance?.field?.report?.coverage.referenceReviews ?? []) add('recomputation', ref.receipt)
  add('recomputation', run.acceptance?.field?.investigation?.receipt)

  for (const ref of refs) {
    const id = ref.id?.trim()
    if (!id) {
      return { ok: false, error: 'originalRefs 条目缺少有效的 id。' }
    }
    if (ref.sourceRunId !== undefined && !sourceRuns.has(ref.sourceRunId.trim())) {
      return { ok: false, error: `originalRefs 中的 sourceRunId（${ref.sourceRunId}）与当前运行来源不匹配。` }
    }
    const allowed = validByKind.get(ref.kind)
    if (!allowed || !allowed.has(id)) {
      return { ok: false, error: `originalRefs 引用的 ${ref.kind} 对象（${id}）在当前运行中不存在。` }
    }
  }
  return { ok: true }
}

type EvidenceSlot = {
  comparison?: number
  caseId?: string
  repeat?: number
  side: 'original' | 'candidate'
  executionIds: Set<string>
  sourceRunIds: Set<string>
  criteriaVersions: Set<string>
  evaluationVersions: Set<string>
  observations: Set<string>
}

function collectEvidenceSlots(run: Run): EvidenceSlot[] {
  const issuedLinks = new Map<
    string,
    {
      observations: Set<string>
      sourceRunIds: Set<string>
      criteriaVersions: Set<string>
      evaluationVersions: Set<string>
    }
  >()
  const recordLink = (link?: FieldLink) => {
    if (!link) return
    const key = `${link.comparison}:${link.side}:${link.repeat ?? 0}`
    let bucket = issuedLinks.get(key)
    if (!bucket) {
      bucket = {
        observations: new Set(),
        sourceRunIds: new Set(),
        criteriaVersions: new Set(),
        evaluationVersions: new Set(),
      }
      issuedLinks.set(key, bucket)
    }
    if (link.observation?.trim()) bucket.observations.add(link.observation.trim())
    if (link.sourceRunId?.trim()) bucket.sourceRunIds.add(link.sourceRunId.trim())
    if (link.criteriaVersion?.trim()) bucket.criteriaVersions.add(link.criteriaVersion.trim())
    if (link.evaluationVersion?.trim()) bucket.evaluationVersions.add(link.evaluationVersion.trim())
  }
  for (const finding of run.acceptance?.field?.report?.findings ?? []) {
    for (const link of finding.links ?? []) recordLink(link)
  }
  for (const dispute of run.acceptance?.field?.report?.disputes ?? []) {
    recordLink(dispute.link)
  }

  const execById = new Map((run.executionHistory ?? []).map((e) => [e.id, e]))
  const comparisonExecIds = new Set<string>()
  const slots: EvidenceSlot[] = []

  const addIfNonEmpty = (set: Set<string>, value?: string) => {
    if (value?.trim()) set.add(value.trim())
  }

  for (const [idx, row] of (run.comparisons ?? []).entries()) {
    const comparison = idx + 1
    const parentCaseId = comparisonCaseId(row)
    const entries: Array<[Comparison, number | undefined]> = [
      [row, undefined],
      ...(row.repetitions ?? []).map((rep, rIdx): [Comparison, number] => [rep, rIdx + 1]),
    ]
    for (const [item, repeatNo] of entries) {
      const slotCaseId = comparisonCaseId(item) ?? parentCaseId
      for (const side of ['original', 'candidate'] as const) {
        const verdict = side === 'candidate' ? item.candidateVerdict : item.originalVerdict
        const execId = item.executionIds?.[side]
        const reuse = item.reusedExecutions?.[side]
        if (!item[side] && !verdict && !execId && !reuse) continue

        const executionIds = new Set<string>()
        if (execId?.trim()) {
          executionIds.add(execId.trim())
          comparisonExecIds.add(execId.trim())
        }
        if (reuse?.executionId?.trim()) {
          executionIds.add(reuse.executionId.trim())
          comparisonExecIds.add(reuse.executionId.trim())
        }

        const localExec = execId ? execById.get(execId) : undefined
        const sourceRunIds = new Set<string>()
        addIfNonEmpty(sourceRunIds, run.id)
        addIfNonEmpty(sourceRunIds, item.sourceRunId)
        addIfNonEmpty(sourceRunIds, row.sourceRunId)
        addIfNonEmpty(sourceRunIds, reuse?.sourceRunId)
        addIfNonEmpty(sourceRunIds, verdict?.reusedFrom?.sourceRunId)
        addIfNonEmpty(sourceRunIds, localExec?.reusedFrom?.runId)

        const criteriaVersions = rowGradingVersions(item, side)
        if (!item.grading?.version) addIfNonEmpty(criteriaVersions, row.grading?.version)
        addIfNonEmpty(criteriaVersions, localExec?.grading)

        const evaluationVersions = new Set<string>()
        addIfNonEmpty(evaluationVersions, verdict?.version)
        for (const rev of item.revisions ?? []) {
          addIfNonEmpty(evaluationVersions, (side === 'candidate' ? rev.candidate : rev.original)?.version)
        }

        const observations = new Set<string>()
        const linkMeta = issuedLinks.get(`${comparison}:${side}:${repeatNo ?? 0}`)
        if (linkMeta) {
          for (const obs of linkMeta.observations) observations.add(obs)
          for (const src of linkMeta.sourceRunIds) sourceRunIds.add(src)
          for (const cv of linkMeta.criteriaVersions) criteriaVersions.add(cv)
          for (const ev of linkMeta.evaluationVersions) evaluationVersions.add(ev)
        }

        slots.push({
          comparison,
          caseId: slotCaseId,
          repeat: repeatNo,
          side,
          executionIds,
          sourceRunIds,
          criteriaVersions,
          evaluationVersions,
          observations,
        })
      }
    }
  }

  for (const exec of run.executionHistory ?? []) {
    if (comparisonExecIds.has(exec.id)) continue
    const sourceRunIds = new Set<string>()
    addIfNonEmpty(sourceRunIds, run.id)
    addIfNonEmpty(sourceRunIds, exec.reusedFrom?.runId)
    const criteriaVersions = new Set<string>()
    addIfNonEmpty(criteriaVersions, exec.grading)
    slots.push({
      side: exec.side,
      executionIds: new Set([exec.id]),
      sourceRunIds,
      criteriaVersions,
      evaluationVersions: new Set(),
      observations: new Set(),
    })
  }

  return slots
}

function validateEvidenceRefs(
  run: Run,
  refs: OpinionEvidenceRef[],
): { ok: true } | { ok: false; error: string } {
  const sourceRuns = validSourceRunIds(run)
  const slots = collectEvidenceSlots(run)

  for (const ref of refs) {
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
      ['caseId', ref.caseId],
      ['executionId', ref.executionId],
      ['observation', ref.observation],
      ['sourceRunId', ref.sourceRunId],
      ['criteriaVersion', ref.criteriaVersion],
      ['evaluationVersion', ref.evaluationVersion],
    ] as const) {
      if (value !== undefined && !value.trim()) {
        return { ok: false, error: `evidenceRefs 中的 ${label} 不能为空。` }
      }
    }

    const hasSlotField =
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
      continue
    }

    const caseId = ref.caseId?.trim()
    const executionId = ref.executionId?.trim()
    const observation = ref.observation?.trim()
    const sourceRunId = ref.sourceRunId?.trim()
    const criteriaVersion = ref.criteriaVersion?.trim()
    const evaluationVersion = ref.evaluationVersion?.trim()

    const matched = slots.some((slot) => {
      if (ref.comparison !== undefined && slot.comparison !== ref.comparison) return false
      if (caseId !== undefined && slot.caseId !== caseId) return false
      if (ref.repeat !== undefined) {
        if (slot.repeat !== ref.repeat) return false
      } else if (ref.comparison !== undefined || caseId !== undefined) {
        if (slot.repeat !== undefined) return false
      }
      if (ref.side !== undefined && slot.side !== ref.side) return false
      if (executionId !== undefined && !slot.executionIds.has(executionId)) return false
      if (observation !== undefined && !slot.observations.has(observation)) return false
      if (sourceRunId !== undefined && !slot.sourceRunIds.has(sourceRunId)) return false
      if (criteriaVersion !== undefined && !slot.criteriaVersions.has(criteriaVersion)) return false
      if (evaluationVersion !== undefined && !slot.evaluationVersions.has(evaluationVersion)) return false
      return true
    })

    if (!matched) {
      return {
        ok: false,
        error: 'evidenceRefs 中的引用字段未匹配到当前运行的同一实测槽位（请核对案例、侧别、复答次序、执行编号、判据/评判版本、来源运行或 observation 是否属于同一条记录）。',
      }
    }
  }
  return { ok: true }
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
  for (const item of run.rounds ?? []) add(item.candidate)
  if (run.skills?.length || run.versionKind === 'bare') add(1)
  return candidates
}

export function validateOpinionRevisionInput(
  run: Run,
  input: {
    // Note: `author` is the caller-declared role label for opinion attribution,
    // not a cryptographically authenticated identity.
    author: OpinionAuthor
    supersedes?: string
    rebuts?: string
    area?: OpinionPurpose
    target?: OpinionTarget
    action?: FieldAction
    condition?: string
    decision?: OpinionRevision['decision']
    evidenceRefs?: OpinionEvidenceRef[]
    originalRefs?: OriginalRef[]
    limitations?: string[]
    basis: string
  },
  records?: AuthorityRecords,
): { ok: true } | { ok: false; error: string } {
  if (!input.basis.trim()) {
    return { ok: false, error: '需要提供非空的意见依据（basis）。' }
  }
  const projected = projectRunOpinions(run, records, undefined, { reader: 'development' })
  const byId = new Map(projected.opinions.map((op) => [op.id, op]))

  let supersededOp: ProjectedOpinion | undefined
  if (input.supersedes) {
    const target = byId.get(input.supersedes)
    if (!target) {
      return { ok: false, error: `要更正的原意见 ${input.supersedes} 不存在。` }
    }
    if (target.author !== input.author) {
      return {
        ok: false,
        error: `不能替原作者（${target.author}）修改意见 ${input.supersedes}；其他角色请使用 rebuts 署名提出反驳。`,
      }
    }
    if (target.validity === 'superseded') {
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

  // Validate target internal consistency and candidate number existence when supplied.
  if (input.target) {
    if (input.target.kind === 'candidate' && input.target.side && input.target.side !== 'candidate') {
      return { ok: false, error: 'target.kind 为 candidate 时，side 必须为 candidate。' }
    }
    if (input.target.kind === 'baseline' && input.target.side && input.target.side !== 'original') {
      return { ok: false, error: 'target.kind 为 baseline 时，side 必须为 original。' }
    }
    if (
      (input.target.kind === 'candidate' || input.target.kind === 'comparison') &&
      input.target.candidate !== undefined
    ) {
      const validCandidates = validCandidateNumbers(run)
      if (!Number.isSafeInteger(input.target.candidate) || !validCandidates.has(input.target.candidate)) {
        return {
          ok: false,
          error: `target.candidate（${input.target.candidate}）不是当前运行中存在的候选版本编号。`,
        }
      }
    }
  }

  // Plain notes and rebuttals cannot override global decisions or carry directional actions.
  if (input.area === 'note') {
    if (input.decision !== undefined) {
      return { ok: false, error: '普通补充或反驳（area=note）不能附带顶层选版决定（decision）。' }
    }
    if (input.action !== undefined) {
      return { ok: false, error: '普通补充或反驳（area=note）不能附带方向性动作（action）。' }
    }
  }
  if (input.rebuts && input.decision !== undefined) {
    return { ok: false, error: '跨角色反驳（rebuts）不能直接覆盖顶层选版决定（decision）。' }
  }
  if ((input.area === 'batch' || input.area === 'permission') && (input.decision !== undefined || input.action !== undefined)) {
    return { ok: false, error: `area=${input.area} 不能附带 action 或顶层 decision。` }
  }

  // `area === 'reuse'` requires an explicit target (`candidate` or `baseline`),
  // inheriting only from a same-author superseded opinion that already has one.
  let effectiveReuseTarget: OpinionTarget | undefined = input.target
  if (input.area === 'reuse') {
    if (input.decision !== undefined) {
      return { ok: false, error: '复用意见（area=reuse）请使用 action 而非顶层 decision。' }
    }
    if (input.action !== undefined && !['trial', 'use', 'avoid', 'defer'].includes(input.action)) {
      return { ok: false, error: '复用意见（area=reuse）的 action 仅支持 trial、use、avoid 或 defer。' }
    }
    if (!effectiveReuseTarget && supersededOp?.target && (supersededOp.target.kind === 'candidate' || supersededOp.target.kind === 'baseline')) {
      effectiveReuseTarget = supersededOp.target
    }
    if (!effectiveReuseTarget || (effectiveReuseTarget.kind !== 'candidate' && effectiveReuseTarget.kind !== 'baseline')) {
      return { ok: false, error: '复用意见（area=reuse）必须明确指定 target（candidate 或 baseline）。' }
    }
  }

  if (input.area === 'replacement') {
    if (input.decision !== undefined) {
      return { ok: false, error: '换版意见（area=replacement）请使用 action 而非顶层 decision。' }
    }
    if (input.action !== undefined && !['replace', 'retain', 'split', 'defer'].includes(input.action)) {
      return { ok: false, error: '换版意见（area=replacement）的 action 仅支持 replace、retain、split 或 defer。' }
    }
  }

  if (input.decision !== undefined && run.acceptance?.field?.report?.choices) {
    return {
      ok: false,
      error: '当前运行已有分用途验收意见，请使用 area=replacement 与 action（或 supersedes）更正建议，不要直接传全局 decision。',
    }
  }

  // Runs without a candidate cannot accept candidate-directed actions, decisions, or targets.
  const hasCandidate = hasRunCandidate(run)
  if (!hasCandidate) {
    const rawTarget = input.target as { kind?: string; side?: string; sides?: string[] } | undefined
    const candidateTarget =
      rawTarget?.kind === 'candidate' ||
      rawTarget?.kind === 'comparison' ||
      rawTarget?.side === 'candidate' ||
      Boolean(rawTarget?.sides?.includes('candidate'))
    const candidateDecision = input.decision === 'adopt' || input.decision === 'alternatives'
    const candidateAction =
      input.action === 'replace' ||
      input.action === 'split' ||
      ((input.action === 'use' || input.action === 'trial') && effectiveReuseTarget?.kind !== 'baseline')
    if (candidateTarget || candidateDecision || candidateAction) {
      return { ok: false, error: '当前运行没有候选版本，不能提交指向候选版或换版对照的意见与决定。' }
    }
  }

  if (isSameDeploymentRun(run, records)) {
    const claimsSwitch =
      (input.area === 'replacement' &&
        (input.action === 'replace' || input.action === 'retain' || input.action === 'split')) ||
      input.decision === 'adopt' ||
      input.decision === 'alternatives'
    if (claimsSwitch) {
      return { ok: false, error: '两侧实际部署相同，不能提交声称测出换版收益的意见。' }
    }
  }

  if (input.evidenceRefs?.length) {
    const refCheck = validateEvidenceRefs(run, input.evidenceRefs)
    if (!refCheck.ok) return refCheck
  }

  if (input.originalRefs?.length) {
    const origCheck = validateOriginalRefs(run, input.originalRefs)
    if (!origCheck.ok) return origCheck
  }

  return { ok: true }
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
  const hasArchive = hasBundle && (!records?.archive || Boolean(records.archive(run.id)))

  // 1. Isolated local tryout / workbench: NOT blocked by block_publication or trialOnly!
  let isolatedUse: OperationCheck
  if (!hasBundle) {
    isolatedUse = { allowed: false, reason: '当前运行没有已打包的交付组件，无法启动隔离试用或工作台。', code: 'no_bundle' }
  } else if (!hasArchive) {
    isolatedUse = { allowed: false, reason: '交付归档文件缺失或无法核实，已暂停隔离试用与工作台。', code: 'missing_archive' }
  } else {
    isolatedUse = toCheck(canRunIsolatedUse(run, records), 'blocked')
  }

  // 2. Personal self-download (ZIP): blocked by block_publication, trialOnly, allowDistribution:false, revoked, broken supplement.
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

  // 4. Local project selection: checks BOTH run and target (for unchanged+baselineId) AND archive; NOT blocked by block_publication!
  let selectForProject: OperationCheck
  if (!isFinished) {
    selectForProject = { allowed: false, reason: '运行尚未完成，暂不可在项目中选用。', code: 'not_finished' }
  } else if (run.stage === 'unchanged' && run.versionKind !== 'bare' && !run.baselineId) {
    selectForProject = { allowed: false, reason: '本轮未生成候选包，且无指定起始基线可供选用。', code: 'no_target' }
  } else {
    const runCheck = canSelectForProject(run, records)
    if (!runCheck.allowed) {
      selectForProject = { allowed: false, reason: runCheck.reason, code: 'blocked' }
    } else if (run.stage === 'unchanged' && run.versionKind !== 'bare' && run.baselineId) {
      const target = records?.get?.(run.baselineId)
      if (!target) {
        selectForProject = { allowed: false, reason: `无法核实目标基线版本 ${run.baselineId}，已暂停选用。`, code: 'missing_target' }
      } else {
        const targetCheck = canSelectForProject(target, records)
        if (!targetCheck.allowed) {
          selectForProject = { allowed: false, reason: targetCheck.reason, code: 'blocked' }
        } else if (target.stage === 'ready' && records?.archive && !records.archive(target.id)) {
          selectForProject = { allowed: false, reason: '目标基线版本的交付归档缺失，已暂停选用。', code: 'missing_archive' }
        } else {
          selectForProject = { allowed: true }
        }
      }
    } else if (isReady && !hasArchive) {
      selectForProject = { allowed: false, reason: '交付归档文件缺失或无法核实，已暂停选用。', code: 'missing_archive' }
    } else {
      selectForProject = { allowed: true }
    }
  }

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

  // 6. Internal regrade: NOT blocked by block_publication! Matches regradeScoped (development OR validation).
  let regrade: OperationCheck
  if (!isFinished) {
    regrade = { allowed: false, reason: '运行尚未完成，暂不可发起重判。', code: 'not_finished' }
  } else if (isSnapshotArchived(run)) {
    regrade = { allowed: false, reason: '该记录来自历史快照归档（只读），不可原地修改或重判。', code: 'archived' }
  } else {
    const regradableRows = (run.comparisons ?? []).filter(
      (r) => (r.kind === 'development' || r.kind === 'validation') && !r.observeOnly,
    )
    if (!regradableRows.length) {
      regrade = { allowed: false, reason: '当前运行没有可重判的案例。', code: 'no_cases' }
    } else {
      const anyAllowed = regradableRows.some((row) => canRegradeComparison(run, [row], records).allowed)
      if (anyAllowed) {
        regrade = { allowed: true }
      } else {
        const first = canRegradeComparison(run, [regradableRows[0]!], records)
        regrade = toCheck(first, 'revoked')
      }
    }
  }

  // 7. Baseline reuse (auto vs explicit).
  const useAsBaselineAuto = toCheck(canUseAsBaseline(run, records, { explicit: false }), 'blocked')
  const useAsBaselineExplicit = toCheck(canUseAsBaseline(run, records, { explicit: true }), 'blocked')

  return {
    isolatedUse,
    selfDownload,
    reportDownload,
    selectForProject,
    shareProject,
    releasePublic,
    regrade,
    useAsBaselineAuto,
    useAsBaselineExplicit,
  }
}
