import type { Run } from '../../../contract.ts'
import type { AcceptanceSpace } from '../../acceptance-contract.ts'
import { plannedRepeats } from '../../case-plan.ts'
import { privateProgress } from '../../private-plan.ts'
import { outstandingControls } from '../../acceptance-seal.ts'
import { riskState } from '../../acceptance-risks.ts'

// Arguments identify the existing work. The reviewer supplies purpose,
// derivation, edits and any new evidence. Suggestions never dispatch work.
export function step(tool: string, args: Record<string, unknown>, reason: string) {
  return { tool, args, reason }
}

export function measurements(run: Run, space: AcceptanceSpace) {
  const rows = run.comparisons ?? []
  const progress = privateProgress(run, space)
  const groups = space.casePlan?.items ?? []
  const risks = riskState(rows, space.candidate ? 'candidate' : 'original', space)
  const sealed = rows.flatMap((row, index) => row.seal
    ? [{ comparison: index + 1, pending: outstandingControls(row, space) }] : [])

  function pending(id: string) {
    const item = progress.pendingSamples?.find(p => {
      const group = groups.find(g => g.id === p.planId)
      return (p.missingConditionIds ?? group?.conditionIds)?.includes(id)
    })
    if (!item) return
    const { planId, sample, task, comparison, needsReplacement } = item
    const group = groups.find(g => g.id === planId)!
    const index = group.reservedInputs?.[sample - 1]
    if (index && run.pendingReviews?.includes(index)) {
      if (run.reservedDrafts?.[index - 1]?.reviewAttempt?.stopped) return
      return step('review_reserved', { index }, '继续原预留输入的验题，沿用已保存的题稿。')
    }
    if (task && !comparison)
      return step('inspect_case', { case: task }, '先查看原题稿、错误和版本，再用 update_case 仅修订未完成部分。')
    if (comparison && !needsReplacement) {
      if (task && !rows[comparison - 1].seal && !rows[comparison - 1].error)
        return step('inspect_case', { case: task }, '核对原任务版本，用 update_case 沿用原稿继续未完成的执行。')
      return
    }
    const conditionIds = (!group.together && item.missingConditionIds) || group.conditionIds
    return step('run_case', { planId, sample, conditionIds }, needsReplacement
      ? '说明 replacementReason，仅补缺失的独立证据。共同检验须保持同一输入，保留原结果。'
      : '补充 purpose，在本组尚未测量的样本上核实这些条件。')
  }

  function repeats(id: string) {
    for (const item of progress.progress?.items ?? []) {
      const group = groups.find(g => g.id === item.id)
      const detail = item.conditions?.find(c => c.id === id)
      if (!detail || detail.measuredRepeats >= detail.plannedRepeats) continue
      for (const comparison of item.comparisons) {
        if (!detail.comparisons.includes(comparison)) continue
        const row = rows[comparison - 1]
        const total = plannedRepeats(group, row, space)
        const verdict = space.candidate ? 'candidateVerdict' : 'originalVerdict'
        if (!total || row.error || row.reassessment?.pendingGrade || row.reassessment?.pendingRuling ||
            (row.reassessment && row.reassessment.outcome !== 'confirmed')) continue
        const attempts = row.repetitions ?? []
        if (attempts.length < total || attempts.some(r => !r[verdict]))
          return step('repeat_case', { comparison, total: row.repeatRequests?.at(-1)?.total ?? total },
            '说明 reason，继续该输入尚缺的复答。total 为累计次数，沿用原评分。')
      }
    }
  }

  function measure(id: string) {
    for (const risk of risks.filter(r => r.conditionId === id)) {
      const blind = sealed.find(s => s.pending.includes(risk.id))
      if (blind)
        return step('inspect_sealed', { comparison: blind.comparison },
          '按返回的 version 和风险 ' + risk.id + ' 用 complete_controls 补独立对照，沿用密封答卷。')
      if (!risk.open) continue
      const pair = risk.checks.find(c => c.source === 'review' && c.status === 'joint' && c.version &&
        !risk.checks.some(d => d.source === 'diagnostic' && d.comparison === c.comparison &&
          d.criterion === c.criterion && d.status === 'verified'))
      if (pair) {
        const { comparison, criterion, version } = pair
        return step('check_evaluation_controls', { comparison, criterion, version, riskId: risk.id },
          '在原评分器上补充推导和仅改变这一项的正反对照，区分共同失败的原因。')
      }
    }
    const existing = repeats(id) ?? pending(id)
    if (existing) return existing
    // A new group cannot satisfy a risk pinned to a different group. Nor
    // can an additional answer stand in for a missing planned repetition.
    const risk = risks.find(r => r.conditionId === id && r.open)
    if (risk?.planIds || progress.progress?.items?.some(i => i.missingConditionIds?.includes(id))) return
    if (space.casePlan)
      return step('plan_cases', { addition: { conditionIds: [id] } }, risk
        ? '说明新增依据，选取确实能区分风险 ' + risk.id + ' 的输入并设计独立正反对照，再用 run_case 核实。'
        : '在 addition 说明原材料不能核实这一项的原因，用 run_case 单独核实新输入。')
    return step('run_case', { conditionIds: [id] }, '补充 purpose，选取能独立核实这一项的新输入。')
  }
  return { measure, progress }
}
