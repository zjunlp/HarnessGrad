import { isDeepStrictEqual } from 'node:util'
import type { Comparison, Run } from '../contract.ts'
import type { CasePlan, CasePlanItem, CasePlanProgress } from './case-plan-contract.ts'
import { adjustGroup, appendGroup, createPlan, initialItems, sameGroup } from './case-plan.ts'
import { samePublicCase } from './evidence-overlap.ts'
import { publicSlots } from './public-cases.ts'
import { authorText } from './step-observation.ts'
import { CheckIssue } from './trials.ts'

export function trialPlanning() {
  return [
    '先找用户实际要改善的现象和能推翻当前方案的观察。若目标是改善，查起始版是否在目标条件下复现了问题，留意几个条件同时成立时结果会不会改变。未复现时可以另选公开输入、核实假设或收窄结论。只需验证达标时可单测。',
    '按 example 对照 outcomes。timeSource=reused 是已保存的作答，不能算新测量。durationMs 是整次作答用时，不能替代入口计时。traceCapture 是底座的轨迹采集状态，partial 或 unavailable 时未见调用不能证明未调用。核对 scopeLimits，整体改善时也要检查目标条件下有无相反结果。',
    '如用户要求多轮公开试用，可在首次 prepare_trial 提供 plan。已有计划会沿用，不重新提交。',
    '从用户描述中找出要交付的能力、日常使用场景、易错的竞争做法和会改变结论的输入。把有不同核对目的的试用分组，填写在 plan.items 数组中。' +
      'purpose 写输入特征，evidence 写观察什么能区分错误做法。考虑边界、例外、多个规则相互影响、换表达或载体后的迁移和触发。' +
      '用一题合并检验时说明怎样分别观察，避免不同错误相互掩盖。需要时安排探索未知错误的输入。',
    '每组 count 是不同实际输入数。同一题的多行记录、评分项、换版本重跑和重装都不算新增输入。' +
      '只有需要验证同题波动时才设 repeats，选定后系统会执行额外次数。paired 比较起始版和候选，selected 只需测选定版本。' +
      '结合用户指定数量、成本、时限和任务复杂度推导规模，留出迭代和独立验收成本。rationale 说明范围、数量与取舍。' +
      '没有默认题量。简单或合法输入有限时可只计划一题，说明能证明什么、尚未覆盖什么。',
    '首例占第一组第一题，优先使用用户提供的试用。只检验交付能力可选 selected。要验证改善需有 paired 对照。之后每次 add_probe 以 planId 领取一条不同输入，可用 purpose 细化。' +
      '若只有候选需要测试，先选好候选再领取 selected 组。出现具体反例、分歧或发现遗漏时用 addition 追加新组并说明 reason。' +
      '可用 adjustment 调整未开始的自拟工作并说明影响。adjustment 不带 item 时停止该组未开始部分。仅用户明确指定公开试用数量或复答数时，在首次 plan.obligations 填写 goal 原文行号 lines 和用户规定的 count、repeats。按 trialPlan.progress 核对待测项，obligations.results 列出每项约定的已测记录和缺口。已建题换版时用 check_candidate 补测。' +
      '多项互斥配额须在 obligations 分别绑定 planIds（P1、P2 等），允许共用的总量单列并标 shareInputs=true。用户约定未完成就停止时须在 finish 提供 stopReason，说明缺口和影响。计划只写公开目的，不含答案、私有材料或秘密。',
  ].join('\n')
}

// Repeats are dispatched after selection. Count the distinct eligible inputs
// for which the required number is already observed or scheduled.
export function uncoveredTrial(plan: CasePlan, progress: CasePlanProgress, rows: Comparison[]) {
  return progress.obligations?.results.some(result => {
    if (result.remaining) return true
    const test = result.obligation && plan.obligations?.tests[result.obligation - 1]
    if (!test || !result.missingRepeats) return false
    const scheduled = result.witnesses.filter(witness => {
      if (witness.repeats.length >= test.repeats) return true
      const item = plan.items.find(i => i.id === rows[witness.comparison - 1]?.planId)
      return (item?.repeats ?? 0) >= test.repeats
    })
    return scheduled.length < test.count
  })
}

function requirePublic(key: string, item: CasePlanItem) {
  const fields = [item.capability, item.purpose, item.evidence, item.reason, item.commitmentQuote].filter((v): v is string => !!v)
  if (fields.some((field) => !authorText(key, field)))
    throw new CheckIssue('公开试用计划只可说明能力、输入特征和检验依据，勿引用保留案例或敏感信息。')
}

