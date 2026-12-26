import { isDeepStrictEqual } from 'node:util'
import type { Comparison, Run, Skill } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import { differentStart, effectiveStatus } from './assessment-score.ts'
import { initialGroup } from './case-plan.ts'
import type { EfficiencyComparison } from './decision-contract.ts'
import { componentDigest } from './components.ts'
import { digest, taskInput } from './execution.ts'
import { requirementLink, validQuote } from './protocol.ts'
import { CheckIssue } from './trials.ts'

type Basis = NonNullable<AcceptanceSpace['basis']>
type Target = NonNullable<Basis['efficiency']>[number]
export type DecisionContext = Partial<Pick<Run,
  'goal' | 'executionHistory' | 'executionEnvironment' | 'trialPlan' | 'acceptance' | 'selectedAttempt' |
  'dailyRequest' | 'trial' | 'fileTask' | 'repairTarget' | 'recommendation' | 'variant' | 'omitSkill' | 'deliveryReview'>>
const metrics = ['durationMs', 'requests'] as const

export const efficiencySchema = {
  type: 'array',
  description: '用户明确要求相对答题耗时或模型请求次数时，在开卷前登记口径。支持初始 paired 组的配对首答均值。尾部耗时、单次上限或其他统计口径填 unsupported，明确保留缺口。费用等其他未支持的指标应单独登记为未核实的用户要求。不要把偏好或题内业务指标当作效率目标。',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['metric', 'role', 'quote', 'target', 'rationale'],
    properties: {
      metric: { type: 'string', enum: metrics, description: 'durationMs 答题总耗时，requests 答题模型请求次数。' },
      role: { type: 'string', enum: ['objective', 'tradeoff'], description: 'objective 至少减少，tradeoff 最多增加。' },
      quote: { type: 'string', description: '引用用户目标中的相关原文，结合相邻文字核实否定和适用条件。' },
      target: { type: 'string', description: '从原文引用幅度和单位，例如 20%、半秒、一次。' },
      statistic: { type: 'string', enum: ['mean', 'unsupported'], description: '仅配对均值可计算。其他口径填 unsupported。' },
      includeFailures: { type: 'boolean', description: '默认包含全部可比较首答。用户明确仅比较成功任务时填 false，两侧均成功才纳入。' },
      normalized: {
        type: 'object', additionalProperties: false, required: ['value', 'unit'],
        description: '文字数值另填规范化非负十进制数和单位，例如半秒填 0.5 和 seconds，降低两成填 20 和 percent。',
        properties: {
          value: { type: 'string' }, unit: { type: 'string', enum: ['percent', 'ms', 'seconds', 'requests'] },
        },
      },
      rationale: { type: 'string', description: '核实原文上下文。说明指标、统计方式、方向、幅度、样本、分母、是否含失败和数值换算依据。' },
    },
  },
}

// Parse only a quantity supplied in a separate field. The independent
// reviewer determines the subject and meaning of the original statement.
function quantity(metric: Target['metric'], literal: string) {
  const match = /^(\d+)(?:\.(\d+))?\s*(%|毫秒|秒|次|ms|s|milliseconds?|seconds?|requests?)$/u.exec(
    literal.normalize('NFKC').toLowerCase().trim().replace(/^\./, '0.'),
  )
  if (!match) return
  const [, integer, fraction = '', unit] = match
  const percent = unit === '%'
  const requests = unit === '次' || unit === 'request' || unit === 'requests'
  if (!percent && (metric === 'requests') !== requests) return
  // Preserve exact equality at the stated boundary, including decimal
  // percentages. For example, 0.07 * 10000 rounds above 700 in binary.
  const seconds = ['秒', 's', 'second', 'seconds'].includes(unit)
  const numerator = BigInt(integer + fraction) * (seconds ? 1000n : 1n)
  const denominator = 10n ** BigInt(fraction.length) * (percent ? 100n : 1n)
  return { percent, numerator, denominator }
}

// Do not silently accept the tail of a literal, e.g. "2%" in "12%".
function completeQuantity(quote: string, literal: string) {
  const at = quote.indexOf(literal)
  return at >= 0 && !/(?:[\p{N}.\-+−]|\p{N},)$/u.test(quote.slice(0, at).normalize('NFKC').trimEnd()) &&
    !/^[a-z0-9]/iu.test(quote.slice(at + literal.length).normalize('NFKC'))
}

