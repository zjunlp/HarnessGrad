import { isDeepStrictEqual } from 'node:util'
import type { Comparison } from '../contract.ts'
import { conditionTitle, type AcceptanceCondition } from './acceptance-contract.ts'
import type { CasePlan, CasePlanItem, MeasurementObligation, RepeatReading } from './case-plan-contract.ts'
import { effectiveStatus, invalidFor } from './assessment-score.ts'
import { independentMeasurements } from './evidence-overlap.ts'
import { caseKey } from './records.ts'
import { authoritySchema, extractPassage, requirementLink } from './protocol.ts'
import { isUserRequirementGrounded } from './acceptance/requirements/register.ts'
import { CheckIssue } from './trials.ts'

export function obligationsSchema(blind: boolean) {
  return {
    type: 'array', minItems: 1, uniqueItems: true,
    description: '只登记用户明确指定的测试数量或必检场景。用 quote 说明用户约定（可选附 goal 行号 lines），与自拟的分组、数量和方法无关。没有明确约定请省略。',
    items: {
      type: 'object', required: ['count'], additionalProperties: false,
      properties: {
        quote: { type: 'string', minLength: 1, description: '用户规定测试范围的条款说明或原文。' },
        lines: { ...authoritySchema, description: '可选，goal 内规定测试范围的行号范围。' },
        count: { type: 'integer', minimum: 1, description: '用户要求的不同输入数，单个必检场景为 1。' },
        repeats: { type: 'integer', minimum: 0, description: '仅用户明确规定每个输入的额外复答次数时填写。' },
        planIds: {
          type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', minLength: 1 },
          description: '按组限定用户指定的输入范围。多条互斥配额分别绑定不同的初始组号，如' +
            (blind ? ' V1、V2。' : ' P1、P2。') + '仅规定总量时可省略。',
        },
        shareInputs: {
          type: 'boolean',
          description: '仅当此项允许和其他配额共享输入时填 true，如总量包含各分类。默认各项使用不同输入。',
        },
        ...(blind && { conditionIds: {
          type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', minLength: 1 },
          description: '仅限特定场景时，填写这个输入须同时实测的行为条件。用户只规定总数时省略。',
        } }),
      },
    },
  }
}

// The reviewer interprets the request. Retain the requirement link and
// document revision without rejecting on line-number formatting (Plan §3.1).
export function requirementsForTests(
  raw: unknown, goal?: string, conditions?: AcceptanceCondition[], groups: CasePlanItem[] = [],
): MeasurementObligation[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || !raw.length || !goal) throw new CheckIssue('请在 obligations 说明用户指定的检查范围。')
  const result: MeasurementObligation[] = []
  for (const entry of raw) {
    const scope = entry?.lines !== undefined ? extractPassage(goal, entry.lines) : undefined
    const quote = typeof entry?.quote === 'string' && entry.quote.trim() ? entry.quote.trim() : scope?.quote
    if (!quote) throw new CheckIssue('请在 obligations 提供 quote 或有效的 lines 指定用户的测试范围约定。')
    if (!scope && !isUserRequirementGrounded(goal, quote))
      throw new CheckIssue('obligations 只能登记用户目标中明确约定的测试数量或必检场景，不能将自拟计划转为硬性约束。')
    const first = scope?.first
    const last = scope?.last
    const { count, repeats = 0, conditionIds, planIds, shareInputs } = entry
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(repeats) || repeats < 0 ||
        !Number.isSafeInteger(count * (1 + repeats)))
      throw new CheckIssue('用户约定的 count 须为正整数，repeats 为非负整数，执行总量应可精确计数。')
    if (conditionIds !== undefined &&
        (!conditions || !Array.isArray(conditionIds) || !conditionIds.length ||
          new Set(conditionIds).size !== conditionIds.length ||
          conditionIds.some(id => !conditions.some(c => c.kind === 'behavior' && c.id === id))))
      throw new CheckIssue('obligations.conditionIds 只能选已登记的独立验收行为条件。')
    const ids: string[] | undefined = conditionIds && [...conditionIds].sort()
    if (shareInputs !== undefined && typeof shareInputs !== 'boolean')
      throw new CheckIssue('obligations.shareInputs 必须是布尔值。')
    if (planIds !== undefined && (!Array.isArray(planIds) || !planIds.length ||
        new Set(planIds).size !== planIds.length || planIds.some(id => {
          const group = groups.find(g => g.id === id)
          return !group || ids?.some(c => !group.conditionIds?.includes(c) && !group.observeIds?.includes(c))
        })))
      throw new CheckIssue('obligations.planIds 只能引用覆盖相应条件的初始组号，不能重复。')
    const scopeIds: string[] | undefined = planIds && [...planIds].sort()
    if (scopeIds && groups.reduce((n, group) => n + (scopeIds.includes(group.id) ? group.count : 0), 0) < count)
      throw new CheckIssue('obligations.planIds 绑定的初始组没有足够位置，请按用户指定的 count 预留输入。')
    if (!shareInputs && result.some(test => !test.shareInputs &&
        (!scopeIds || !test.planIds || test.planIds.some(id => scopeIds.includes(id)))))
      throw new CheckIssue('不同输入配额须用 planIds 绑定互不重叠的组。只有允许复用输入的约定可填 shareInputs=true。')
    const link = requirementLink({ goal }, 'goal', quote)
    if (result.some(test => test.requirementId === link.requirementId &&
        isDeepStrictEqual(test.conditionIds, ids) && isDeepStrictEqual(test.planIds, scopeIds)))
      throw new CheckIssue('同一约定和检查范围只需登记一次。')
    result.push({
      ...link, quote,
      ...(first !== undefined && last !== undefined && { first, last }),
      count, repeats,
      ...(ids && { conditionIds: ids }),
      ...(scopeIds && { planIds: scopeIds }), ...(shareInputs && { shareInputs: true }),
    })
  }
  if (!Number.isSafeInteger(result.reduce((n, t) => t.shareInputs ? n : n + t.count * (1 + t.repeats), 0)))
    throw new CheckIssue('不同输入配额的执行总量应可精确计数。')
  return result
}