export function prepareTrialPlan(
  run: Run, key: string, raw: unknown, hasTrial: boolean, baseline?: boolean,
) {
  const useBaseline = (item?: CasePlanItem) => {
    if (item && baseline !== undefined && baseline !== (item.method === 'paired'))
      throw new CheckIssue('baseline 与首组执行方式不一致。对照起始版用 paired，只测选定版用 selected。')
    return baseline ?? item?.method !== 'selected'
  }
  if (raw === undefined) {
    return useBaseline(run.trialPlan?.items[0])
  }
  const next = createPlan(raw, undefined, run.goal)
  const measureOriginal = useBaseline(next.items[0])
  if (run.trialPlan) {
    const initial = initialItems(run.trialPlan)
    if ((run.trialPlan.obligations && !isDeepStrictEqual(run.trialPlan.obligations, next.obligations)) ||
        next.rationale !== run.trialPlan.rationale || initial.length !== next.items.length ||
        !initial.every((item, i) => sameGroup(item, next.items[i])))
      throw new CheckIssue('公开试用计划已锁定。请按 planId 继续，实际发现新问题时用 addition 追加。')
    return measureOriginal
  }
  if (hasTrial) throw new CheckIssue('已开始试用，不能事后补写初始计划。')
  if (next.rationale && !authorText(key, next.rationale)) throw new CheckIssue('请用可公开的文字说明计划范围和数量依据。')
  for (const item of next.items) requirePublic(key, item)
  run.trialPlan = next
  return measureOriginal
}

// Reserve a sample only when the independent task writer has produced a case.
// A failed execution can be retried on that case without allocating a new one.
export function nextProbe(run: Run, key: string, rows: Comparison[], args: Record<string, unknown>) {
  if (!run.trialPlan) {
    if (args.planId !== undefined || args.addition !== undefined || args.adjustment !== undefined)
      throw new CheckIssue('本次没有初始试用计划，请直接指定补测目的。')
    return
  }
  if ([args.planId, args.addition, args.adjustment].filter(value => value !== undefined).length !== 1)
    throw new CheckIssue('请选择 planId，或单独用 addition 追加新组、adjustment 调整未开始的组。')
  let plan = { ...run.trialPlan, items: [...run.trialPlan.items] }
  let item: CasePlanItem
  if (args.adjustment !== undefined) {
    const adjusted = adjustGroup(run.trialPlan, args.adjustment, [...rows, ...(run.unmeasuredProbes ?? [])])
    if (!adjusted.added) {
      if (Object.keys(args).some(k => k !== 'adjustment'))
        throw new CheckIssue('仅停止未执行的工作时请只填 adjustment。')
      const revision = adjusted.plan.revisions!.find(r =>
        r.before.id === (args.adjustment as { planId: string }).planId)!
      if (!authorText(key, revision.reason) || !authorText(key, revision.impact))
        throw new CheckIssue('请用可公开的文字说明调整原因与影响。')
      return { plan: adjusted.plan, cancelled: revision.before.id }
    }
    if (adjusted.plan === run.trialPlan)
      throw new CheckIssue('该调整已登记为 ' + adjusted.added.id + '，请查看已测结果或用这个 planId 继续。')
    plan = adjusted.plan
    if (!authorText(key, plan.revisions!.at(-1)!.impact))
      throw new CheckIssue('请用可公开的文字说明调整影响。')
    item = adjusted.added
    requirePublic(key, item)
  } else if (args.addition !== undefined) {
    // Validate the proposed addition without changing the committed plan
    // until the rest of the tool request has also been checked.
    const added = appendGroup(plan, args.addition)
    const prior = run.trialPlan.items.find((item) => sameGroup(item, added))
    if (prior) throw new CheckIssue('该补测组已登记为 ' + prior.id + '，请查看已测结果或用这个 planId 继续。')
    item = added
    requirePublic(key, item)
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
  const pendingProbes = run.unmeasuredProbes ?? []
  for (const row of [...pendingProbes].sort((a, b) => (a.caseNo ?? 0) - (b.caseNo ?? 0))) {
    if (row.kind !== 'development' || !row.publicCase)
      throw new CheckIssue('无法恢复公开案例的原始编号。')
    const { example: number, id } = row.publicCase
    const existing = rows.find(c => c.publicCase?.id === id)
    if (existing && samePublicCase(existing, row)) continue
    if (existing || !Number.isSafeInteger(number) || number < 1 || number > rows.length + 1 ||
        (row.caseNo && number !== row.caseNo)) throw new CheckIssue('无法恢复公开案例的原始编号。')
    rows.splice(number - 1, 0, row)
  }
  if (rows.some((row, i) => row.publicCase?.example !== i + 1) ||
      publicSlots(run, rows).length !== rows.length)
    throw new CheckIssue('无法恢复公开案例的原始编号。')
  if (!pendingProbes.length) return rows
  run.comparisons = [...rows, ...(run.comparisons ?? []).filter((row) => row.kind !== 'development')]
  delete run.unmeasuredProbes
  return rows
}
