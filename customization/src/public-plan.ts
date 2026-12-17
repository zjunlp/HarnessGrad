import { isDeepStrictEqual } from 'node:util'
import type { Comparison, Run } from '../contract.ts'
import type { CasePlanItem } from './case-plan-contract.ts'
import { appendGroup, createPlan } from './case-plan.ts'
import { sameCheck } from './evidence-overlap.ts'
import { stepText } from './step-observation.ts'
import { CheckIssue } from './trials.ts'

export function trialPlanning(required: boolean) {
  return [
    required
      ? '首次 prepare_trial 必须提供 plan。看到第一份答卷前确定有限的公开试用计划。'
      : '如用户要求多轮公开试用，可在首次 prepare_trial 提供 plan。已有计划会沿用，不重新提交。',
    '从用户描述中找出要交付的能力、日常使用场景、易错的竞争做法和会改变结论的输入。把有不同核对目的的试用分组，填写在 plan.items 数组中。' +
      'purpose 写输入特征，evidence 写观察什么能区分错误做法。考虑边界、例外、多个规则相互影响、换表达或载体后的迁移和触发。' +
      '用一题合并检验时说明怎样分别观察，避免不同错误相互掩盖。需要时安排探索未知错误的输入。',
    '每组 count 是不同实际输入数。同一题的多行记录、评分项、换版本重跑和重装都不算新增输入。' +
      '只有需要验证同题波动时才设 repeats，选定后系统会执行额外次数。paired 比较起始版和候选，selected 只需测选定版本。' +
      '结合用户指定数量、成本、时限和任务复杂度推导规模，留出迭代和独立验收成本。rationale 说明范围、数量与取舍。' +
      '没有默认题量。简单或合法输入有限时可只计划一题，说明能证明什么、尚未覆盖什么。',
    '第一组必须 paired，首例占该组第一题，优先使用用户提供的试用。之后每次 add_probe 以 planId 领取一条不同输入，可用 purpose 细化。' +
      '若只有候选需要测试，先选好候选再领取 selected 组。出现具体反例、分歧或发现遗漏时用 addition 追加新组并说明 reason。' +
      '不可在看卷后缩减计划。按 trialPlan.progress 核对待测项，已建题换版时用 check_candidate 补测。' +
      '确实无法继续可在 finish 提供 stopReason，保留未核实的缺口。计划只写公开目的，不含答案、私有材料或秘密。',
  ].join('\n')
}

function requirePublic(run: Run, key: string, item: CasePlanItem) {
  const fields = [item.capability, item.purpose, item.evidence, ...(item.reason ? [item.reason] : [])]
  if (fields.some((field) => !stepText(run, key, field)))
    throw new CheckIssue('公开试用计划只可说明能力、输入特征和检验依据，勿引用保留案例或敏感信息。')
}

export function prepareTrialPlan(run: Run, key: string, raw: unknown, required: boolean, hasTrial: boolean) {
  if (raw === undefined) {
    if (required && !run.trialPlan && !hasTrial)
      throw new CheckIssue('请在首次 prepare_trial 提交 plan，说明公开试用的范围、分组和数量依据。')
    return
  }
  const next = createPlan(raw)
  if (run.trialPlan) {
    const initial = run.trialPlan.items.filter((item) => !item.reason)
    if (next.rationale !== run.trialPlan.rationale || !isDeepStrictEqual(next.items, initial))
      throw new CheckIssue('公开试用计划已锁定。请按 planId 继续，实际发现新问题时用 addition 追加。')
    return
  }
  if (hasTrial) throw new CheckIssue('已开始试用，不能事后补写初始计划。')
  if (next.items[0].method !== 'paired')
    throw new CheckIssue('首题要对照起始版，请将第一组 method 设为 paired。')
  if (!stepText(run, key, next.rationale)) throw new CheckIssue('请用可公开的文字说明计划范围和数量依据。')
  for (const item of next.items) requirePublic(run, key, item)
  run.trialPlan = next
}

// Reserve a sample only when the independent task writer has produced a case.
// A failed execution can be retried on that case without allocating a new one.
export function nextProbe(run: Run, key: string, rows: Comparison[], args: Record<string, unknown>) {
  if (!run.trialPlan) {
    if (args.planId !== undefined || args.addition !== undefined)
      throw new CheckIssue('本次没有初始试用计划，请直接指定补测目的。')
    return
  }
  if ((args.planId === undefined) === (args.addition === undefined))
    throw new CheckIssue('请用 planId 选择一个公开试用组，或单独用 addition 追加有具体原因的新组。')
  const plan = { ...run.trialPlan, items: [...run.trialPlan.items] }
  let item: CasePlanItem
  if (args.addition !== undefined) {
    // Validate the proposed addition without changing the committed plan
    // until the rest of the tool request has also been checked.
    const added = appendGroup(plan, args.addition)
    const prior = run.trialPlan.items.find((item) => isDeepStrictEqual(item, { ...added, id: item.id }))
    if (prior) throw new CheckIssue('该补测组已登记为 ' + prior.id + '，请查看已测结果或用这个 planId 继续。')
    item = added
    requirePublic(run, key, item)
  } else {
    const group = plan.items.find((entry) => entry.id === args.planId)
    if (!group) throw new CheckIssue('请从 trialPlan.items 选择已有的 planId。')
    item = group
  }
  const used = new Set(rows.filter((c) => c.planId === item.id).map((c) => c.planSample))
  let sample = 1
  while (used.has(sample)) sample++
  if (sample > item.count)
    throw new CheckIssue(
      '这个组的输入已全部建立。请用 check_candidate 补齐未测版本，有新增依据时用 addition。',
    )
  return { plan, item, binding: { planId: item.id, planSample: sample } }
}

// An early stop sets unmeasured cases aside for evaluation. A later revision
// must recover their original public positions before matching past attempts.
export function restoreTrialOrder(run: Run) {
  const rows = (run.comparisons ?? []).filter((row) => row.kind === 'development')
  if (!run.trialPlan || !run.unmeasuredProbes?.length) return rows
  const pending = []
  for (const row of run.unmeasuredProbes) {
    if (row.kind !== 'development' || !row.planId || !row.caseNo) pending.push(row)
    else if (!rows.some((c) => c.planId === row.planId && c.planSample === row.planSample))
      rows.splice(row.caseNo - 1, 0, row)
  }
  run.comparisons = [...rows, ...(run.comparisons ?? []).filter((row) => row.kind !== 'development')]
  if (pending.length) run.unmeasuredProbes = pending
  else delete run.unmeasuredProbes
  return rows
}

// A baseline and several candidates may share a task. Repetitions belong
// only to the locked version and the exact execution that was repeated.
export function priorTrialRepeats(run: Run) {
  const prior = new Map<string, Comparison>()
  for (const round of run.rounds ?? []) {
    for (const row of round.comparisons) {
      if (row.kind !== 'development' || !row.planId || !row.repetitions?.length) continue
      const id = row.executionIds?.[round.candidate ? 'candidate' : 'original']
      if (id) prior.set(round.candidate + '/' + id, row)
    }
  }
  return (row: Comparison, candidate: number) => {
    if (!prior.size || !row.planId || row.repetitions?.length) return row
    const id = row.executionIds?.[candidate ? 'candidate' : 'original']
    const old = id && prior.get(candidate + '/' + id)
    if (!old || old.planId !== row.planId || old.planSample !== row.planSample || !sameCheck(old, row))
      return row
    return { ...row, repetitions: old.repetitions }
  }
}