// Only an explicitly exploratory experiment outside the user's requirements
// is advisory. An unrelated user quota must not turn it into a required test.
export function advisoryExperiment(row: Comparison, plan?: CasePlan, conditions?: AcceptanceCondition[]) {
  if (row.source !== 'agent' || row.reservedIndex || row.check.inputSource === 'user') return false
  const item = plan?.items.find(i => i.id === row.planId)
  if (!item) return false
  const optionalExploratory =
    item.category === 'exploratory' &&
    (item.committed === false ||
      (Boolean(plan?.obligations) && !plan!.obligations!.tests.some(t => t.planIds?.includes(item.id))))
  if (!optionalExploratory || item.conditionIds?.length || row.check.protocol?.requirements.length) return false
  const covered = new Set([...(row.review?.covers ?? []), ...(row.check.requirements ?? []),
    ...(row.check.scoring?.criteria.map(c => c.requirement) ?? [])])
  return !conditions?.some(c => covered.has(conditionTitle(c)) || covered.has(c.requirement))
}

type Side = 'original' | 'candidate'

// An unrestricted total can use any relevant experiment. A user stratum
// only admits distinct inputs from the groups bound before measurement.
export function evaluateObligations(
  plan: CasePlan, rows: Comparison[], side: Side, conditions: AcceptanceCondition[] | undefined,
  fresh: Set<Comparison> | undefined, readings: Map<Comparison, RepeatReading[]>,
) {
  const required = plan.obligations
  const ids = new Set<string>()
  const claims = (conditions ?? []).filter(c =>
    c.kind === 'behavior' && (c.sameInputAs?.length || c.verification === 'stability'))
  const tests = [
    ...(required?.tests ?? []),
    ...claims.map(c => ({
      claim: c.id, conditionIds: [c.id, ...(c.sameInputAs ?? [])], count: 1,
      repeats: c.verification === 'stability' ? 1 : 0,
    })),
  ]
  const reserved = new Set(required?.reservedInputs)
  if (!tests.length && !reserved.size) return { results: [], missingReserved: [], ids }
  const eligible = new Map<string, { index: number; row: Comparison; ids: Set<string> }>()
  const kind = conditions ? 'validation' : 'development'
  for (const [i, row] of rows.entries()) {
    if (row.kind !== kind || row.error || !row[side] || invalidFor(row)) continue
    const status = effectiveStatus(row, side)
    const measured = status === 'pass' || status === 'fail'
    // A known user input still needs a real answer when used as a regression.
    // Regression evidence cannot support any independent or stability claim.
    if (measured && row.reservedIndex && row.source !== 'agent' &&
        (!row.review || ['accept', 'overlap'].includes(row.review.status))) reserved.delete(row.reservedIndex)
    if (!tests.length || row.source === 'history' || (row.review && row.review.status !== 'accept') ||
        (fresh && !fresh.has(row)) || advisoryExperiment(row, plan, conditions)) continue
    const key = caseKey(row.check.prompt, row.check.fileTask)
    if (eligible.has(key)) continue
    const coverage = conditions && independentMeasurements(row, conditions, side)
    const measuredIds = new Set(conditions?.filter(c => c.kind === 'behavior' &&
      coverage?.includes(conditionTitle(c))).map(c => c.id))
    // Counting independent inputs requires at least one independently measured
    // behavior. An accepted task can still have no usable condition evidence.
    if (conditions ? measuredIds.size > 0 : measured) eligible.set(key, { index: i + 1, row, ids: measuredIds })
  }
  const assigned = new Set<Comparison>()
  const results = tests.map((test, i) => {
    const witnesses = []
    for (const { row, ids, index } of eligible.values()) {
      if (!('claim' in test)) {
        if (!test.shareInputs && assigned.has(row)) continue
        if (test.planIds && (!row.planId || !test.planIds.includes(row.planId))) continue
      }
      if (test.conditionIds
        ? !test.conditionIds.every(id => ids.has(id))
        : !['pass', 'fail'].includes(effectiveStatus(row, side) ?? '')) continue
      const repeats = readings.get(row)?.filter(r =>
        (r.status === 'pass' || r.status === 'fail') &&
        (!test.conditionIds || test.conditionIds.every(id => r.measuredFor.includes(id)))) ?? []
      witnesses.push({ comparison: index, repeats: repeats.map(r => r.repeat) })
      if (!('claim' in test) && !test.shareInputs) assigned.add(row)
    }
    const remaining = Math.max(0, test.count - witnesses.length)
    // Any qualifying input can supply the repeated witness. Never average
    // extra repetitions on one input into another input's shortfall.
    const credited = witnesses.map(w => Math.min(test.repeats, w.repeats.length))
      .sort((a, b) => b - a).slice(0, test.count).reduce((a, b) => a + b, 0)
    const missingRepeats = test.count * test.repeats - credited
    const claim = 'claim' in test ? test.claim : undefined
    if (remaining || missingRepeats) {
      if (claim) ids.add(claim)
      else for (const id of test.conditionIds ?? []) ids.add(id)
    }
    return {
      ...(claim ? { claim } : { obligation: i + 1 }), witnesses, remaining, missingRepeats,
    }
  })
  return { results, missingReserved: [...reserved], ids }
}
