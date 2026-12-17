import type { Comparison } from '../contract.ts'
import type { CasePlan, CasePlanItem, CasePlanProgress } from './case-plan-contract.ts'
import { conditionTitle, type AcceptanceCondition, type AcceptanceSpace } from './acceptance-contract.ts'
import { independentCases, independentRequirements, sameCheck } from './evidence-overlap.ts'
import { conflicts, effectiveStatus } from './assessment-score.ts'
import { caseKey } from './records.ts'
import { CheckIssue } from './trials.ts'

const text = { type: 'string', minLength: 1 }
const categories = ['routine', 'targeted', 'exploratory', 'trigger'] as const
function groupSchema(blind: boolean, extra: boolean) {
  const required = {
    capability: { ...text, description: '需要验证的用户能力。' },
    purpose: { ...text, description: '能区分不同行为的一组输入场景，不写标准答案。' },
    evidence: { ...text, description: '实际观察什么，如何发现错误，合并检查时如何分别判断。' },
    category: { type: 'string', enum: categories, description: '日常、针对性、探索或触发。' },
    method: {
      type: 'string',
      enum: ['paired', 'selected'],
      description: 'paired 同题对照，selected 只测选定版。',
    },
    count: { type: 'integer', minimum: 1, description: '不同任务数，不含同题重复、文件行数或评分项。' },
    ...(blind && { conditionIds: { type: 'array', items: text, minItems: 1, uniqueItems: true } }),
    ...(extra && { reason: { ...text, description: '实际观察到的缺口及补测对当前决策的影响。' } }),
  }
  return {
    type: 'object',
    additionalProperties: false,
    required: Object.keys(required),
    properties: {
      ...required,
      ...(blind &&
        !extra && {
          reservedInputs: {
            type: 'array',
            items: { type: 'integer', minimum: 1 },
            uniqueItems: true,
            description: '按序使用用户预留的第几个输入，占据本组前几个位置。从 1 起计，仍须核实验题范围。',
          },
        }),
      repeats: {
        type: 'integer',
        minimum: 0,
        description: '每题在锁定版本上额外独立答题的次数，仅在需要检查稳定性时填写。',
      },
    },
  }
}

export const additionSchema = (blind: boolean) => groupSchema(blind, true)
export function planSchema(blind: boolean) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['rationale', 'items'],
    properties: {
      rationale: { ...text, description: '结合目标、风险、范围、用户指定的数量和预计开销解释取舍。' },
      items: { type: 'array', minItems: 1, items: groupSchema(blind, false) },
    },
  }
}

function record(raw: unknown) {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object') throw new CheckIssue('请提供完整的评测计划。')
  return raw as Record<string, unknown>
}

function phrase(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim()) throw new CheckIssue('请填写评测计划的 ' + field + '。')
  return value.trim()
}

function group(
  raw: unknown,
  index: number,
  extra: boolean,
  conditions?: AcceptanceCondition[],
): CasePlanItem {
  const item = record(raw)
  const { category, method, count, repeats = 0, conditionIds, reservedInputs } = item
  if (!categories.some((c) => c === category) || (method !== 'paired' && method !== 'selected'))
    throw new CheckIssue('请指定评测类别和执行方式。')
  if (
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    typeof repeats !== 'number' ||
    !Number.isSafeInteger(repeats) ||
    repeats < 0
  )
    throw new CheckIssue('count 应为正整数，额外复测次数 repeats 为非负整数。')
  if (
    reservedInputs !== undefined &&
    (!conditions ||
      extra ||
      !Array.isArray(reservedInputs) ||
      reservedInputs.length > count ||
      reservedInputs.some((n) => !Number.isSafeInteger(n) || n < 1))
  )
    throw new CheckIssue('请在初始验收计划中按序填写用户预留输入编号，数量不能超过 count。')
  if (conditions) {
    if (
      !Array.isArray(conditionIds) ||
      !conditionIds.length ||
      new Set(conditionIds).size !== conditionIds.length ||
      conditionIds.some((id) => !conditions.some((c) => c.id === id && c.kind === 'behavior'))
    )
      throw new CheckIssue('请将每组独立任务关联到已登记的行为条件。')
  } else if (conditionIds !== undefined) throw new CheckIssue('公开试用不能指定私有验收条件。')
  return {
    id: (conditions ? 'V' : 'P') + (index + 1),
    capability: phrase(item.capability, 'capability'),
    purpose: phrase(item.purpose, 'purpose'),
    evidence: phrase(item.evidence, 'evidence'),
    method,
    category: category as CasePlanItem['category'],
    count,
    ...(repeats && { repeats }),
    ...(Array.isArray(reservedInputs) && reservedInputs.length && { reservedInputs: [...reservedInputs] }),
    ...(Array.isArray(conditionIds) && { conditionIds: [...conditionIds] }),
    ...(extra && { reason: phrase(item.reason, 'reason') }),
  }
}

function totals(items: CasePlanItem[], candidate: boolean) {
  let planned = 0,
    plannedCalls = 0,
    plannedRepeats = 0
  for (const item of items) {
    planned += item.count
    plannedRepeats += item.count * (item.repeats ?? 0)
    plannedCalls += item.count * (candidate && item.method === 'paired' ? 2 : 1)
  }
  plannedCalls += plannedRepeats
  if (!Number.isSafeInteger(plannedCalls)) throw new CheckIssue('预计执行总量超出可精确计数的范围。')
  return { planned, plannedCalls, plannedRepeats }
}

