import type { Comparison, Verdict } from '../../contract.ts'
import { grade, summarizeFindings } from '../checks.ts'
import { digest } from '../execution.ts'
import { comparisonCaseId } from '../opinions.ts'
import { SubmissionIssue } from '../planner.ts'
import { binding, verifyBindings } from './bindings.ts'
import { currentGrading, evaluateAnswers, prepareGrading, type GradingContext } from './engine.ts'
import type { GradeRevision, GradingRecord, ScoringPlan } from './types.ts'

export function priorGrade(row: Comparison, reason: string): GradeRevision {
  return structuredClone({
    at: Date.now(),
    reason,
    scoring: row.check.scoring,
    grading: row.grading,
    original: row.originalVerdict,
    candidate: row.candidateVerdict,
  })
}

type Revision = { reason: string; scoring?: ScoringPlan }
type Scope = {
  affected?: string[]
  missingOnly?: boolean
  named?: boolean
  // Repeats of this exact input share the parent's freshly validated controls.
  validated?: GradingRecord
  // Strip stale review.controls on cloned drafts when criteria IDs are replaced.
  stripReviewControls?: boolean
}

// A human-authorized replacement can cover all criteria. A narrowly approved
// appeal cannot give any unrelated model finding another chance to change.
function merge(previous: Verdict | undefined, next: Verdict, scope: Scope): Verdict {
  if (!previous || (!scope.missingOnly && !scope.affected?.length)) return next
  if (!previous.findings?.length)
    return !scope.missingOnly || (previous.status === 'uncertain' && previous.invalidCriterion)
      ? next
      : previous
  const findings = previous.findings
    .map((prior) => {
      const key = scope.named && prior.id ? prior.id : prior.requirement
      if (scope.affected && !scope.affected.includes(key)) return prior
      if (scope.missingOnly && !(prior.status === 'uncertain' && prior.invalidCriterion)) return prior
      const replacement = next.findings?.filter(
        (item) => (scope.named && item.id ? item.id : item.requirement) === key,
      )
      if (replacement?.length !== 1) throw new SubmissionIssue('重评缺少对应的分项结果，已保留原判。')
      return replacement[0]
    })
    .map((item, i) => (scope.named ? item : { ...item, id: 'Q' + (i + 1) }))
  return {
    ...summarizeFindings(findings),
    findings,
    version: next.version,
    binding: next.binding,
    initialFindings: previous.initialFindings ?? previous.findings,
  }
}

// Explicit plans have stable IDs. Build the new order from the proposed plan
// so removed items disappear and new ones cannot accidentally inherit a score.
function compose(previous: Verdict, next: Verdict, record: GradingRecord, changed: string[]): Verdict {
  const findings = record.methods.map(({ id }) => {
    const source = changed.includes(id) ? next : previous
    const found = source.findings?.filter((item) => item.id === id)
    if (found?.length !== 1) throw new SubmissionIssue('重评缺少对应的分项结果，已保留原判。')
    return found[0]
  })
  return {
    ...summarizeFindings(findings),
    findings,
    version: record.version,
    binding: next.binding,
    initialFindings: previous.initialFindings ?? previous.findings,
  }
}

// Only a reviewed program correction changes the method for every sealed
// attempt (including paired two-sided repeats). Validate every executed side.
function repeatDrafts(row: Comparison, ctx: GradingContext) {
  const seen = new Set(Object.values(row.executionIds ?? {}))
  if (!currentGrading(row, ctx)) throw new SubmissionIssue('复答与原评分版本不一致，已保留原判。')
  return row.repetitions!.map((repeat) => {
    const presentSides = (['original', 'candidate'] as const).filter((side) => !!repeat[side])
    if (
      !presentSides.length ||
      repeat.error ||
      repeat.reassessment ||
      repeat.kind !== row.kind ||
      repeat.source !== row.source ||
      repeat.grading?.version !== row.grading?.version ||
      !currentGrading(repeat, ctx)
    )
      throw new SubmissionIssue('复答缺少独立回执或与原评分版本不一致，已保留原判。')
    for (const side of presentSides) {
      const id = repeat.executionIds?.[side]
      const verdict = side === 'candidate' ? repeat.candidateVerdict : repeat.originalVerdict
      if (!id || seen.has(id) || verdict?.binding?.integrity !== 'verified') {
        throw new SubmissionIssue('复答缺少独立回执或与原评分版本不一致，已保留原判。')
      }
      seen.add(id)
    }
    return structuredClone(repeat)
  })
}

