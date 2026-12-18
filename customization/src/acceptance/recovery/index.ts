import type { Run } from '../../../contract.ts'
import { conditionTitle, type AcceptanceCondition, type AcceptanceSpace } from '../../acceptance-contract.ts'
import { evidenceScope, proofRef } from '../../acceptance-evidence.ts'
import { digest } from '../../execution.ts'
import { measurements, step } from './measurements.ts'

// Only this closed set of messages can be used outside the private session.
const nextSteps = {
  collect_evidence: { action: 'collect_evidence', owner: 'evaluator', reason: '验收方正在核对尚缺的证据。' },
  resolve_dispute: { action: 'resolve_dispute', owner: 'evaluator', reason: '验收方正在核对判据或评分争议。' },
  repair_execution: { action: 'repair_execution', owner: 'service', reason: '需要核对执行记录或恢复未完成的检查。' },
} as const

function inspect(run: Run, space: AcceptanceSpace, c: AcceptanceCondition) {
  const args = { conditionIds: [c.id] }
  if (c.kind === 'execution') {
    const rows = run.comparisons ?? []
    const side = space.candidate ? 'candidate' : 'original'
    const comparison = rows.findIndex(row => !row.error && !row.seal && !row.sealed && row[side]) + 1
    if (comparison)
      return step('inspect_execution', { ...args, comparison },
        rows[comparison - 1].kind === 'development' && rows[comparison - 1][side]?.environment
          ? '只查公开环境操作可加 view=operations。按 sequence 核对恢复操作和最终回执，无法确认生效时保留缺口。'
          : '核对选定版本已留存的执行记录和实际读取情况。')
  }
  if (c.kind === 'artifact') {
    if (c.artifactScope === 'internal') return
    const inventory = space.proofs.find(p => p.conditionIds.includes(c.id) && p.artifact?.subject === 'inventory')
    if (inventory && !inventory.artifact?.count) return
    return step('inspect_component', args, inventory
      ? '按清单补充 component 和 path，核对适用文件的内容。'
      : '核对选定版本的清单，再按适用范围检查交付内容。')
  }
  if (c.kind === 'source') {
    if (run.reference?.trim()) return step('inspect_citation', args, '对照用户参考原文，核对授权范围。')
    if (run.evidence?.length)
      return step('inspect_citation', args, '从引用清单选择本项来源的 evidenceId，核对留存原文。')
  }
  if (c.kind === 'research') {
    if (run.steps?.some(s => s.catalogRead && s.outcome === 'done'))
      return step('inspect_research', { ...args, catalog: true }, '查阅实际打开的目录原件和附件记录。')
    if (run.sources?.length || run.evidence?.some(p => p.receipt))
      return step('inspect_research', args, '从本次留存的查阅记录核实，不能用自行检索替代。')
  }
}

