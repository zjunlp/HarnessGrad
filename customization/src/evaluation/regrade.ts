import type { Comparison, Verdict } from '../../contract.ts'
import { grade, summarizeFindings } from '../checks.ts'
import { digest } from '../execution.ts'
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
// attempt. An appeal about one pair of judgments cannot reroll a repeat.
function repeatDrafts(row: Comparison, ctx: GradingContext) {
  const seen = new Set(Object.values(row.executionIds ?? {}))
  if (!currentGrading(row, ctx)) throw new SubmissionIssue('复答与原评分版本不一致，已保留原判。')
  return row.repetitions!.map((repeat) => {
    const id = repeat.executionIds?.candidate
    if (
      !id ||
      seen.has(id) ||
      repeat.original ||
      repeat.error ||
      repeat.reassessment ||
      repeat.kind !== row.kind ||
      repeat.source !== row.source ||
      repeat.candidateVerdict?.binding?.integrity !== 'verified' ||
      repeat.grading?.version !== row.grading?.version ||
      !currentGrading(repeat, ctx)
    )
      throw new SubmissionIssue('复答缺少独立回执或与原评分版本不一致，已保留原判。')
    seen.add(id)
    return structuredClone(repeat)
  })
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
    const repeats = revision.pendingScript && row.repetitions?.length ? repeatDrafts(row, ctx) : undefined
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
    if (record.status !== 'validated') throw new SubmissionIssue('重评方案未通过验证，已保留原判。')
    if (
      row.revisions?.some(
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
    Object.assign(row, updated, { check: draft.check, grading: record })
    return row
  } finally {
    active.delete(row)
  }
}

// Service entry point for a user-authorized scoring change. Delivery records
// may contain only the installed answer. A retired reference remains retired.
export async function regradeSavedComparison(row: Comparison, revision: Revision, ctx: GradingContext) {
  const ruling = row.reassessment
  if (ruling && (ruling.outcome !== 'confirmed' || ruling.pendingRuling || ruling.pendingGrade))
    throw new SubmissionIssue('该题的判据尚未确认，不能据此重新评分。')
  return apply(row, priorGrade(row, revision.reason), revision.scoring ?? row.check.scoring, ctx)
}

// Resume an already authorized independent review, including an interrupted
// application. A program correction replaces only the reviewed script.
export function regradeReviewed(row: Comparison, ctx: GradingContext) {
  const ruling = row.reassessment
  if (!ruling?.pendingGrade) throw new SubmissionIssue('尚未获得独立复核授权。')
  const revision = row.revisions?.at(-1)
  if (revision?.status === 'approved') {
    const patch = revision.pendingScript
    if (patch && row.source !== 'agent') throw new SubmissionIssue('不能替换用户提供或已封存的评分脚本。')
    const plan = row.check.scoring
    if (
      !revision.affected?.length ||
      (revision.dispute?.kind === 'program' && (!patch || !plan?.scripts?.[patch.id]))
    )
      throw new SubmissionIssue('未找到已获准的修订内容，不能重新评分。')
    const scoring = patch && plan ? { ...plan, scripts: { ...plan.scripts, [patch.id]: patch.code } } : plan
    return apply(row, revision, scoring, ctx, { affected: revision.affected })
  }
  if (ruling.outcome !== 'confirmed') throw new SubmissionIssue('尚未确认原判据。')
  const missing = [row.originalVerdict, row.candidateVerdict].flatMap(
    (v) =>
      v?.findings
        ?.filter((f) => f.invalidCriterion)
        .map((f) => (row.check.scoring && f.id ? f.id : f.requirement)) ?? [],
  )
  const prior = priorGrade(row, ruling.reason)
  prior.affected = [...new Set(missing)]
  return apply(row, prior, row.check.scoring, ctx, { affected: prior.affected, missingOnly: true })
}