// The replacement and the control can each be wrong. Persist only IDs for
// measured disagreements, without disclosing samples or their results.
export class AuthorControlConflict extends SubmissionIssue {
  readonly criteria: string[]
  constructor(criteria: string[]) {
    super('修订脚本与出题方的评分检查用例结论相反，尚未确定哪一方有误。已保留原判。')
    this.criteria = criteria
  }
}

function authorConflicts(row: Comparison, revision: GradeRevision, record: GradingRecord) {
  if (record.status !== 'invalid' || revision.dispute?.kind !== 'program' ||
      !revision.pendingScript || row.source !== 'agent' || row.reservedIndex !== undefined ||
      row.check.inputSource === 'user' || row.revisions?.some(r => r.authority === 'user')) return []
  const ids = new Set<string>()
  for (const check of record.checks) {
    if (check.source !== 'author' || check.exploratory || check.passed) continue
    for (const [id, expected] of Object.entries(check.expected)) {
      if (!revision.affected?.includes(id)) continue
      const measured = check.actual[id]
      if ((expected === 'pass' && measured === 'fail') || (expected === 'fail' && measured === 'pass')) ids.add(id)
    }
  }
  return [...ids]
}

const active = new WeakSet<Comparison>()

// Only stored answers are eligible. The caller supplies authority for a new
// plan, never the resulting grades. Publish both sides and the archive in one
// synchronous step after the controls and all grading have succeeded.
async function apply(
  row: Comparison,
  revision: GradeRevision,
  scoring: ScoringPlan | undefined,
  ctx: GradingContext,
  scope: Scope = {},
) {
  ctx.signal.throwIfAborted()
  if (active.has(row)) throw new SubmissionIssue('该项正在重评。')
  if (typeof revision.reason !== 'string' || !revision.reason.trim())
    throw new SubmissionIssue('重评须说明具体依据。')
  const sides = (['original', 'candidate'] as const).filter((side) => row[side])
  if (
    !sides.length ||
    row.error ||
    (row.originalVerdict && !row.original) ||
    (row.candidateVerdict && !row.candidate)
  )
    throw new SubmissionIssue('缺少已封存的答卷，无法按同一方案重评。')

  active.add(row)
  try {
    ctx.verifySaved?.()
    verifyBindings(row, ctx)
    const snapshot = digest(row)
    const repeats =
      (revision.pendingScript || !scope.affected) && row.repetitions?.length
        ? repeatDrafts(row, ctx)
        : undefined
    const draft: Comparison = structuredClone({
      kind: row.kind,
      source: row.source,
      review: row.review,
      grading: scope.validated,
      executionIds: row.executionIds,
      check: { ...row.check, scoring },
      original: row.original,
      candidate: row.candidate,
    })
    if (scope.stripReviewControls && draft.review?.controls) {
      delete draft.review.controls
    }
    if (!scope.affected && scoring !== row.check.scoring && draft.check.originalRequirements) {
      // A reused ID cannot inherit a different criterion's original wording.
      // Preserve the user's wording for untouched criteria in the same plan.
      for (const id of Object.keys(draft.check.originalRequirements)) {
        const before = row.check.scoring?.criteria.find((c) => c.id === id)
        const after = scoring?.criteria.find((c) => c.id === id)
        if (!before || !after || digest(before) !== digest(after)) delete draft.check.originalRequirements[id]
      }
      if (!Object.keys(draft.check.originalRequirements).length) delete draft.check.originalRequirements
    }
    for (const side of sides) binding(draft, side, ctx)
    const record = await prepareGrading(draft, ctx, row.grading)
    ctx.signal.throwIfAborted()
    if (record.status !== 'validated') {
      const conflicts = authorConflicts(row, revision, record)
      if (conflicts.length && snapshot === digest(row)) throw new AuthorControlConflict(conflicts)
      throw new SubmissionIssue('重评方案未通过验证，已保留原判。')
    }
    // A reviewer can authorize another correction on new evidence, even
    // under the same rubric. Manual regrades keep their version guard.
    if (
      !scope.affected && row.revisions?.some(
        (r) =>
          r.status === 'applied' && (r.version === record.version || r.grading?.version === record.version),
      )
    )
      throw new SubmissionIssue('该版本已有重评记录，不能重复评分。')

    // Keep the full validated version on the draft. For a legacy rubric the
    // model can be asked only about the missing, disputed requirements.
    const subset =
      !scoring && row.check.requirements?.length && scope.affected?.length ? scope.affected : undefined
    const grading = subset
      ? {
          ...ctx,
          grade: (input: Parameters<typeof grade>[0]) =>
            (ctx.grade ?? grade)({ ...input, check: { ...input.check, requirements: subset } }),
        }
      : ctx
    let ids = scoring && scope.affected?.length ? scope.affected : undefined
    if (ids?.some((id) => !record.methods.some((method) => method.id === id)))
      throw new SubmissionIssue('原先复核的判项与本次方案不一致，已保留原判。')
    const prior = row.grading
    const replacement = scoring && scoring !== row.check.scoring
    const partial =
      replacement &&
      prior?.status === 'validated' &&
      prior.explicit &&
      sides.every((side) => {
        const old = side === 'original' ? row.originalVerdict : row.candidateVerdict
        return old?.version === prior.version && old.binding && old.findings?.length
      })
    if (partial) {
      const before = new Map(prior.methods.map((m) => [m.id, m.dependency]))
      ids = record.methods.filter((m) => !m.dependency || m.dependency !== before.get(m.id)).map((m) => m.id)
      if (
        scope.affected &&
        ids.some(
          (id) =>
            !scope.affected!.includes(id) &&
            !scoring.criteria.some((c) => c.id === id && c.script && c.script === revision.pendingScript?.id),
        )
      )
        throw new SubmissionIssue('复核范围外的评分方法已变化，已保留原判。')
    } else if (ids && revision.pendingScript) {
      const script = revision.pendingScript.id
      ids = scoring!.criteria.filter((c) => c.script === script).map((c) => c.id)
    }
    const verdicts =
      ids?.length === 0
        ? sides.map((side) => ({
            ...(side === 'original' ? row.originalVerdict! : row.candidateVerdict!),
            binding: binding(draft, side, ctx),
            version: record.version,
          }))
        : await evaluateAnswers(draft, sides, grading, ids)
    ctx.signal.throwIfAborted()
    const updated: Partial<Comparison> = {}
    for (const [index, side] of sides.entries()) {
      const key = side === 'original' ? 'originalVerdict' : 'candidateVerdict'
      const verdict = verdicts[index]
      if (
        !verdict ||
        verdict.version !== record.version ||
        verdict.findings?.some((f) => f.outcome === 'error')
      )
        throw new SubmissionIssue('重评未返回同一版本的完整结果，已保留原判。')
      if (ids && ids.length < record.methods.length && !row[key]?.findings?.length)
        throw new SubmissionIssue('原判没有分项结果，不能仅以争议项替换整题成绩。')
      updated[key] =
        partial && ids
          ? compose(row[key]!, verdict, record, ids)
          : merge(row[key], verdict, { ...scope, ...(ids && { affected: ids }), named: !!scoring })
    }
    if (repeats) {
      for (const repeat of repeats) {
        const previous = priorGrade(repeat, revision.reason)
        previous.dispute = revision.dispute
        previous.basis = revision.basis
        previous.pendingScript = revision.pendingScript
        // Work on detached copies. The outer transaction rechecks every
        // original receipt and commits the whole group in one synchronous step.
        await apply(
          repeat,
          previous,
          scoring,
          { ...ctx, verifySaved: undefined },
          {
            affected: scope.affected,
            validated: record,
            stripReviewControls: scope.stripReviewControls,
          },
        )
      }
      updated.repetitions = repeats
    }
    ctx.signal.throwIfAborted()
    ctx.verifySaved?.()
    if (snapshot !== digest(row)) throw new SubmissionIssue('重评期间原始记录发生变化，已保留原判。')
    revision.affected = ids ?? subset ?? record.methods.map((m) => m.id)
    revision.retained = record.methods
      .filter((m) => !revision.affected!.includes(subset ? m.requirement : m.id))
      .map((m) => m.id)
    revision.authority = scope.affected ? 'reviewer' : 'user'
    revision.status = 'applied'
    revision.version = record.version
    delete revision.pendingScript
    if (row.revisions?.at(-1) !== revision) (row.revisions ??= []).push(revision)
    Object.assign(row, updated, {
      check: draft.check,
      ...(scope.stripReviewControls && draft.review !== undefined && { review: draft.review }),
      grading: record,
    })
    return row
  } finally {
    active.delete(row)
  }
}