export function createPlan(raw: unknown, conditions?: AcceptanceCondition[]): CasePlan {
  const { rationale, items } = record(raw)
  if (!Array.isArray(items) || !items.length) throw new CheckIssue('请列出本次需要验证的任务组。')
  const groups = items.map((value, i) => group(value, i, false, conditions))
  const reserved = groups.flatMap((item) => item.reservedInputs ?? [])
  if (new Set(reserved).size !== reserved.length) throw new CheckIssue('同一份用户输入只能计入一个计划位置。')
  totals(groups, true)
  return { rationale: phrase(rationale, 'rationale'), items: groups }
}

export function appendGroup(plan: CasePlan, raw: unknown, conditions?: AcceptanceCondition[]) {
  const next = group(raw, plan.items.length, true, conditions)
  totals([...plan.items, next], true)
  plan.items.push(next)
  delete plan.stopReason
  return next
}

export function measuredAnswer(row: Comparison, side: 'original' | 'candidate', condition?: string) {
  if (!row[side] || row.error || (row.review && row.review.status !== 'accept')) return false
  const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
  if (row.kind === 'development' && !condition && verdict?.ungraded) return true
  const status = effectiveStatus(row, side, condition)
  return status === 'pass' || status === 'fail'
}

// Derive counts from the chosen version on every read. Never sum per-condition
// counts or trust an agent's claim about how many tasks it executed.
export function planGaps(plan: CasePlan, rows: Comparison[], candidate: number, space?: AcceptanceSpace) {
  const side = candidate ? 'candidate' : 'original'
  const fresh = space && independentCases(rows)
  const titles = new Map(space?.conditions.map((c) => [c.id, conditionTitle(c)]))
  const planned = new Set(plan.items.flatMap((item) => item.conditionIds ?? []))
  const conditions = new Set(
    space?.conditions.filter((c) => c.kind === 'behavior' && !planned.has(c.id)).map((c) => c.id),
  )
  const failed = new Set<string>()
  const unstable = new Set<string>()
  let repeatFailed = false
  const seen = new Set<string>()
  const executions = new Set(rows.flatMap((row) => Object.values(row.executionIds ?? {})))
  const groups = new Map(
    plan.items.map((item) => [
      item.id,
      {
        item,
        slots: new Set<number>(),
        comparisons: [] as number[],
        measuredRepeats: 0,
      },
    ]),
  )
  for (const [i, row] of rows.entries()) {
    const target = row.planId && groups.get(row.planId)
    if (!target || row.source === 'history' || row.kind !== (space ? 'validation' : 'development')) continue
    const { item, slots } = target
    const slot = row.planSample
    if (!slot || !Number.isSafeInteger(slot) || slot < 1 || slot > item.count || slots.has(slot)) continue
    if (
      !measuredAnswer(row, side) ||
      (candidate && item.method === 'paired' && !measuredAnswer(row, 'original'))
    )
      continue
    if (fresh) {
      if (!fresh.has(row) || !item.conditionIds?.length) continue
      const checked = independentRequirements(row)
      if (
        !item.conditionIds.every((id) => {
          const title = titles.get(id)
          return (
            title &&
            checked?.includes(title) &&
            measuredAnswer(row, side, title) &&
            (!candidate || item.method !== 'paired' || measuredAnswer(row, 'original', title))
          )
        })
      )
        continue
    }
    const key = caseKey(row.check.prompt, row.check.fileTask)
    if (seen.has(key)) continue
    seen.add(key)
    slots.add(slot)
    target.comparisons.push(i + 1)
    const repeats = (row.repetitions ?? []).slice(0, item.repeats ?? 0)
    const same = repeats.filter((repeat) => sameCheck(row, repeat))
    const disputed = same.length && conflicts([row, ...same])
    for (const repeat of same) {
      const id = repeat.executionIds?.[side]
      if (!id || executions.has(id) || (disputed && disputed.has(repeat)) || !measuredAnswer(repeat, side))
        continue
      if (item.conditionIds?.some((id) => !measuredAnswer(repeat, side, titles.get(id)))) continue
      executions.add(id)
      target.measuredRepeats++
      // A whole-answer failure cannot localize the fault to one
      // requirement of a combined task.
      if (effectiveStatus(repeat, side) !== 'fail') continue
      repeatFailed = true
      const verdict = candidate ? repeat.candidateVerdict : repeat.originalVerdict
      for (const condition of item.conditionIds ?? []) {
        if (effectiveStatus(repeat, side, titles.get(condition)) !== 'fail') continue
        unstable.add(condition)
        if (verdict?.findings || (item.conditionIds?.length === 1 && row.review?.covers?.length === 1))
          failed.add(condition)
      }
    }
  }
  const items = [...groups.values()].map(({ item, comparisons, measuredRepeats }) => {
    const remaining = item.count - comparisons.length
    if (remaining || measuredRepeats < item.count * (item.repeats ?? 0))
      for (const id of item.conditionIds ?? []) conditions.add(id)
    return { id: item.id, measured: comparisons.length, remaining, comparisons, measuredRepeats }
  })
  const counts = totals(plan.items, !!candidate)
  const progress = {
    ...counts,
    measured: seen.size,
    remaining: counts.planned - seen.size,
    measuredRepeats: items.reduce((n, item) => n + item.measuredRepeats, 0),
    items,
  }
  return { progress, conditions, unstable, failed, repeatFailed }
}

export function planProgress(
  plan: CasePlan,
  rows: Comparison[],
  candidate: number,
  space?: AcceptanceSpace,
): CasePlanProgress {
  return planGaps(plan, rows, candidate, space).progress
}
