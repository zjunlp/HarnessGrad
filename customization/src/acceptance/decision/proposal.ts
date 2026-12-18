import type { Run, Skill } from '../../../contract.ts'
import type { AcceptanceSpace } from '../../acceptance-contract.ts'
import type { DecisionProposal } from '../../decision-contract.ts'
import { acceptanceCoverage, lookupProof } from '../../acceptance-evidence.ts'
import { originalSummary, resultSummary } from '../../decision.ts'
import { CheckIssue } from '../../trials.ts'

export const proposalSchema = {
  type: 'object', additionalProperties: false, required: ['selection', 'reason'],
  description: '终审给出使用建议，已引用的逐项证据自动关联，不用重填。理由保留在验收记录中。',
  properties: {
    selection: { type: 'string', enum: ['keep', 'adopt', 'alternatives', 'no_selection'] },
    reason: { type: 'string', minLength: 1, description: '结合目标、证据适用范围与局限解释取舍。不得引用私有输入或答案。' },
    proofIds: { type: 'array', items: { type: 'string' }, uniqueItems: true,
      description: '可选。补充引用本版本已看到的证据号。' },
  },
}

export const decisionInstructions = `
最终提交用 proposal 给出建议及理由，程序复用逐项证据并检查依据。先判断各版达标，再判断换版收益。不能把未测原版当作打平，也不能把插件加载当作改善原因。keep 仅在起始版已核实且值得保留时使用。adopt 需要定制版通过且有符合目标的收益。两版均可选且存在用户才可决定的取舍，才用 alternatives，写明取舍。强制要求缺证或未满足、当前无合适版本时用 no_selection，说明范围和局限。选择 no_selection 不等于要求用户处理。只有用户的规则有实质歧义才用 clarify 和 question。
遇到缺口先判断下一项可行检查能否改变结论。用已有工具补充证据、解决争议或恢复，不要重做已完成的答题。无法再补或继续价值有限时用 stopReason 说明原因。只有诊断可回传可修复缺陷，完成诊断后通过的新输入须留给独立终审；终审不再反馈。无需为诊断、返工和澄清提交选版建议。`

// The same rules run again at publication. Proposal validation does not
// grant a right to recommend a stale version after a new measurement.
export function checkProposal(
  run: Run, space: AcceptanceSpace, baseline: Skill[], value: unknown, seen = space.proofs.length,
) {
  if (space.basis?.purpose === 'diagnostic') {
    if (value !== undefined) throw new CheckIssue('本轮仅用于诊断，请省略 proposal。')
    return
  }
  const input = value as Partial<DecisionProposal> | undefined
  const coverage = acceptanceCoverage(run, space)
  const comparisons = run.comparisons ?? []
  // Preview only the transaction the reviewer is about to commit. Marking
  // the real workspace complete before validation would skip recovery.
  const preview = { ...run, acceptance: { ...space, status: 'completed' as const, proposal: undefined } }
  const evaluated = run.skills
    ? resultSummary(comparisons, run.policy, coverage, { baseline, candidate: run.skills }, preview)
    : originalSummary(comparisons, run.policy, coverage, preview)
  const { assessment, eligible, conclusion } = evaluated
  const feedback = {
    eligible, baseline: assessment.baseline, selected: assessment.fulfillment,
    comparison: assessment.comparison, gaps: assessment.gaps, conclusion,
  }
  // When there is no tradeoff a saved verdict can be finalized on its own.
  if (input === undefined && eligible.filter(choice => choice !== 'no_selection').length < 2)
    return
  const selection = input?.selection
  if (!selection || !eligible.includes(selection) || typeof input.reason !== 'string' || !input.reason.trim())
    return { error: '请按实际可选范围填写 proposal.selection 和 reason。已保留逐项意见，无需重交。', ...feedback }
  const explicit = input.proofIds ?? []
  const known = new Set(space.proofs.slice(0, seen).map(p => p.id))
  const linked = new Set(space.conditions.flatMap(c => c.proofIds ?? []))
  if (!Array.isArray(explicit)) throw new CheckIssue('proposal.proofIds 需要证据编号列表。')
  const ids = new Set<string>()
  for (const ref of explicit) {
    const proof = lookupProof(space, ref)
    if (!proof || !known.has(proof.id) || ids.has(proof.id))
      return { error: '只可引用本版本已看到的证据，不得重复。逐项证据已自动关联，可以省略 proofIds。', ...feedback }
    ids.add(proof.id)
  }
  for (const id of linked) if (known.has(id)) ids.add(id)
  if (selection !== 'no_selection' && !ids.size)
    return { error: '建议使用版本需要本轮证据，请先核对要求。', ...feedback }
  space.proposal = { selection, reason: input.reason.trim(), proofIds: [...ids] }
}

export function proposalReport(space: AcceptanceSpace, label: (s: string) => string) {
  const p = space.proposal
  if (!p) return {}
  return { proposal: {
    selection: p.selection, reason: label(p.reason),
    proofIds: p.proofIds.filter(id => space.proofs.some(proof => proof.id === id)),
  } }
}