// Service entry point for a user-authorized scoring change. Delivery records
// may contain only the installed answer. A retired reference remains retired.
export async function regradeSavedComparison(
  row: Comparison,
  revision: Revision,
  ctx: GradingContext,
  options?: { stripReviewControls?: boolean },
) {
  const ruling = row.reassessment
  if (ruling && (ruling.outcome !== 'confirmed' || ruling.pendingRuling || ruling.pendingGrade))
    throw new SubmissionIssue('该题的判据尚未确认，不能据此重新评分。')
  return apply(
    row,
    priorGrade(row, revision.reason),
    revision.scoring ?? row.check.scoring,
    ctx,
    options?.stripReviewControls ? { stripReviewControls: true } : {},
  )
}

// Scoped shared-criterion correction across affected rows of the current conclusion
// (Plan Section 5.1): regrade ONLY affected rows (both paired sides and repeats),
// strip stale review.controls on cloned validation rows & their repetitions when
// replacing criteria, record individual valid results, and suspend affected
// comparisons/recommendations on partial failure without mixing old and new scores.
export async function regradeScopedCriterion(
  comparisons: Comparison[],
  affectedIndices: number[],
  revision: Revision,
  ctx: GradingContext,
): Promise<{
  complete: boolean
  suspended: boolean
  updatedIndices: number[]
  updated: { index: number; caseId?: string }[]
  failedIndices: { index: number; caseId?: string; reason: string }[]
  gaps: string[]
}> {
  const updatedIndices: number[] = []
  const updated: { index: number; caseId?: string }[] = []
  const failedIndices: { index: number; caseId?: string; reason: string }[] = []
  const gaps: string[] = []
  const stripReviewControls = Boolean(revision.scoring)
  for (const idx of affectedIndices) {
    const row = comparisons[idx]
    if (!row) {
      const reason = `受影响案例 #${idx + 1} 缺失，无法重判。`
      failedIndices.push({ index: idx, reason })
      gaps.push(reason)
      continue
    }
    const caseId = comparisonCaseId(row)
    try {
      await regradeSavedComparison(row, revision, ctx, { stripReviewControls })
      updatedIndices.push(idx)
      updated.push({ index: idx, ...(caseId && { caseId }) })
    } catch (error) {
      const reason = error instanceof Error ? error.message : '重判未完成。'
      failedIndices.push({ index: idx, ...(caseId && { caseId }), reason })
      gaps.push(`案例 #${idx + 1}${caseId ? ` (${caseId})` : ''} 重判失败：${reason}`)
    }
  }
  const complete = failedIndices.length === 0 && updatedIndices.length === affectedIndices.length
  return {
    complete,
    suspended: !complete,
    updatedIndices,
    updated,
    failedIndices,
    gaps,
  }
}
