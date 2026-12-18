import type { Comparison } from '../contract.ts'
import type { CasePlan, CasePlanItem, CasePlanProgress, PlannedConditionProgress } from './case-plan-contract.ts'
import { conditionTitle, type AcceptanceCondition, type AcceptanceSpace } from './acceptance-contract.ts'
import { independentCases, independentRequirements } from './evidence-overlap.ts'
import { repeatEvidence } from './repeat-evidence.ts'
import { differentStart, effectiveStatus } from './assessment-score.ts'
import { unassignedFailure } from './requirement-comparison.ts'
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
    ...(blind && { conditionIds: {
      type: 'array', items: text, minItems: 1, uniqueItems: true,
      description: '本组每个输入都必须独立实测的条件。缺少本组会妨碍哪些结论，就只填那些编号。',
    } }),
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
      ...(blind && { together: {
        type: 'boolean', description: '仅当必须同题验证条件之间的相互作用时设为 true。默认可以保留各项有效证据，缺项单独补测。',
      }, observeIds: {
        type: 'array', items: text, uniqueItems: true,
        description: '顺带核对的其他行为条件。其缺测不影响本组完成，实测反例仍保留。不得替代其他组的必测项。',
      } }),
      repeats: {
        type: 'integer',
        minimum: 0,
        description: '每题在锁定版本上额外独立答题的次数。若本组有 stability 条件，仅它们需要复答，否则适用于本组全部必测项。',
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
  const { category, method, count, repeats = 0, conditionIds, observeIds, reservedInputs } = item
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
  if (item.together !== undefined && (!conditions || typeof item.together !== 'boolean'))
    throw new CheckIssue('只有独立验收组可以指定布尔值 together。')
  let repeatConditionIds: string[] = []
  if (conditions) {
    if (
      !Array.isArray(conditionIds) ||
      !conditionIds.length ||
      new Set(conditionIds).size !== conditionIds.length ||
      conditionIds.some((id) => !conditions.some((c) => c.id === id && c.kind === 'behavior'))
    )
      throw new CheckIssue('请将每组独立任务关联到已登记的行为条件。')
    if (observeIds !== undefined && (
      !Array.isArray(observeIds) || new Set(observeIds).size !== observeIds.length ||
      observeIds.some(id => conditionIds.includes(id) || !conditions.some(c => c.id === id && c.kind === 'behavior'))
    )) throw new CheckIssue('observeIds 只能包含本组必测项以外的行为条件，编号不可重复。')
    repeatConditionIds = conditionIds.filter(id => conditions.some(c => c.id === id && c.verification === 'stability'))
    if (!repeats && repeatConditionIds.length)
      throw new CheckIssue('验证同题稳定性需要计划额外复答，请指定 repeats。')
  } else if (conditionIds !== undefined || observeIds !== undefined)
    throw new CheckIssue('公开试用不能指定私有验收条件。')
  return {
    id: (conditions ? 'V' : 'P') + (index + 1),
    capability: phrase(item.capability, 'capability'),
    purpose: phrase(item.purpose, 'purpose'),
    evidence: phrase(item.evidence, 'evidence'),
    method,
    category: category as CasePlanItem['category'],
    count,
    ...(repeats && { repeats }),
    ...(repeatConditionIds.length && { repeatConditionIds }),
    ...(item.together && { together: true }),
    ...(Array.isArray(reservedInputs) && reservedInputs.length && { reservedInputs: [...reservedInputs] }),
    ...(Array.isArray(conditionIds) && { conditionIds: [...conditionIds] }),
    ...(Array.isArray(observeIds) && observeIds.length && { observeIds: [...observeIds] }),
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

// A split replacement that only exercises unrelated conditions does not
// consume another stability run. Preserve the full repeat rule for old plans.
export function plannedRepeats(item: CasePlanItem | undefined, row: Comparison, space?: AcceptanceSpace) {
  if (!item?.repeats) return 0
  if (!item.repeatConditionIds || !space || !row.review?.covers) return item.repeats
  return space.conditions.some(c => item.repeatConditionIds!.includes(c.id) &&
    row.review?.covers?.includes(conditionTitle(c))) ? item.repeats : 0
}

interface Observation {
  comparison: number
  ids: string[]
  repeatIds: string[]
  repeats: number
}

function conditionProgress(item: CasePlanItem, id: string): PlannedConditionProgress {
  const required = !!item.conditionIds?.includes(id)
  const repeats = required && (!item.repeatConditionIds || item.repeatConditionIds.includes(id))
  return {
    id, required, comparisons: [], measured: 0, passed: [], failed: [], unresolved: [],
    plannedRepeats: repeats ? item.count * (item.repeats ?? 0) : 0, measuredRepeats: 0,
  }
}

function progressByCondition(item: CasePlanItem) {
  const details = new Map<string, PlannedConditionProgress>()
  for (const id of [...(item.conditionIds ?? []), ...(item.observeIds ?? [])])
    details.set(id, conditionProgress(item, id))
  return details
}

// A slot represents one planned observation per requirement. Additional
// inputs can fill holes in that slot, but cannot also pay for a second slot.
// Only a declared interaction requires all terms on the very same input.
function support(item: CasePlanItem, observations: Observation[]) {
  const required = item.conditionIds ?? []
  const joint = observations.find(o => o.ids.length === required.length)
  const contributing = joint ? [joint] : item.together ? [] : observations
  const covered = new Set(contributing.flatMap(o => o.ids))
  const missing = required.filter(id => !covered.has(id))
  return { contributing, missing, complete: !!contributing.length && !missing.length }
}

export function planGaps(plan: CasePlan, rows: Comparison[], candidate: number, space?: AcceptanceSpace) {
  const side = candidate ? 'candidate' : 'original'
  const kind = space ? 'validation' : 'development'
  const repeats = repeatEvidence(rows, side, kind, space?.conditions)
  const readings = [...repeats.values()].flat().map(r => ({
    ...r, passedFor: r.measuredFor.filter(id => !r.failedFor.includes(id) && !r.unresolvedFor.includes(id)),
  }))
  const failed = new Set(readings.flatMap(r => r.failedFor))
  const unstable = new Set(readings.flatMap(r => [...r.failedFor, ...r.unresolvedFor]))
  const repeatFailed = readings.some(r => r.status === 'fail')
  const repeatUncertain = readings.some(r => r.status === 'uncertain')
  const fresh = space && independentCases(rows)
  const titles = new Map(space?.conditions.filter(c => c.kind === 'behavior').map(c => [c.id, conditionTitle(c)]))
  const planned = new Set(plan.items.flatMap(item => item.conditionIds ?? []))
  const conditions = new Set(
    space?.conditions.filter(c => c.kind === 'behavior' && !planned.has(c.id)).map(c => c.id),
  )
  const observed = new Set<string>()
  const seen = new Set<string>()
  const groups = new Map(plan.items.map(item => [item.id, {
    item, slots: new Map<number, Observation[]>(), details: progressByCondition(item),
  }]))
  for (const [i, row] of rows.entries()) {
    if (row.kind !== kind || row.source === 'history') continue
    const key = caseKey(row.check.prompt, row.check.fileTask)
    if (row[side]) observed.add(key)
    const target = row.planId && groups.get(row.planId)
    if (!target) continue
    const { item, slots, details } = target
    const slot = row.planSample
    if (!slot || !Number.isSafeInteger(slot) || slot < 1 || slot > item.count) continue
    const paired = !!candidate && item.method === 'paired'
    const mismatch = paired && differentStart(row)
    const ids: string[] = []
    if (space) {
      const eligible = fresh?.has(row) && !seen.has(key) ? independentRequirements(row, space.conditions, side) : []
      // Record measured portions even when the whole interaction, paired side
      // or another planned condition is still missing. This does not relax
      // any of the conditions for crediting a slot below.
      for (const [id, title] of titles) {
        if (!row.review?.covers?.includes(title)) continue
        // A reviewer may discover additional observations on a reserved
        // input. Keep them without expanding the blind plan.
        const detail = details.get(id) ?? conditionProgress(item, id)
        details.set(id, detail)
        detail.comparisons.push(i + 1)
        if (!eligible?.includes(title) || !measuredAnswer(row, side, title)) {
          detail.unresolved.push(i + 1)
          continue
        }
        if (effectiveStatus(row, side, title) === 'pass') detail.passed.push(i + 1)
        else if (unassignedFailure(row, side)) detail.unresolved.push(i + 1)
        else detail.failed.push(i + 1)
        if (!detail.required) detail.measured++
        else if (!paired || (!mismatch && measuredAnswer(row, 'original', title))) ids.push(id)
      }
      if (!ids.length) continue
    } else if (mismatch || seen.has(key) || !measuredAnswer(row, side) || (paired && !measuredAnswer(row, 'original'))) continue
    seen.add(key)
    const repeatIds = ids.filter(id => !item.repeatConditionIds || item.repeatConditionIds.includes(id))
    const valid = repeats.get(row)?.filter(r =>
      (r.status === 'pass' || r.status === 'fail') && repeatIds.every(id => r.measuredFor.includes(id)),
    )
    const entries = slots.get(slot) ?? []
    entries.push({ comparison: i + 1, ids, repeatIds, repeats: Math.min(item.repeats ?? 0, valid?.length ?? 0) })
    slots.set(slot, entries)
  }
  const samples = new Map<string, Map<number, ReturnType<typeof support>>>()
  const items = [...groups.values()].map(({ item, slots, details }) => {
    const bySlot = new Map<number, ReturnType<typeof support>>()
    samples.set(item.id, bySlot)
    const missing = new Set<string>()
    let measured = 0
    let measuredRepeats = 0
    const comparisons: number[] = []
    for (const [slot, observations] of slots) {
      const result = support(item, observations)
      bySlot.set(slot, result)
      for (const id of result.missing) missing.add(id)
      if (result.complete) {
        measured++
        comparisons.push(...result.contributing.map(o => o.comparison))
      }
      // Extra answers on one input never substitute for another input.
      // A split obligation requires repeats only for inputs contributing
      // the stability checks. Old plans still require every contribution.
      const counts = result.contributing.filter(o => !item.repeatConditionIds || o.repeatIds.length).map(o => o.repeats)
      if (counts.length) measuredRepeats += Math.min(...counts)
      for (const [id, detail] of details) {
        if (!detail.required || !result.contributing.some(o => o.ids.includes(id))) continue
        detail.measured++
        const perInput = result.contributing.filter(o => o.repeatIds.includes(id)).map(o => {
          if (!item.repeatConditionIds || item.together) return o.repeats
          // One uncertain verdict can leave the overall repeat unresolved
          // while other stability checks have an explicit measured outcome.
          const readings = repeats.get(rows[o.comparison - 1]) ?? []
          return Math.min(item.repeats ?? 0, readings.filter(r => r.measuredFor.includes(id)).length)
        })
        if (!perInput.length) continue
        const credited = Math.min(...perInput)
        detail.measuredRepeats += credited
        if (credited < (item.repeats ?? 0)) missing.add(id)
      }
    }
    if (slots.size < item.count) for (const id of item.conditionIds ?? []) missing.add(id)
    for (const id of missing) conditions.add(id)
    return {
      id: item.id, measured, remaining: item.count - measured, comparisons, measuredRepeats,
      ...(details.size && { conditions: [...details.values()] }),
      ...(missing.size && { missingConditionIds: [...missing] }),
    }
  })
  const counts = totals(plan.items, !!candidate)
  const measured = items.reduce((n, item) => n + item.measured, 0)
  const progress = {
    ...counts, measured, remaining: counts.planned - measured,
    ...(readings.length && { readings }),
    observedInputs: observed.size,
    observedRepeats: readings.length,
    passedRepeats: readings.filter(r => r.status === 'pass').length,
    failedRepeats: readings.filter(r => r.status === 'fail').length,
    uncertainRepeats: readings.filter(r => r.status === 'uncertain').length,
    invalidRepeats: readings.filter(r => r.status === 'invalid').length,
    measuredRepeats: items.reduce((n, item) => n + item.measuredRepeats, 0),
    items,
  }
  return { progress, conditions, unstable, failed, repeatFailed, repeatUncertain, readings, samples }
}

export function planProgress(
  plan: CasePlan,
  rows: Comparison[],
  candidate: number,
  space?: AcceptanceSpace,
): CasePlanProgress {
  return planGaps(plan, rows, candidate, space).progress
}
