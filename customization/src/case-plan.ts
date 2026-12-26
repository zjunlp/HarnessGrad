import { isDeepStrictEqual } from 'node:util'
import type { Comparison } from '../contract.ts'
import type { CasePlan, CasePlanItem, CasePlanProgress, PlannedConditionProgress } from './case-plan-contract.ts'
import { conditionTitle, type AcceptanceCondition, type AcceptanceSpace } from './acceptance-contract.ts'
import { independentCases, independentRequirements } from './evidence-overlap.ts'
import { repeatEvidence } from './repeat-evidence.ts'
import { differentStart, effectiveStatus } from './assessment-score.ts'
import { unassignedFailure } from './requirement-comparison.ts'
import { caseKey } from './records.ts'
import { evaluateObligations, obligationsSchema, requirementsForTests } from './case-obligations.ts'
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
    required: Object.keys(required).filter(key => !['capability', 'category', 'evidence'].includes(key)),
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
        type: 'boolean', description: '本实验需要同一输入同时核对各项时填 true。仅约束实验方法，不增加验收要求。',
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
export function adjustmentSchema(blind: boolean) {
  const { reason: _, ...properties } = groupSchema(blind, true).properties
  return {
    type: 'object', additionalProperties: false,
    required: ['planId', 'reason', 'impact'],
    properties: {
      planId: { ...text, description: '需要调整的工作组编号。已开始的样本、用户约定和正式统计范围保留。' },
      reason: { ...text, description: '说明调整未开始任务的依据。' },
      impact: { ...text, description: '说明变更对覆盖范围与结论的影响。' },
      item: {
        type: 'object', additionalProperties: false, properties,
        required: ['purpose', 'method', 'count', ...(blind ? ['conditionIds'] : [])],
        description: '替换未开始部分的新组，系统分配新编号。省略表示停止该组未开始的工作。',
      },
    },
  }
}
export function planSchema(blind: boolean) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['items'],
    properties: {
      obligations: obligationsSchema(blind),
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
  planVersion: number,
  conditions?: AcceptanceCondition[],
): CasePlanItem {
  const item = record(raw)
  const extra = planVersion > 1
  const { category, method, count, repeats = 0, conditionIds, observeIds, reservedInputs } = item
  if ((category !== undefined && !categories.some((c) => c === category)) || (method !== 'paired' && method !== 'selected'))
    throw new CheckIssue('请指定评测类别和执行方式。')
  if ('committed' in item || 'commitmentQuote' in item || 'obligations' in item)
    throw new CheckIssue('实验组不接受 committed 或 commitmentQuote。用户指定的检查范围只在首次 plan.obligations 登记。')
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
  } else if (conditionIds !== undefined || observeIds !== undefined)
    throw new CheckIssue('公开试用不能指定私有验收条件。')
  return {
    id: (conditions ? 'V' : 'P') + (index + 1),
    planVersion,
    capability: item.capability === undefined ? '' : phrase(item.capability, 'capability'),
    purpose: phrase(item.purpose, 'purpose'),
    evidence: item.evidence === undefined ? '' : phrase(item.evidence, 'evidence'),
    method,
    ...(category !== undefined && { category: category as CasePlanItem['category'] }),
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

export function createPlan(raw: unknown, conditions?: AcceptanceCondition[], goal?: string, reservedCount?: number): CasePlan {
  const { rationale, items, obligations } = record(raw)
  if (!Array.isArray(items) || !items.length) throw new CheckIssue('请列出本次需要验证的任务组。')
  const groups = items.map((value, i) => group(value, i, 1, conditions))
  const reserved = groups.flatMap((item) => item.reservedInputs ?? [])
  if (new Set(reserved).size !== reserved.length) throw new CheckIssue('同一份用户输入只能计入一个计划位置。')
  totals(groups, true)
  return {
    version: 1, rationale: rationale === undefined ? '' : phrase(rationale, 'rationale'), items: groups,
    obligations: {
      tests: requirementsForTests(obligations, goal, conditions, groups),
      reservedInputs: reservedCount === undefined ? reserved : Array.from({ length: reservedCount }, (_, i) => i + 1),
    },
  }
}

export function initialGroup(item: CasePlanItem) {
  return item.planVersion === undefined ? !item.reason : item.planVersion === 1
}

// Preserve the interpretation of legacy receipts created before test obligations
// were separated from work groups. Modern plans without explicit obligations or
// commitmentQuote are optional agent work plans, never hard user constraints.
function legacyMinimum(item: CasePlanItem, modern: boolean) {
  if (item.committed === false) return { fixed: 0, count: 0, repeats: 0 }
  if (item.commitmentQuote)
    return { fixed: item.count, count: item.count, repeats: item.repeats ?? 0 }
  if (item.committed === true) {
    const fixed = item.reservedInputs?.length ?? 0
    return { fixed, count: fixed || 1, repeats: item.repeatConditionIds?.length ? 1 : 0 }
  }
  if (modern) return { fixed: 0, count: 0, repeats: 0 }
  return { fixed: item.count, count: item.count, repeats: item.repeats ?? 0 }
}

// Compare the original request on retries even after a working group changed.
export function initialItems(plan: CasePlan) {
  return plan.items.filter(initialGroup).map(item =>
    plan.revisions?.find(revision => revision.before.id === item.id)?.before ?? item)
}

export function sameGroup(previous: CasePlanItem, next: CasePlanItem) {
  const { id: _id, planVersion: _version, committed: _commitment, ...a } = previous
  const { id: _nextId, planVersion: _nextVersion, committed: _nextCommitment, ...b } = next
  return isDeepStrictEqual(a, b)
}

export function appendGroup(plan: CasePlan, raw: unknown, conditions?: AcceptanceCondition[]) {
  const version = (plan.version ?? 1) + 1
  const next = group(raw, plan.items.length, version, conditions)
  totals([...plan.items, next], true)
  plan.items.push(next)
  plan.version = version
  delete plan.stopReason
  return next
}

// A revision only retires unused positions. Keep the old group in place for
// every task, proof, and measurement referencing its ID. Replacement work gets
// an entirely new ID and can never enter the initial statistical population.
export function adjustGroup(
  current: CasePlan, raw: unknown,
  tasks: { planId?: string; planSample?: number }[],
  space?: AcceptanceSpace,
) {
  const { planId, item, reason: why, impact: effect } = record(raw)
  const reason = phrase(why, 'reason')
  const impact = phrase(effect, 'impact')
  const previous = current.items.find(entry => entry.id === planId)
  if (!previous) throw new CheckIssue('请用 planId 指定要调整的组。')
  const prior = current.revisions?.find(revision => revision.before.id === previous.id)
  const replacement = item === undefined ? undefined : { ...record(item), reason }
  if (prior) {
    const existing = current.items.find(entry => entry.id === prior.replacementId)
    const proposed = replacement && group(replacement, 0, prior.version, space?.conditions)
    if (reason === prior.reason && impact === prior.impact &&
        (existing && proposed ? sameGroup(existing, proposed) : !existing && !proposed))
      return { plan: current, added: existing }
    throw new CheckIssue('本组已有调整记录，请使用新的组编号。')
  }
  const minimum = current.obligations
    ? { count: previous.reservedInputs?.length ?? 0 }
    : legacyMinimum(previous, current.version !== undefined)
  if (minimum.count >= previous.count || current.obligations?.tests.some(t => t.planIds?.includes(previous.id)) ||
      (initialGroup(previous) && previous.method === 'paired' && space?.basis?.efficiency?.length))
    throw new CheckIssue('不能缩减已承诺的样本、必检组或初始效率对照。可用 addition 补充其他测量。')
  const retained = tasks.reduce((used, task) =>
    task.planId === previous.id ? Math.max(used, task.planSample ?? previous.count) : used, minimum.count)
  if (retained >= previous.count) throw new CheckIssue('已登记的任务及实测不可替换，请用 addition 补充。')
  const next: CasePlan = {
    ...current,
    items: current.items.map(entry => entry === previous ? { ...entry, count: retained } : entry),
  }
  const added = replacement && appendGroup(next, replacement, space?.conditions)
  const version = next.version = (current.version ?? 1) + 1
  next.revisions = [...(current.revisions ?? []), {
    version, before: structuredClone(previous), reason, impact, ...(added && { replacementId: added.id }),
  }]
  delete next.progress
  return { plan: next, added }
}

export function measuredAnswer(row: Comparison, side: 'original' | 'candidate', condition?: string) {
  if (!row[side] || row.error || (row.review && row.review.status !== 'accept')) return false
  const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
  if (row.kind === 'development' && !condition && verdict?.ungraded) return true
  const status = effectiveStatus(row, side, condition)
  // A reviewed task with an unlocated failure still ran. The planner may
  // count the execution, but the condition below must remain unresolved.
  if (condition && status === 'uncertain' && unassignedFailure(row, side, condition) &&
      effectiveStatus(row, side) === 'fail') return true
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
  const planned = new Set(plan.items.flatMap(item => item.count ? item.conditionIds ?? [] : []))
  const conditions = new Set(
    space?.conditions.filter(c => c.kind === 'behavior' && !planned.has(c.id)).map(c => c.id),
  )
  const { results, missingReserved, ids: committedConditions } = evaluateObligations(
    plan, rows, side, space?.conditions, fresh, repeats,
  )
  if (!plan.obligations && plan.version === undefined)
    for (const id of conditions) committedConditions.add(id)
  // Disjoint input quotas add up. Totals, shared quotas, reserved inputs
  // and behavioral claims can overlap and give only a lower bound.
  let committedRemaining = missingReserved.length
  let committedRepeatsRemaining = 0
  let distinct = 0, distinctRepeats = 0
  for (const result of results) {
    if ('obligation' in result && result.obligation && !plan.obligations?.tests[result.obligation - 1]?.shareInputs) {
      distinct += result.remaining
      distinctRepeats += result.missingRepeats
    }
    committedRemaining = Math.max(committedRemaining, result.remaining)
    committedRepeatsRemaining = Math.max(committedRepeatsRemaining, result.missingRepeats)
  }
  committedRemaining = Math.max(committedRemaining, distinct)
  committedRepeatsRemaining = Math.max(committedRepeatsRemaining, distinctRepeats)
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
        else if (unassignedFailure(row, side, title)) detail.unresolved.push(i + 1)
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
    const minimum = plan.obligations
      ? { fixed: 0, count: 0, repeats: 0 }
      : legacyMinimum(item, plan.version !== undefined)
    let fixedMeasured = 0
    let fixedRepeats = 0
    let witnessRepeats = 0
    let fixedStarted = 0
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
      const creditedRepeats = counts.length ? Math.min(...counts) : 0
      measuredRepeats += creditedRepeats
      const fixed = slot <= minimum.fixed
      if (fixed) {
        fixedStarted++
        if (result.complete) fixedMeasured++
        for (const id of result.missing) committedConditions.add(id)
        fixedRepeats += Math.min(creditedRepeats, minimum.repeats)
      }
      if (result.complete) witnessRepeats = Math.max(witnessRepeats, creditedRepeats)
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
        if (fixed && credited < minimum.repeats) committedConditions.add(id)
      }
    }
    if (slots.size < item.count) for (const id of item.conditionIds ?? []) missing.add(id)
    for (const id of missing) conditions.add(id)
    if (minimum.fixed) {
      if (fixedStarted < minimum.fixed) for (const id of item.conditionIds ?? []) committedConditions.add(id)
      committedRemaining += minimum.fixed - fixedMeasured
      committedRepeatsRemaining += minimum.fixed * minimum.repeats - fixedRepeats
    } else if (minimum.count) {
      if (!measured) {
        committedRemaining++
        for (const id of item.conditionIds ?? []) committedConditions.add(id)
      }
      if (witnessRepeats < minimum.repeats) {
        committedRepeatsRemaining++
        for (const id of item.repeatConditionIds ?? []) committedConditions.add(id)
      }
    }
    return {
      id: item.id, measured, remaining: item.count - measured, comparisons, measuredRepeats,
      ...(details.size && { conditions: [...details.values()] }),
      ...(missing.size && { missingConditionIds: [...missing] }),
    }
  })
  const counts = totals(plan.items, !!candidate)
  const measured = items.reduce((n, item) => n + item.measured, 0)
  const obligations = { results, missingReserved }
  const progress = {
    ...((results.length || plan.obligations?.reservedInputs.length) && { obligations }),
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
  const advisoryGaps: string[] = []
  const optionalRemaining = Math.max(0, progress.remaining - committedRemaining)
  const optionalRepeatsRemaining = Math.max(0, progress.plannedRepeats - progress.measuredRepeats - committedRepeatsRemaining)
  if (optionalRemaining > 0) {
    advisoryGaps.push(`自拟实验计划尚有 ${optionalRemaining} 个可选样本未完成（仅作进度提示，不作为硬性阻塞）。`)
  }
  if (optionalRepeatsRemaining > 0) {
    advisoryGaps.push(`自拟实验计划尚有 ${optionalRepeatsRemaining} 次可选复答未完成（仅作进度提示，不作为硬性阻塞）。`)
  }
  return {
    progress, conditions, committedConditions, committedRemaining, committedRepeatsRemaining,
    advisoryGaps, obligations, unstable, failed, repeatFailed, repeatUncertain, readings, samples,
  }
}

export function planProgress(
  plan: CasePlan,
  rows: Comparison[],
  candidate: number,
  space?: AcceptanceSpace,
): CasePlanProgress {
  return planGaps(plan, rows, candidate, space).progress
}
