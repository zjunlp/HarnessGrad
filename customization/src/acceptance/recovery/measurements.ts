import type { Run } from '../../../contract.ts'
import type { AcceptanceSpace } from '../../acceptance-contract.ts'
import { plannedRepeats } from '../../case-plan.ts'
import { privateProgress } from '../../private-plan.ts'
import { riskState } from '../../acceptance-risks.ts'

// These are alternatives. Only an explicit evaluator request dispatches work.
export function step(tool: string, args: Record<string, unknown>, reason: string) {
  return { tool, args, reason }
}

export function measurements(run: Run, space: AcceptanceSpace) {
  const rows = run.comparisons ?? []
  const progress = privateProgress(run, space)
  const groups = new Map(space.casePlan?.items.map(g => [g.id, g]))
  const risks = riskState(rows, space.candidate ? 'candidate' : 'original', space)

  function measure(id: string) {
    const options: ReturnType<typeof step>[] = []
    const relevant = risks.filter(r => r.conditionId === id)
    for (const risk of relevant) {
      if (!risk.open) continue
      for (const { comparison, criterion, version, source, status } of risk.checks) {
        if (source !== 'review' || status !== 'joint' || !version ||
            risk.checks.some(d => d.source === 'diagnostic' && d.comparison === comparison &&
              d.criterion === criterion && d.status === 'verified')) continue
        options.push(step('check_evaluation_controls', { comparison, criterion, version, riskId: risk.id },
          '可在原评分器上补充推导和仅改变这一项的正反对照，区分共同失败的原因。'))
      }
    }
    for (const item of progress.progress?.items ?? []) {
      const detail = item.conditions?.find(c => c.id === id)
      if (!detail || detail.measuredRepeats >= detail.plannedRepeats) continue
      for (const comparison of detail.comparisons) {
        const row = rows[comparison - 1]
        const total = plannedRepeats(groups.get(item.id), row, space)
        const verdict = space.candidate ? 'candidateVerdict' : 'originalVerdict'
        if (!total || row.error || row.reassessment?.pendingGrade || row.reassessment?.pendingRuling ||
            (row.reassessment && row.reassessment.outcome !== 'confirmed')) continue
        const attempts = row.repetitions ?? []
        if (attempts.length < total || attempts.some(r => !r[verdict]))
          options.push(step('repeat_probe', { comparison, total: row.repeatRequests?.at(-1)?.total ?? total },
            '说明 reason，继续该输入尚缺的复答。total 为累计次数，沿用原评分。'))
      }
    }
    for (const item of progress.pendingSamples ?? []) {
      const { planId, sample, comparison, needsReplacement } = item
      const group = groups.get(planId)
      if (!group || !(item.missingConditionIds ?? group.conditionIds)?.includes(id)) continue
      const conditionIds = (!group.together && item.missingConditionIds) || group.conditionIds
      options.push(step('run_probe', { planId, sample, conditionIds }, needsReplacement
        ? '可另出新输入补测缺失的独立证据，保留原结果。'
        : '补充 purpose、prompt 和判据，在本组尚未测量的样本上核实这些条件。'))
    }
    if (options.length || relevant.some(r => r.open && r.planIds) ||
        progress.progress?.items?.some(i => i.missingConditionIds?.includes(id))) return options
    if (space.casePlan) return [step('plan_cases', { addition: { conditionIds: [id] } },
      '若新增场景能核实缺口，在 addition 说明依据，用 run_probe 核实新输入。')]
    return [step('run_probe', { conditionIds: [id] }, '补充 purpose、prompt 和判据，选取能独立核实这一项的新输入。')]
  }
  return { measure, progress }
}
