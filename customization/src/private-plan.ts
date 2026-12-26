import { isDeepStrictEqual } from 'node:util'
import type { Comparison, Run } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import { text } from './acceptance-evidence.ts'
import { hasIndependentPair } from './acceptance/assessment/comparison.ts'
import { taskScope } from './acceptance/assessment/fulfillment.ts'
import type { CasePlanProgress } from './case-plan-contract.ts'
import { adjustGroup, appendGroup, createPlan, initialItems, planGaps, sameGroup } from './case-plan.ts'
import { comparisonOutcome } from './contrast-contract.ts'
import { CheckIssue } from './trials.ts'

// Older runs did not freeze a trial plan. Never mark their previous measurements
// as planned retroactively. A fixed installation has no public planning phase.
export function registerPlan(
  space: AcceptanceSpace, args: Record<string, unknown>, reservedCount = 0, run?: Run, requireEfficiencyPair = false,
) {
  const { plan, addition, adjustment, stopReason } = args
  if ([plan, addition, adjustment, stopReason].filter((v) => v !== undefined).length !== 1)
    throw new CheckIssue('请单独提供首次 plan、补测 addition 或调整 adjustment。无独立输入时只填 stopReason。')
  if (!space.conditions.some((c) => c.kind === 'behavior'))
    throw new CheckIssue('请先用 add_conditions 登记需要答题验证的 behavior 条件。')
  const current = space.casePlan
  if (adjustment !== undefined) {
    if (!current) throw new CheckIssue('请先登记首次计划，再调整未开始的样本。')
    const tasks = [...(run?.comparisons ?? []), ...space.cases]
    space.casePlan = adjustGroup(current, adjustment, tasks, space).plan
    return
  }
  if (addition !== undefined) {
    if (!current) throw new CheckIssue('请先锁定首次计划，再追加补测。')
    // A retried tool call must not enlarge the plan a second time.
    const next = { ...current, items: [...current.items] }
    const added = appendGroup(next, addition, space.conditions)
    if (!current.items.some(item => sameGroup(item, added)))
      space.casePlan = next
    return
  }
  const initial =
    stopReason === undefined
      ? createPlan(plan, space.conditions, run?.goal, reservedCount)
      : { version: 1, rationale: text(stopReason), stopReason: text(stopReason), items: [],
          obligations: { tests: [], reservedInputs: Array.from({ length: reservedCount }, (_, i) => i + 1) } }
  if (initial.items.some((item) => item.reservedInputs?.some((index) => index > reservedCount)))
    throw new CheckIssue('请在 reservedInputs 中选择已有的用户预留输入编号。')
  if (current) {
    const original = initialItems(current)
    if ((current.obligations && !isDeepStrictEqual(current.obligations, initial.obligations)) ||
        current.rationale !== initial.rationale || original.length !== initial.items.length ||
        !original.every((item, i) => sameGroup(item, initial.items[i])))
      throw new CheckIssue('首次计划已锁定。请用 addition 追加补测，或用 adjustment 调整未开始的工作。')
    return
  }
  // Later groups and supplemental controls are outside the initial mean.
  // Reject an empty population before the plan unlocks any grades.
  if (requireEfficiencyPair && !initial.stopReason && !initial.items.some(item => item.method === 'paired'))
    throw new CheckIssue('效率约定只统计初始 paired 组的配对首答。请至少安排一组 paired。无法执行时用 plan_cases 提交 basis 和 stopReason，省略 plan，说明原因和影响。')
  space.casePlan = initial
}

interface Feedback {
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
  obligations?: ReturnType<typeof planGaps>['obligations']
  committedRemaining?: number
  committedRepeatsRemaining?: number
  committedConditions?: string[]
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
  return row.kind === 'validation' && row.source !== 'history'
}

function activeTask(rows: Comparison[], task: AcceptanceSpace['cases'][number]) {
  const row = task.comparison && rows[task.comparison - 1]
  return !row || activeSample(row)
}

export function privateProgress(run: Run, space: AcceptanceSpace): Feedback {
  const plan = space.casePlan
  if (!plan) return {}
  const rows = run.comparisons ?? []
  const publicCases = rows.filter(row => row.kind === 'development')
  const suggestControl = space.status === 'running' && space.candidate > 0 &&
    plan.items.length && plan.items.every(item => item.method === 'selected') &&
    publicCases.length && publicCases.every(row => comparisonOutcome(row) === 'bothPass') &&
    !hasIndependentPair(taskScope(rows, 'independent', { acceptance: space }))
  const { progress, conditions, committedRemaining, committedRepeatsRemaining, committedConditions,
    obligations, unstable, failed, repeatFailed, repeatUncertain, readings, samples } = planGaps(
    plan,
    rows,
    space.candidate,
    space,
  )
  const covered = new Set(plan.items.flatMap((item) => item.count ? item.conditionIds ?? [] : []))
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
    ...(suggestControl && {
      comparisonScope: '公开试用两版均通过，目前还没有可用的独立对照。若需验证改善，可用 repeat_probe 的 paired 补测已有输入，或用 run_probe 追加 paired 对照。',
    }),
    progress: { ...progress, readings: undefined, obligations: undefined },
    pendingSamples,
    unplannedConditions,
    remainingPlanConditions: [...conditions],
    obligations, committedRemaining, committedRepeatsRemaining, committedConditions: [...committedConditions],
    ...((progress.plannedRepeats || readings.length) && {
      repeatFailed,
      repeatUncertain,
      repeatReadings: readings,
      unstableConditions: [...unstable],
      failedRepeatsFor: [...failed],
    }),
  }
}
