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
  const options: ReturnType<typeof step>[] = []
  if (c.kind === 'execution') {
    const side = space.candidate ? 'candidate' : 'original'
    for (const [i, row] of (run.comparisons ?? []).entries()) {
      if (row.error || !row[side]) continue
      options.push(step('inspect_records', { ...args, comparison: i + 1 },
        '可核对选定版本已留存的执行记录、操作轨迹和实际读取情况。'))
    }
  }
  if (c.kind === 'artifact' && c.artifactScope !== 'internal') {
    const inventory = space.proofs.filter(p => p.conditionIds.includes(c.id) && p.artifact?.subject === 'inventory')
    if (!inventory.length || inventory.some(p => p.artifact?.count))
      options.push(step('inspect_component', args, inventory.length
        ? '按清单补充 component 和 path，核对适用文件的内容。'
        : '可核对选定版本的清单，再按适用范围检查交付内容。'))
  }
  if (c.kind === 'source') {
    if (run.reference?.trim()) options.push(step('inspect_citation', args, '可对照用户参考原文，核对授权范围。'))
    if (run.evidence?.length)
      options.push(step('inspect_citation', args, '可从引用清单选择本项来源的 evidenceId，核对留存原文。'))
  }
  if (c.kind === 'research') {
    if (run.steps?.some(s => s.catalogRead && s.outcome === 'done'))
      options.push(step('inspect_research', { ...args, catalog: true }, '可查阅实际打开的目录原件和附件记录。'))
    if (run.sources?.length || run.evidence?.some(p => p.receipt))
      options.push(step('inspect_research', args, '可从本次留存的查阅记录核实，不能用自行检索替代。'))
  }
  return options
}

// Run after assessConditions has committed all valid opinions. The result
// supplies pointers for the private evaluator, never a score or an order to
// execute. Repeating this check cannot consume a sample or reopen a ruling.
export function recoveryAdvice(run: Run, space: AcceptanceSpace, stopReason?: string) {
  const scope = evidenceScope(run, space)
  const { measure, progress } = measurements(run, space)
  const rows = run.comparisons ?? []
  function uncited(c: AcceptanceCondition) {
    return (scope.blockers.get(c.id) ?? []).filter(({ reason, proof }) =>
      (reason === 'fail' || reason === 'unassigned') && !c.proofIds?.includes(proof.id))
  }
  function suggest(c: AcceptanceCondition) {
    const issues = scope.blockers.get(c.id) ?? []
    const failures = uncited(c)
    if (failures.length) return failures.map(({ proof }) =>
      step('acceptance_state', { proofId: proofRef(space, proof.id) },
        '请核对并引用已有反例。仅报告能定位到本项的失败，无法定位时保留未核实。'))
    if (stopReason?.trim() || c.stopReason?.trim() || c.status === 'clarify') return []
    const gap = progress.committedConditions?.includes(c.id)
    if (!issues.length && !gap) {
      const usable = space.proofs.filter(p => scope.supports(c, p) || scope.inapplicable(c, [p]))
      if (usable.length) return usable
        .filter(p => !c.reason || (!c.proofIds?.includes(p.id) && scope.outcome(c, p) !== 'observation'))
        .map(p => step('acceptance_state', { proofId: proofRef(space, p.id) },
          '可核对已有证据是否支持本项意见，保留与本项相关的依据。'))
    }
    if (c.kind !== 'behavior') return inspect(run, space, c)
    if (issues.length) {
      // Only an unfinished, authorized review has an established kind. For a
      // new disagreement expose the competing observations without choosing
      // whether the reference, the grader or the submitted answer is wrong.
      return issues.flatMap(({ proof, reason }) => {
        const comparison = proof.comparison
        const row = comparison && rows[comparison - 1]
        if (!row || !comparison || row.error ||
            (space.candidate ? !row.candidate || !row.candidateVerdict : !row.original || !row.originalVerdict) ||
            !space.proofs.some(p => p.kind === 'comparison' && p.comparison === comparison)) return []
        if (row.reassessment || reason === 'fail' || reason === 'unassigned') return []
        return [step('acceptance_state', { proofId: proofRef(space, proof.id) },
          '这项检查尚未核实。可核对原记录，必要时在报告中如实记录分歧或限制。')]
      })
    }
    if (space.casePlan?.stopReason) return []
    if (!space.casePlan && c.proofIds?.length && c.reason && !scope.replacement.has(c.id) &&
        !scope.open.has(conditionTitle(c))) return []
    return measure(c.id)
  }

  const recovery = space.conditions.flatMap(c => {
    if (c.status === 'failed' || c.status === 'not_applicable' ||
        (c.status === 'passed' && !progress.committedConditions?.includes(c.id))) return []
    const disputed = scope.replacement.has(c.id) || scope.blockers.get(c.id)?.some(b =>
      b.reason === 'uncertain')
    const action = disputed ? 'resolve_dispute' : c.status === 'error' ? 'repair_execution' : 'collect_evidence'
    return suggest(c).map(option => ({ conditionId: c.id, ...option, action } as const))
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
  // A retry is never consent to stop, nor authorization to issue another call.
  const action = recovery.every(item => item.action === 'resolve_dispute') ? 'resolve_dispute'
    : recovery.every(item => item.action === 'repair_execution') ? 'repair_execution'
    : 'collect_evidence'
  space.recoveryKey = key
  return {
    next: { ...nextSteps[action] },
    noProgress,
    recovery,
    error: (noProgress ? '没有新增有效证据。请勿重复相同检查。' : '已保留有效意见，请先核对 recovery 中的缺口。') +
      (affected.some(c => uncited(c).length)
        ? '请先用 results 补上未引用的反例。只需修正相关意见。'
        : '只做能改变判断的检查。确实无法补证时保留缺口，在 submit_assessment 填 stopReason 说明限制，无需重交已保存意见。'),
  }
}
