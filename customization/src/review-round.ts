import type { Run } from '../contract.ts'

// Give the writer a direction, never private tasks or free-form reviewer text.
const areas = {
  behavior: '答题表现',
  artifact: '组件内容或脚本',
  source: '来源与引用',
  execution: '答题时的实际执行',
  research: '定制时的资料查阅记录',
} as const
export function canRevise(run: Run): boolean {
  return (
    !run.reuseSkill &&
    run.policy !== 'trial' &&
    run.phase !== 'packaging' &&
    !run.rounds?.some((r) => r.candidate === (run.selectedAttempt ?? 0))
  )
}

export function requestRevision(run: Run): boolean {
  if (!canRevise(run)) return false
  const candidate = run.selectedAttempt ?? 0
  const comparisons = run.comparisons ?? []
  const failed = comparisons.filter(
    (c) =>
      (c.kind === 'validation' || (c.kind === 'regression' && run.policy !== 'specified')) &&
      !c.error &&
      (!c.review || ['accept', 'overlap'].includes(c.review.status)) &&
      (candidate ? c.candidateVerdict : c.originalVerdict)?.status === 'fail',
  )
  const affected = run.acceptance?.conditions.filter((c) => c.status === 'failed') ?? []
  if (!failed.length && !affected.length) return false
  let feedback = failed.some((c) => candidate && c.originalVerdict?.status === 'pass')
    ? '核对发现起始版本能完成的任务出现退步。'
    : failed.some((c) => c.kind === 'regression')
      ? '之前通过审核的公开案例仍有未满足项。'
      : '保留的验收要求未全部通过。'
  for (const condition of affected) {
    const requirement = condition.requirement
    if (requirement && run.goal.includes(requirement)) {
      const line =
        '请核对' + areas[condition.kind ?? 'behavior'] + '与原始要求「' + requirement + '」是否一致。'
      if (!feedback.includes(line)) feedback += line
    }
  }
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