function interpretedQuantity(metric: Target['metric'], target: string, normalized?: Target['normalized']) {
  const parsed = quantity(metric, target)
  if (!normalized) return parsed
  const units = { percent: '%', ms: 'ms', seconds: 's', requests: 'requests' }
  if (!Object.hasOwn(units, normalized.unit) || typeof normalized.value !== 'string' ||
      !/^\d+(?:\.\d+)?$/u.test(normalized.value)) return
  const q = quantity(metric, normalized.value + units[normalized.unit])
  if (!q || (parsed && (q.percent !== parsed.percent || q.numerator * parsed.denominator !==
      parsed.numerator * q.denominator))) return
  if (!parsed && quantity(metric === 'requests' ? 'durationMs' : 'requests', target)) return
  return q
}

export function readEfficiency(goal: string, basis: Pick<Basis, 'objectives' | 'tradeoffs'>, raw: unknown) {
  if (raw === undefined) return
  if (!Array.isArray(raw)) throw new CheckIssue('请用数组列出效率目标。')
  const targets: Target[] = []
  for (const entry of raw) {
    const { metric, role, quote, target, rationale, normalized, statistic, includeFailures } = entry ?? {}
    if (!metrics.includes(metric) || targets.some(item => item.metric === metric) ||
        (role !== 'objective' && role !== 'tradeoff'))
      throw new CheckIssue('每项效率指标只能登记一个明确的目标或取舍。')
    const source = role === 'objective' ? basis.objectives : basis.tradeoffs
    if (!validQuote(goal, quote) || !source.includes(quote) ||
        typeof rationale !== 'string' || !rationale.trim())
      throw new CheckIssue('请引用用户目标或允许取舍的原文，说明上下文和统计依据。')
    if ((statistic !== undefined && !['mean', 'unsupported'].includes(statistic)) ||
        (includeFailures !== undefined && typeof includeFailures !== 'boolean'))
      throw new CheckIssue('请指定支持的均值或未支持的统计口径，并明确是否包含失败。')
    const q = typeof target === 'string' && interpretedQuantity(metric, target, normalized)
    if (typeof target !== 'string' || !target.trim() || !completeQuantity(quote, target) ||
        (statistic !== 'unsupported' && (!q ||
          (role === 'objective' && (!q.numerator || (q.percent && q.numerator > q.denominator))))))
      throw new CheckIssue('请引用原文中对应的幅度和单位。文字数值可另填 normalized。改善幅度须为正值。')
    const { requirementVersion } = requirementLink({ goal }, 'goal', quote)
    targets.push({
      metric, role, quote, target, rationale, requirementVersion,
      ...(normalized && { normalized: { value: normalized.value, unit: normalized.unit } }),
      ...(statistic && { statistic }), ...(includeFailures !== undefined && { includeFailures }),
    })
  }
  if (targets.length) return targets
}

function verifiedTargets(ctx: DecisionContext, basis: Basis) {
  if (!ctx.goal || ctx.acceptance?.status !== 'completed' || basis.purpose !== 'final' ||
      ctx.acceptance.candidate !== ctx.selectedAttempt || !Number.isSafeInteger(basis.at)) return false
  try {
    return isDeepStrictEqual(basis.efficiency, readEfficiency(ctx.goal, basis, basis.efficiency))
  } catch (error) {
    if (error instanceof CheckIssue) return false
    throw error
  }
}

// Observations cannot turn a replay, an older submission or an invocation
// on another setup into evidence for a predeclared objective.
function pairVerifier(ctx: DecisionContext, configs?: { baseline: Skill[]; candidate: Skill[] }, lockedAt?: number) {
  const history = new Map(ctx.executionHistory?.map(ticket => [ticket.id, ticket]))
  const used = new Set<string>()
  const components = configs && {
    original: digest(configs.baseline.map(componentDigest)),
    candidate: digest(configs.candidate.map(componentDigest)),
  }
  return (row: Comparison) => {
    if (!row.original || !row.candidate || differentStart(row)) return false
    if (!ctx.executionHistory) return lockedAt === undefined
    const original = history.get(row.executionIds?.original ?? '')
    const candidate = history.get(row.executionIds?.candidate ?? '')
    if (!original || !candidate || original.input !== candidate.input || original.environment !== candidate.environment)
      return false
    if (lockedAt !== undefined) {
      if (!ctx.executionEnvironment || original.environment !== ctx.executionEnvironment) return false
      if (original.input !== taskInput(row.check)) return false
    }
    for (const side of ['original', 'candidate'] as const) {
      const ticket = side === 'original' ? original : candidate
      if (ticket.side !== side || ticket.scope !== row.kind || ticket.status !== 'completed' ||
          ticket.reusedFrom || used.has(ticket.id) || ticket.answerDigest !== digest(row[side]) ||
          (ticket.receipt && !ticket.receipt.complete) ||
          (lockedAt !== undefined && (!(ticket.at >= lockedAt) || components?.[side] !== ticket.components)))
        return false
      used.add(ticket.id)
    }
    return true
  }
}

