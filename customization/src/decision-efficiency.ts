import { isDeepStrictEqual } from 'node:util'
import type { Comparison, Run, Skill } from '../contract.ts'
import { differentStart, isUngradedTrial } from './assessment-score.ts'
import { quotedRequirement, sampleFields, sampleScope, samplesFor, submission, ticketIndex, type SampleScope } from './case-obligations.ts'
import { statusForReview } from './field/disputes.ts'
import type { EfficiencyComparison } from './decision-contract.ts'
import { deployedComponentDigest } from './components.ts'
import { digest } from './execution.ts'
import { developmentObligations } from './public-cases.ts'
import { CheckIssue } from './trials.ts'

export interface EfficiencyTarget extends SampleScope {
  metric: 'durationMs' | 'requests'
  role: 'objective' | 'tradeoff'
  quote: string
  messageId?: string
  comparison: 'selected' | 'paired'
  side?: 'selected' | 'original' | 'candidate'
  rationale: string
  normalized?: { value: string; unit: 'percent' | 'ms' | 'seconds' | 'requests' }
  statistic: 'mean' | 'each' | 'percentile' | 'unsupported'
  window?: 'answer' | 'unknown'
  percentile?: number
  includeFailures?: boolean
  count?: number
  requirementVersion: string
  requirementId: string
}
type Target = EfficiencyTarget
export type DecisionContext = Partial<Omit<Run, 'id'>>
const metrics = ['durationMs', 'requests'] as const

const statistics = ['mean', 'each', 'percentile', 'unsupported'] as const
const units = { percent: '%', ms: ' ms', seconds: ' s', requests: ' 次' }

export const efficiencySchema = {
  type: 'array',
  description: '按用户原话登记答题效率要求，核对适用范围与质量前提。程序只计算明确填写的口径。偏好不作门槛。费用等其他指标单列并说明实测与未知。',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['metric', 'role', 'quote', 'comparison', 'statistic', 'rationale', 'scope', 'unit'],
    properties: {
      metric: { type: 'string', enum: metrics, description: 'durationMs 答题总耗时，requests 答题模型请求次数。' },
      role: { type: 'string', enum: ['objective', 'tradeoff'], description: 'objective 要求达标，tradeoff 允许取舍。相对目标分别表示至少减少、最多增加。' },
      ...sampleFields,
      count: { type: 'integer', minimum: 1, description: '明确要求测量的不同输入数。相同原文已约定数量时可省略。' },
      side: { type: 'string', enum: ['selected', 'original', 'candidate'], description: '单侧绝对要求的受测版本。' },
      window: { type: 'string', enum: ['answer', 'unknown'], description: 'answer 为整次答题（准备、模型、工具和收卷），不含判分。计时范围不清填 unknown。' },
      comparison: { type: 'string', enum: ['selected', 'paired'], description: 'selected 核实受测版上限。paired 对比两版同题表现，缺少可比对照时保留缺口。' },
      statistic: { type: 'string', enum: statistics, description: '不同输入首答均值 mean、首答分位数 percentile（向上取整排名），或逐次 each（含同题复答）。其他起止点、样本或算法用 unsupported，不以均值代替。' },
      percentile: { type: 'number', exclusiveMinimum: 0, maximum: 100, description: '仅 percentile 提供，例如 P95 填 95。' },
      includeFailures: { type: 'boolean', description: '计入未通过的答卷时填 true，口径不明省略。用户明确仅计成功任务时填 false，对照须两侧均成功。' },
      normalized: {
        type: 'object', additionalProperties: false, required: ['value', 'unit'],
        description: '除 unsupported 外均须填写核实后的非负十进制数和单位，例如半秒填 0.5 和 seconds，降低两成填 20 和 percent。仅 paired 允许百分比。',
        properties: {
          value: { type: 'string' }, unit: { type: 'string', enum: Object.keys(units) },
        },
      },
      rationale: { type: 'string', description: '说明对象、起止点、统计口径、单位换算、方向、样本和质量前提。不能确定时标明疑问。' },
    },
  },
}

// Arithmetic consumes the declared decimal and unit only. Never infer a
// threshold, a denominator or the user's intent from prose.
function quantity(normalized: Target['normalized']) {
  if (!normalized || typeof normalized.value !== 'string' || typeof normalized.unit !== 'string' ||
      !/^\d+(?:\.\d+)?$/u.test(normalized.value) || !Object.hasOwn(units, normalized.unit)) return
  const [integer, fraction = ''] = normalized.value.split('.')
  const percent = normalized.unit === 'percent'
  const numerator = BigInt(integer + fraction) * (normalized.unit === 'seconds' ? 1000n : 1n)
  const denominator = 10n ** BigInt(fraction.length) * (percent ? 100n : 1n)
  return { percent, numerator, denominator }
}