// Run after assessConditions has committed all valid opinions. The result
// supplies pointers for the private evaluator, never a score or an order to
// execute. Repeating this check cannot consume a sample or reopen a ruling.
export function recoveryAdvice(run: Run, space: AcceptanceSpace, stopReason?: string) {
  const scope = evidenceScope(run, space)
  const { measure, progress } = measurements(run, space)
  const rows = run.comparisons ?? []
  function uncited(c: AcceptanceCondition) {
    return scope.blockers.get(c.id)?.find(({ reason, proof }) =>
      (reason === 'fail' || reason === 'unassigned') && !c.proofIds?.includes(proof.id))
  }
  function suggest(c: AcceptanceCondition) {
    const issues = scope.blockers.get(c.id) ?? []
    const failure = uncited(c)
    if (failure)
      return step('acceptance_state', { proofId: proofRef(space, failure.proof.id) },
        '请核对并引用已有反例。仅报告能定位到本项的失败，无法定位时保留未核实。')
    if (stopReason?.trim() || c.stopReason?.trim()) return
    if (c.status === 'clarify' && !issues.length) return
    const gap = progress.remainingPlanConditions?.includes(c.id)
    if (!issues.length && !gap) {
      const usable = space.proofs.find(p => scope.supports(c, p) || scope.inapplicable(c, [p]))
      if (usable) {
        // Reading a delivery can leave implementation details genuinely
        // unknown. Don't require another identical inspection.
        if (c.reason && (c.proofIds?.includes(usable.id) || scope.outcome(c, usable) === 'observation')) return
        return step('acceptance_state', { proofId: proofRef(space, usable.id) },
          '先核对已有证据是否足以支持本项意见，保留与本项相关的依据。')
      }
    }
    if (c.kind !== 'behavior') return c.status === 'clarify' ? undefined : inspect(run, space, c)
    for (const { proof, reason } of issues) {
      const comparison = proof.comparison
      const row = comparison && rows[comparison - 1]
      if (!row || !comparison || row.error || !row.original || !row.originalVerdict ||
          (space.candidate && (!row.candidate || !row.candidateVerdict)) ||
          !space.proofs.some(p => p.kind === 'comparison' && p.comparison === comparison)) continue
      if (row.reassessment?.pendingGrade || row.reassessment?.pendingRuling)
        return step('challenge_criterion', { comparison }, '继续上次未完成的复核，保留原判和原答卷。')
      if (row.reassessment || row.revisions?.length || reason === 'fail') continue
      const title = conditionTitle(c)
      const invalid = [row.originalVerdict, row.candidateVerdict].some(v =>
        v?.invalidCriterion || v?.findings?.some(f => f.requirement === title && f.invalidCriterion))
      if (invalid && row.source === 'agent' && !row.check.fileTask && scope.independent.has(row) &&
          space.cases.some(t => t.comparison === comparison))
        return step('challenge_criterion', { comparison, kind: 'criterion' }, '依据原始规则核对判据，保留原答卷。')
      if (!invalid && row.candidate && row.candidateVerdict) {
        const methods = row.check.scoring?.criteria.filter(m => m.requirement === title)
        const method = methods?.length === 1 ? methods[0] : undefined
        const kind = method?.kind === 'python' && row.source === 'agent' && method.script &&
          row.check.scoring?.scripts?.[method.script] ? 'program' : 'grade'
        return step('challenge_criterion', { comparison, kind, ...(method && { criterion: method.id }) },
          '先核对已有判项和原答卷。有可复核的错误时补充 reason，申请双方同规则复核。')
      }
    }
    // A completed inconclusive ruling and an unassigned failure cannot be
    // erased by accumulating more passes. Keep the specific limitation.
    if (issues.length || space.casePlan?.stopReason || c.status === 'clarify') return
    // A legacy review without a frozen plan can have only the retained
    // answer. A later inspection cannot retroactively enlarge its coverage.
    if (!space.casePlan && c.proofIds?.length && c.reason && !scope.replacement.has(c.id) &&
        !scope.open.has(conditionTitle(c))) return
    return measure(c.id)
  }

  const recovery = space.conditions.flatMap(c => {
    if (c.status === 'failed' || c.status === 'not_applicable' ||
        (c.status === 'passed' && !progress.remainingPlanConditions?.includes(c.id))) return []
    const suggestion = suggest(c)
    if (!suggestion) return []
    const action = suggestion.tool === 'challenge_criterion' || scope.replacement.has(c.id)
      ? 'resolve_dispute' : c.status === 'error' ? 'repair_execution' : 'collect_evidence'
    return [{ conditionId: c.id, ...suggestion, action } as const]
  })
  if (!recovery.length) {
    delete space.recoveryKey
    return
  }
  // Ignore rewordings, timestamps and rereads of the same observation. A
  // changed ruling, measurement or pending action permits a new approach.
  const affected = space.conditions.filter(c => recovery.some(item => item.conditionId === c.id))
  const observations = space.proofs.flatMap(p =>
    affected.some(c => p.conditionIds.includes(c.id))
      ? [digest([p.kind, p.comparison, p.conditionIds, p.status, p.artifact, p.detail, p.sourceEvidenceIds])]
      : [])
  const key = digest({
    recovery, candidate: space.candidate,
    opinions: affected.map(c => [c.id, c.status, !!c.reason]),
    observations: [...new Set(observations)].sort(),
    measured: progress.progress?.items,
    readings: progress.repeatReadings,
    rulings: rows.map(row => [row.reassessment?.outcome, row.revisions?.at(-1)?.status]),
  })
  const noProgress = key === space.recoveryKey
  // A second final submission of the same justified, inconclusive opinion
  // is an explicit choice to stop. Never infer that choice from a read, a
  // missing opinion, an uncited failure or an incomplete plan.
  if (noProgress && affected.every(c =>
    c.reason?.trim() && ['missing', 'unverified', 'error'].includes(c.status) &&
    !progress.remainingPlanConditions?.includes(c.id) && !uncited(c))) {
    for (const c of affected) c.stopReason = c.reason
    delete space.recoveryKey
    return
  }
  space.recoveryKey = key
  return {
    next: { ...nextSteps[recovery[0].action] },
    noProgress,
    recovery,
    error: (noProgress ? '没有新增有效证据。请勿重复相同检查。' : '已保留有效意见，请先核对 recovery 中的缺口。') +
      (affected.some(uncited)
        ? '请先用 results 补上未引用的反例。只需修正相关意见。'
        : '只做能改变判断的检查。确实无法补证时保留缺口，在 submit_assessment 填 stopReason 说明限制，无需重交已保存意见。'),
  }
}
