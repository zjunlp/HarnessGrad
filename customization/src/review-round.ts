import type { Run } from '../contract.ts'

// Only this small, fixed vocabulary may cross from the private evaluator to Pi.
// No raw reviews, labels, counts, quotes, examples or hashes go to the writer.
export function requestRevision(run: Run): boolean {
  const candidate = run.selectedAttempt ?? 0
  if (
    run.reuseSkill ||
    run.policy === 'trial' ||
    run.phase === 'packaging' ||
    run.rounds?.some((r) => r.candidate === candidate)
  )
    return false
  const comparisons = run.comparisons ?? []
  const failed = comparisons.filter(
    (c) =>
      (c.kind === 'validation' || (c.kind === 'regression' && run.policy !== 'specified')) &&
      (candidate ? c.candidateVerdict : c.originalVerdict)?.status === 'fail',
  )
  if (!failed.length) return false
  const feedback = failed.some((c) => candidate && c.originalVerdict?.status === 'pass')
    ? '核对发现起始版本能完成的任务出现退步。'
    : failed.some((c) => c.kind === 'regression')
      ? '之前通过审核的公开案例仍有未满足项。'
      : '保留的验收要求未全部通过。'
  const rounds = (run.rounds ??= [])
  rounds.push({
    at: Date.now(),
    candidate,
    feedback,
    comparisons,
    ...(run.evaluationPlan && { evaluationPlan: run.evaluationPlan }),
  })
  // A new candidate must not inherit the previous suite's completed
  // targets. The previous validation rows remain private regressions.
  delete run.evaluationPlan
  delete run.coverage
  run.comparisons = comparisons.filter((c) => c.kind === 'development')
  run.phase = 'agent'
  run.stage = 'improving'
  return true
}