export function readEfficiency(run: Run, raw: unknown): EfficiencyTarget[] | undefined {
  if (raw === undefined) return
  if (!Array.isArray(raw)) throw new CheckIssue('请用数组列出效率目标。')
  const targets: Target[] = []
  for (const entry of raw) {
    const { metric, role, comparison, rationale, normalized, statistic, percentile, includeFailures } = entry ?? {}
    if (!metrics.includes(metric) || !['objective', 'tradeoff'].includes(role) ||
        !['selected', 'paired'].includes(comparison))
      throw new CheckIssue('请明确效率指标、目标或取舍，以及受测版上限或相对比较。')
    const { count, window, side } = entry
    if (typeof rationale !== 'string' || !rationale.trim() ||
        (count !== undefined && (!Number.isSafeInteger(count) || count < 1)) ||
        (window !== undefined && window !== 'answer' && window !== 'unknown') ||
        (side !== undefined && (comparison === 'paired' || !['selected', 'candidate', 'original'].includes(side))))
      throw new CheckIssue('请说明样本、测试对象、计量区间和质量前提。')
    if (!statistics.includes(statistic) || (includeFailures !== undefined && typeof includeFailures !== 'boolean') ||
        (statistic === 'percentile' ? !Number.isFinite(percentile) || percentile <= 0 || percentile > 100
          : percentile !== undefined))
      throw new CheckIssue('请明确统计口径。仅使用分位数时指定大于 0 且不超过 100 的百分位。')
    if (normalized !== undefined || statistic !== 'unsupported') {
      const q = quantity(normalized)
      if (!q || (q.percent ? comparison !== 'paired' : (metric === 'requests') !== (normalized.unit === 'requests')) ||
          (comparison === 'paired' && role === 'objective' &&
            (!q.numerator || (q.percent && q.numerator > q.denominator))))
        throw new CheckIssue('请用 normalized 指定幅度和相符的单位。单侧上限用绝对量，相对改善须为正值。')
    }
    const target: Target = {
      ...quotedRequirement(run, entry), ...sampleScope(run, entry),
      metric, role, comparison, statistic, rationale,
      ...(count && { count }), ...(window && { window }), ...(side && { side }),
      ...(normalized && { normalized: { value: normalized.value, unit: normalized.unit } }),
      ...(percentile !== undefined && { percentile }), ...(includeFailures !== undefined && { includeFailures }),
    }
    if (!targets.some(other => isDeepStrictEqual(other, target))) targets.push(target)
  }
  if (targets.length) return targets
}

type Side = 'original' | 'candidate'
type Reading = { before: number; after: number }

// Preserve decimal equality at the declared boundary. A percentage of a
// mean compares the two totals, not the mean of per-answer percentages.
function meets(target: Target, { before, after }: Reading, count = 1) {
  const q = quantity(target.normalized)
  if (!q || (q.percent && !before)) return
  const difference = BigInt(after - before) * q.denominator
  const limit = q.numerator * BigInt(q.percent ? before : count)
  return target.comparison === 'selected' || target.role === 'tradeoff' ? difference <= limit : -difference >= limit
}

function summarize(result: EfficiencyComparison, sample: Reading[], target?: Target) {
  if (!sample.length || result.statistic === 'unsupported') return
  const selected = result.comparison === 'selected'
  if (result.statistic === 'each' && target) {
    const outcomes = sample.map(item => meets(target, item))
    result.violations = outcomes.filter(ok => ok === false).length
    if (selected) result.selected = sample.reduce((highest, item) => Math.max(highest, item.after), 0)
    if (result.violations) result.status = 'unmet'
    else if (!result.missing && !outcomes.includes(undefined)) result.status = 'met'
    return
  }
  const rank = result.percentile && Math.ceil(result.percentile * sample.length / 100)
  const aggregate = (field: keyof Reading) => rank
    ? sample.map(item => item[field]).sort((a, b) => a - b)[rank - 1]
    : sample.reduce((sum, item) => sum + item[field], 0)
  const before = aggregate('before'), after = aggregate('after'), divisor = rank ? 1 : sample.length
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after)) return
  if (selected) result.selected = after / divisor
  else Object.assign(result, { before: before / divisor, after: after / divisor, delta: (after - before) / divisor })
  if (!target) result.status = 'observed'
  else if (!result.missing) {
    const ok = meets(target, { before, after }, divisor)
    if (ok !== undefined) result.status = ok ? 'met' : 'unmet'
  }
}

