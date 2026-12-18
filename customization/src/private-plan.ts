import { isDeepStrictEqual } from 'node:util'
import type { Comparison, Run } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import { text } from './acceptance-evidence.ts'
import type { CasePlanProgress } from './case-plan-contract.ts'
import { appendGroup, createPlan, planGaps, planProgress } from './case-plan.ts'
import { comparisonOutcome } from './contrast-contract.ts'
import { CheckIssue } from './trials.ts'

// Older runs did not freeze a trial plan. Never mark their previous measurements
// as planned retroactively. A fixed installation has no public planning phase.
export function awaitingPlan(run: Run, space: AcceptanceSpace) {
  return (
    !space.casePlan && (run.policy ?? 'independent') === 'independent' && !!(run.trialPlan || run.reuseSkill)
  )
}

export function requirePlan(run: Run, space: AcceptanceSpace) {
  if (awaitingPlan(run, space) && space.conditions.some((c) => c.kind === 'behavior'))
    throw new CheckIssue('请先用 plan_cases 锁定独立验收计划。若允许的输入已穷尽，请用 stopReason 说明缺口。')
}

export function registerPlan(space: AcceptanceSpace, args: Record<string, unknown>, reservedCount = 0) {
  const { plan, addition, stopReason } = args
  if ([plan, addition, stopReason].filter((v) => v !== undefined).length !== 1)
    throw new CheckIssue('请提供首次 plan 或附有 reason 的单组 addition。无独立输入时只填 stopReason。')
  if (!space.conditions.some((c) => c.kind === 'behavior'))
    throw new CheckIssue('请先用 add_conditions 登记需要答题验证的 behavior 条件。')
  const current = space.casePlan
  if (addition !== undefined) {
    if (!current) throw new CheckIssue('请先锁定首次计划，再追加补测。')
    // A retried tool call must not enlarge the plan a second time.
    const next = { ...current, items: [...current.items] }
    const added = appendGroup(next, addition, space.conditions)
    if (!current.items.some((item) => isDeepStrictEqual(item, { ...added, id: item.id })))
      space.casePlan = next
    return
  }
  const initial =
    stopReason === undefined
      ? createPlan(plan, space.conditions)
      : { rationale: text(stopReason), stopReason: text(stopReason), items: [] }
  if (initial.items.some((item) => item.reservedInputs?.some((index) => index > reservedCount)))
    throw new CheckIssue('请在 reservedInputs 中选择已有的用户预留输入编号。')
  if (current) {
    if (
      current.rationale !== initial.rationale ||
      !isDeepStrictEqual(
        current.items.filter((item) => !item.reason),
        initial.items,
      )
    )
      throw new CheckIssue('首次计划已锁定，不能删除或改写。请用 addition 说明依据并追加补测。')
    return
  }
  if (initial.items.length) {
    const ids = new Set(initial.items.flatMap((group) => group.conditionIds ?? []))
    const omitted = space.conditions.filter((c) => c.kind === 'behavior' && !ids.has(c.id))
    if (omitted.length)
      throw new CheckIssue('请一并规划行为条件 ' + omitted.map((c) => c.id).join('、') + '。每项须在至少一组 conditionIds 中必测，observeIds 仅供顺带核对。')
  }
  space.casePlan = initial
}

interface Feedback {
  awaitingPlan?: boolean
  comparisonScope?: string
  progress?: CasePlanProgress
  pendingSamples?: {
    planId: string
    sample: number
    task?: string
    comparison?: number
    needsReplacement?: boolean
    missingConditionIds?: string[]
    observeIds?: string[]
    together?: boolean
  }[]
  unplannedConditions?: string[]
  remainingPlanConditions?: string[]
  repeatFailed?: boolean
  repeatUncertain?: boolean
  repeatReadings?: import('./case-plan-contract.ts').RepeatReading[]
  unstableConditions?: string[]
  failedRepeatsFor?: string[]
}

function graded(run: Run, space: AcceptanceSpace, comparison: number) {
  const row = run.comparisons?.[comparison - 1]
  return !!(space.candidate ? row?.candidateVerdict : row?.originalVerdict)
}

// A retired measurement still refutes regressions but never occupies a slot
// in a new review. No replacement reason, edit or regrade is needed.
function activeSample(row: Comparison) {
  return row.kind === 'validation' && row.source !== 'history' && !row.usedInReview?.length
}

function activeTask(rows: Comparison[], task: AcceptanceSpace['cases'][number]) {
  const row = task.comparison && rows[task.comparison - 1]
  return !row || activeSample(row)
}

