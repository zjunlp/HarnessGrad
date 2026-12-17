import type { Run } from '../contract.ts'
import type { RevisionItem } from './acceptance-contract.ts'
import { effectiveStatus } from './assessment-score.ts'
import { proofIndex } from './acceptance-evidence.ts'
import { caseKey } from './records.ts'
import { requirementLink, validQuote } from './protocol.ts'

// Give the writer a direction, never private tasks or free-form reviewer text.
const areas = {
  behavior: '答题表现',
  artifact: '组件内容或脚本',
  source: '来源与引用',
  execution: '答题时的实际执行',
  research: '定制时的资料查阅记录',
} as const
export const causes: Record<RevisionItem['cause'], string> = {
  incorrect: '结果与要求不符',
  missing: '缺少要求的内容',
  extra: '包含明确禁止的内容',
  order: '顺序不符',
  format: '输出格式不符',
  execution: '执行过程不符',
  evidence: '引用或查阅记录不符',
}

export function canRevise(run: Run): boolean {
  return (
    !run.reuseSkill &&
    run.acceptance?.basis?.purpose !== 'final' &&
    run.policy !== 'trial' &&
    run.phase !== 'packaging' &&
    (!!run.acceptance || !run.rounds?.some((r) => r.candidate === (run.selectedAttempt ?? 0)))
  )
}

// A replay still refutes a claim. Reporting changes on the same private
// input repeatedly, however, would give the writer a holdout oracle.
export function revisionOptions(run: Run): RevisionItem[] {
  const space = run.acceptance
  if (
    !space ||
    !canRevise(run) ||
    space.candidate !== (run.selectedAttempt ?? 0) ||
    !space.conditions.some((c) => c.status === 'failed') ||
    space.conditions.some((c) => c.status === 'clarify')
  )
    return []
  const index = proofIndex(run, space)
  const items: RevisionItem[] = []
  for (const c of space.conditions) {
    if (c.status !== 'failed' || !c.reason) continue
    if (c.source === 'reference') {
      if (!validQuote(run.reference, c.requirement) || !validQuote(run.goal, c.authorityQuote)) continue
      const link = requirementLink(run, 'reference', c.requirement, c.authorityQuote)
      if (link.requirementId !== c.requirementId || link.requirementVersion !== c.requirementVersion) continue
    } else if (!validQuote(run.goal, c.requirement)) continue
    const prior = (run.rounds ?? []).filter(({ acceptance: old }) =>
      old?.revision?.some(({ id }) =>
        old.conditions.some((p) => p.id === id && p.kind === c.kind &&
          (p.source ?? 'goal') === (c.source ?? 'goal') && p.requirement === c.requirement),
      ),
    )
    const fresh = space.proofs.some((proof, i) => {
      if (!c.proofIds?.includes(proof.id) || !index[i].usableFor.includes(c.id)) return false
      if (c.kind === 'behavior') {
        if (proof.kind !== 'comparison' || !index[i].failedFor?.includes(c.id)) return false
      } else if (proof.status !== 'fail' && proof.status !== 'uncertain') return false
      if (proof.comparison) {
        const row = run.comparisons?.[proof.comparison - 1]
        if (!row || row.error || row.usedInReview?.length) return false
        const key = caseKey(row.check.prompt, row.check.fileTask)
        return !prior.some((r) =>
          r.comparisons.some((p) => caseKey(p.check.prompt, p.check.fileTask) === key),
        )
      }
      return !prior.some(
        (r) =>
          r.candidate === space.candidate &&
          r.acceptance?.proofs.some((p) => p.kind === proof.kind && p.detail === proof.detail),
      )
    })
    if (!fresh) continue
    const cause =
      c.kind === 'execution'
        ? 'execution'
        : c.kind === 'source' || c.kind === 'research'
          ? 'evidence'
          : 'incorrect'
    items.push({ id: c.id, cause })
  }
  return items
}

// Validate both model arguments and persisted requests at the point of use.
export function checkedRevision(options: RevisionItem[], input: unknown): RevisionItem[] | undefined {
  if (!Array.isArray(input) || !input.length) return
  const selected: RevisionItem[] = []
  for (const item of input) {
    if (
      !options.some((o) => o.id === item?.id) ||
      selected.some((o) => o.id === item.id) ||
      typeof item.cause !== 'string' ||
      !Object.hasOwn(causes, item.cause)
    )
      return
    selected.push({ id: item.id, cause: item.cause })
  }
  return selected
}

function feedbackFor(run: Run, candidate: number) {
  const space = run.acceptance
  if (space) {
    if (space.status !== 'completed' || !space.revision) return
    const items = checkedRevision(revisionOptions(run), space.revision)
    if (!items) return
    const lines = new Set<string>()
    for (const { id, cause } of items) {
      const c = space.conditions.find((c) => c.id === id)!
      lines.add(
        '请核对' + areas[c.kind ?? 'behavior'] + '。' + causes[cause] + '，涉及原始要求「' + c.requirement + '」。',
      )
    }
    return [...lines].sort().join('')
  }
  // Policies without a reviewer only have the locked comparison verdict.
  const failed = (run.comparisons ?? []).filter(
    (c) =>
      (c.kind === 'validation' || (c.kind === 'regression' && run.policy !== 'specified')) &&
      !c.error &&
      (!c.review || ['accept', 'overlap'].includes(c.review.status)) &&
      effectiveStatus(c, candidate ? 'candidate' : 'original') === 'fail',
  )
  if (!failed.length) return
  return failed.some((c) => candidate && effectiveStatus(c, 'original') === 'pass')
    ? '核对发现起始版本能完成的任务出现退步。'
    : failed.some((c) => c.kind === 'regression')
      ? '之前通过审核的公开案例仍有未满足项。'
      : '保留的验收要求未全部通过。'
}

export function requestRevision(run: Run): boolean {
  if (!canRevise(run)) return false
  const candidate = run.selectedAttempt ?? 0
  const comparisons = run.comparisons ?? []
  const feedback = feedbackFor(run, candidate)
  if (!feedback) return false
  const rounds = (run.rounds ??= [])
  rounds.push({
    at: Date.now(),
    candidate,
    feedback,
    comparisons,
    ...(run.coverage && { coverage: run.coverage }),
    ...(run.acceptance && { acceptance: run.acceptance }),
    ...(run.evaluationPlan && { evaluationPlan: run.evaluationPlan }),
  })
  // A new candidate must not inherit the previous suite's completed
  // targets. The previous validation rows remain private regressions.
  delete run.acceptance
  delete run.evaluationPlan
  delete run.coverage
  run.comparisons = comparisons.filter((c) => c.kind === 'development')
  run.phase = 'agent'
  run.stage = 'improving'
  return true
}