export function compareEfficiency(
  rows: Comparison[], paired: Set<Comparison>,
  ctx: DecisionContext = {}, configs?: { baseline: Skill[]; candidate: Skill[] },
): EfficiencyComparison[] {
  const targets = ctx.interpretation?.efficiency
  const tickets = ticketIndex(ctx)
  const read = statusForReview(rows, ctx.acceptance?.field)
  const components = configs && {
    original: digest(configs.baseline.map(deployedComponentDigest)),
    candidate: digest(configs.candidate.map(deployedComponentDigest)),
  }
  const candidate = ctx.selectedAttempt ?? (ctx.versionKind === 'baseline' ? 0 : undefined)
  const assignments = developmentObligations(ctx)

  function measure(metric: Target['metric'], target?: Target): EfficiencyComparison {
    const selected = target ? target.comparison === 'selected' : candidate === 0
    const side: Side = target?.side === 'original' || (target?.side !== 'candidate' && candidate === 0)
      ? 'original' : 'candidate'
    const each = target?.statistic === 'each'
    const sample: Reading[] = []
    const used = new Set<string>()
    const population = new Set<string>()
    const scope: SampleScope = target ?? { scope: 'all', unit: 'inputs' } as const
    const source = samplesFor(ctx, rows, scope, candidate)
    let missing = 0, excluded = 0
    function value(row: Comparison, which: Side) {
      const answer = row[which]
      const entry = submission(ctx, tickets, row, which, candidate)
      const ticket = entry?.ticket
      if (!answer || !ticket || entry.reused || used.has(entry.key) ||
          (components && components[which] !== ticket.components)) return
      const measurement = metric === 'durationMs' ? answer.durationMs : answer.usage?.requests ?? ticket.trace?.requests
      if (measurement !== undefined && Number.isSafeInteger(measurement) && measurement >= 0)
        return { entry, ticket, measurement }
    }
    function record(row: Comparison) {
      missing++
      const before = selected ? undefined : value(row, 'original')
      const after = value(row, selected ? side : 'candidate')
      if (!after) return
      if (!selected && (!before || differentStart(row) ||
          before.ticket.input !== after.ticket.input || before.ticket.environment !== after.ticket.environment ||
          before.ticket.taskEnvironment !== after.ticket.taskEnvironment || before.ticket.revision !== after.ticket.revision ||
          before.ticket.components === after.ticket.components || before.ticket.version === after.ticket.version ||
          (before.ticket.receipt && before.ticket.receipt.attemptId === after.ticket.receipt?.attemptId))) return
      if (target?.includeFailures === false) {
        if (isUngradedTrial(row)) return
        const outcomes = selected ? [read(row, side)] : [read(row, 'original'), read(row, 'candidate')]
        if (outcomes.includes('fail')) { excluded++; missing--; return }
        if (outcomes.some(outcome => outcome !== 'pass')) return
      }
      if (before) used.add(before.entry.key)
      used.add(after.entry.key)
      sample.push({ before: before?.measurement ?? 0, after: after.measurement })
      missing--
    }
    const matching = target && ctx.interpretation?.measurements?.find(item =>
      item.requirementId === target.requirementId && item.unit === target.unit &&
      item.scope === target.scope && isDeepStrictEqual(item.caseIds, target.caseIds))
    for (const { key, moments, caseId } of source) {
      if (!each && population.has(key)) continue
      population.add(key)
      const attempts = each ? moments : moments.filter(m => !m.ordinal).slice(0, 1)
      for (const { row } of attempts) {
        if (!target && !selected && !paired.has(row)) continue
        record(row)
      }
      if (each) {
        const repeats = matching?.repeats ?? assignments.find(item => item.id === caseId)?.repeats ?? 0
        missing += Math.max(0, repeats + 1 - attempts.length)
      }
    }
    const required = target?.count ?? matching?.count ?? 0
    missing += Math.max(0, required - population.size) * (each ? 1 + (matching?.repeats ?? 0) : 1)
    const declared = scope.scope === 'specified' ? assignments.map(ref => ref.id) : scope.caseIds
    if (declared) missing = Math.max(missing, declared.filter(id => !source.some(item => item.caseId === id)).length)
    const result: EfficiencyComparison = {
      metric, scope: target ? 'commission' : 'all', role: target?.role ?? 'observation',
      status: 'unverified', pairs: selected ? 0 : sample.length, missing,
      ...(selected && { comparison: 'selected', side, samples: sample.length }),
      ...(excluded && { excluded }),
      ...(target && { comparison: target.comparison, statistic: target.statistic,
        ...(target.percentile && { percentile: target.percentile }),
        ...(target.includeFailures !== undefined && { includeFailures: target.includeFailures }) }),
      ...(target?.normalized && { target: target.normalized.value + units[target.normalized.unit] }),
    }
    summarize(result, sample, target)
    if (target && (target.scope === 'unknown' || target.window !== 'answer' ||
        target.includeFailures === undefined || (!candidate && (!selected || side === 'candidate')) ||
        (candidate === undefined && target.side !== 'original'))) result.status = 'unverified'
    return result
  }

  return metrics.flatMap(metric => {
    const requested = targets?.filter(item => item.metric === metric)
    return requested?.length ? requested.map(target => measure(metric, target)) : [measure(metric)]
  })
}