function status(target: Target, before: number, after: number, count: number): EfficiencyComparison['status'] {
  const q = interpretedQuantity(target.metric, target.target, target.normalized)
  if (!q) return 'unverified'
  if (q.percent && !before) return 'unverified'
  const difference = BigInt(after - before) * q.denominator
  const limit = q.numerator * BigInt(q.percent ? before : count)
  const ok = target.role === 'objective' ? -difference >= limit : difference <= limit
  return ok ? 'met' : 'unmet'
}

export function compareEfficiency(
  rows: Comparison[], paired: Set<Comparison>, fresh: Set<Comparison>,
  ctx: DecisionContext = {}, configs?: { baseline: Skill[]; candidate: Skill[] },
): EfficiencyComparison[] {
  const basis = ctx.acceptance?.basis
  const locked = basis?.efficiency?.length ? basis : undefined
  const groups = ctx.acceptance?.casePlan?.items.filter(item => item.method === 'paired' && initialGroup(item)) ?? []
  const planned = new Map(groups.map(item => [item.id, item.count]))
  const occupied = new Set<string>()
  const verify = pairVerifier(ctx, configs, locked?.at)
  const sample = rows.filter(row => {
    if (!locked) return !row.candidateOnly
    if (row.kind !== 'validation' || row.source === 'history' || !row.planId || !planned.has(row.planId))
      return false
    const slot = row.planSample
    if (!slot || !Number.isSafeInteger(slot) || slot < 1 || slot > planned.get(row.planId)!) return false
    // A replacement cannot discard earlier measurements on this slot.
    occupied.add(row.planId + '/' + slot)
    return true
  })
  const eligible = sample.filter(row => paired.has(row) && (!locked || fresh.has(row)) && verify(row))
  const absent = locked ? groups.reduce((n, item) => n + item.count, 0) - occupied.size : 0
  const verified = locked && verifiedTargets(ctx, locked)
  return metrics.map((metric): EfficiencyComparison => {
    const target = locked?.efficiency?.find(item => item.metric === metric)
    if (target?.statistic === 'unsupported')
      return { metric, role: target.role, scope: 'initial', status: 'unverified', pairs: 0,
        missing: sample.length + absent }
    let before = 0, after = 0, pairs = 0, excluded = 0
    for (const row of eligible) {
      if (target?.includeFailures === false &&
          (effectiveStatus(row, 'original') !== 'pass' || effectiveStatus(row, 'candidate') !== 'pass')) {
        excluded++
        continue
      }
      const a = metric === 'durationMs' ? row.original!.durationMs : row.original!.usage?.requests
      const b = metric === 'durationMs' ? row.candidate!.durationMs : row.candidate!.usage?.requests
      if (a === undefined || b === undefined || !Number.isSafeInteger(a) || !Number.isSafeInteger(b) ||
          a < 0 || b < 0) continue
      before += a
      after += b
      pairs++
    }
    const missing = absent + sample.length - pairs - excluded
    const valid = pairs && Number.isSafeInteger(before) && Number.isSafeInteger(after)
    return {
      metric, scope: locked ? 'initial' : 'all', role: target?.role ?? 'observation', pairs, missing,
      ...(target && verified && { target: target.normalized
        ? target.normalized.value + { percent: '%', ms: ' ms', seconds: ' s', requests: ' 次' }[target.normalized.unit]
        : target.target }),
      ...(target?.includeFailures !== undefined && { includeFailures: target.includeFailures }),
      status: !valid ? 'unverified' : !target ? 'observed' :
        !verified || missing ? 'unverified' : status(target, before, after, pairs),
      ...(valid && { before: before / pairs, after: after / pairs, delta: (after - before) / pairs }),
    }
  })
}