export function privateProgress(run: Run, space: AcceptanceSpace): Feedback {
  const plan = space.casePlan
  if (!plan)
    return awaitingPlan(run, space) && space.conditions.some((c) => c.kind === 'behavior')
      ? { awaitingPlan: true }
      : {}
  const rows = run.comparisons ?? []
  // Only after the reviewer has locked the blind plan. Never infer an
  // improvement objective or add chargeable baseline calls automatically.
  const publicCases = rows.filter(row => row.kind === 'development')
  const selectedOnly = space.status === 'running' && space.candidate > 0 &&
    plan.items.length && plan.items.every(item => item.method === 'selected') &&
    publicCases.length && publicCases.every(row => comparisonOutcome(row) === 'bothPass')
  const { progress, conditions, unstable, failed, repeatFailed, repeatUncertain, readings, samples } = planGaps(
    plan,
    rows,
    space.candidate,
    space,
  )
  const covered = new Set(plan.items.flatMap((item) => item.conditionIds ?? []))
  const unplannedConditions = space.conditions
    .filter((c) => c.kind === 'behavior' && !covered.has(c.id))
    .map((c) => c.id)
  // Give the next distinct sample for each unfinished group. A submitted
  // sample can be missing because review did not confirm all planned checks.
  const pendingSamples = plan.items.flatMap((group, index) => {
    const valid = progress.items[index].comparisons
    const measured = new Set(valid.map((i) => rows[i - 1].planSample))
    let sample = 1
    while (measured.has(sample)) sample++
    if (sample > group.count) return []
    const previous = rows.findLastIndex(
      (row) =>
        activeSample(row) &&
        row.planId === group.id &&
        row.planSample === sample,
    )
    const slot = samples.get(group.id)?.get(sample)
    const task = space.cases.findLast((t) => t.planId === group.id && t.planSample === sample && activeTask(rows, t))
    return [
      {
        planId: group.id,
        sample,
        ...(group.together && { together: true }),
        ...(group.observeIds && { observeIds: group.observeIds }),
        ...(previous >= 0 && { missingConditionIds: slot?.missing ?? group.conditionIds }),
        ...(task && { task: task.id }),
        ...(previous >= 0 &&
          (!task || task.comparison) && {
            comparison: previous + 1,
            needsReplacement: graded(run, space, previous + 1),
          }),
      },
    ]
  })
  return {
    ...(selectedOnly && {
      comparisonScope: '公开试用两版均通过。当前计划只验证候选能否达标，不能证明比起始版更好。若要验证改善，可用 plan_cases 的 addition 追加 paired 对照。',
    }),
    progress: { ...progress, readings: undefined },
    pendingSamples,
    unplannedConditions,
    remainingPlanConditions: [...conditions],
    ...((progress.plannedRepeats || readings.length) && {
      repeatFailed,
      repeatUncertain,
      repeatReadings: readings,
      unstableConditions: [...unstable],
      failedRepeatsFor: [...failed],
    }),
  }
}

export function plannedCase(run: Run, space: AcceptanceSpace, args: Record<string, unknown>, ids: string[]) {
  requirePlan(run, space)
  const plan = space.casePlan
  if (!plan) {
    if (args.planId !== undefined || args.sample !== undefined || args.replacementReason !== undefined)
      throw new CheckIssue('未找到验收计划，请先调用 plan_cases。')
    return
  }
  const group = plan.items.find((item) => item.id === args.planId)
  if (!group) throw new CheckIssue('请选择已登记的 planId。新场景请用 plan_cases 追加。')
  const sample = args.sample === undefined && group.count === 1 ? 1 : args.sample
  if (typeof sample !== 'number' || !Number.isSafeInteger(sample) || sample < 1 || sample > group.count)
    throw new CheckIssue('请用 sample 指定组内不同输入的序号，范围为 1 至 ' + group.count + '。')
  if (!group.conditionIds?.some(id => ids.includes(id)))
    throw new CheckIssue('请选择本组计划中的行为条件。')
  if (group.together && group.conditionIds.some((id) => !ids.includes(id)))
    throw new CheckIssue('conditionIds 须包含本组计划核对的全部行为条件。')
  const binding = { planId: group.id, planSample: sample }
  const matches = (entry: { planId?: string; planSample?: number }) =>
    entry.planId === group.id && entry.planSample === sample
  const rows = run.comparisons ?? []
  const task = space.cases.findLast(t => matches(t) && activeTask(rows, t))
  const comparison =
    rows.findLastIndex((row) => activeSample(row) && matches(row)) + 1
  if (task?.comparison && task.comparison !== comparison)
    throw new CheckIssue('当前计划样本与原执行记录不一致，请核对已有记录。')
  const reason = args.replacementReason === undefined ? undefined : text(args.replacementReason)
  if (reason && reason !== task?.replacementReason) {
    if (!graded(run, space, comparison) || (task && !task.comparison))
      throw new CheckIssue('该样本尚未执行完成，请继续原任务。')
    const progress = planProgress(plan, rows, space.candidate, space)
    const valid = progress.items?.find((item) => item.id === group.id)?.comparisons ?? []
    if (valid.some((i) => matches(rows[i - 1])))
      throw new CheckIssue('该样本已有有效实测，不能替换。请用 addition 追加新场景。')
    return { group, binding: { ...binding, replacementReason: reason } }
  }
  if (comparison && !task)
    throw new CheckIssue(
      '本样本已有预留输入，请查 acceptance_state。未满足覆盖时可填 replacementReason 补题。',
    )
  return { group, task, binding }
}
