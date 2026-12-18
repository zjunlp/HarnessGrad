import { isDeepStrictEqual } from 'node:util'
import type { Comparison, Run, Skill } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import { differentStart } from './assessment-score.ts'
import type { EfficiencyComparison } from './decision-contract.ts'
import { componentDigest } from './components.ts'
import { digest, taskInput } from './execution.ts'
import { requirementLink, validQuote } from './protocol.ts'
import { CheckIssue } from './trials.ts'

type Basis = NonNullable<AcceptanceSpace['basis']>
type Target = NonNullable<Basis['efficiency']>[number]
export type DecisionContext = Partial<Pick<Run,
  'goal' | 'executionHistory' | 'executionEnvironment' | 'trialPlan' | 'acceptance' | 'selectedAttempt' | 'pendingReviews'>>
const metrics = ['durationMs', 'requests'] as const

export const efficiencySchema = {
  type: 'array',
  description: '仅当用户明确要求比较答题过程的平均耗时或平均模型请求次数，并明确给出降低幅度或可接受的增量时登记。用初始 paired 组全部可比首答的均值。仅有偏好、未指定幅度、题内业务指标、单次上限、费用或其他口径不要填。不要把效率目标改作业务答案评分项。',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['metric', 'role', 'quote', 'target', 'rationale'],
    properties: {
      metric: { type: 'string', enum: metrics, description: 'durationMs 答题总耗时，requests 答题模型请求次数。' },
      role: { type: 'string', enum: ['objective', 'tradeoff'], description: 'objective 至少减少，tradeoff 最多增加。' },
      quote: { type: 'string', description: '逐字引用用户目标中的完整原句，保留否定和适用条件。' },
      target: { type: 'string', description: '从原句逐字引用幅度和单位，例如 20%、0.5 秒、1 次。' },
      rationale: { type: 'string', description: '独立核实用户意图。说明原文为何指本指标、均值、方向、幅度和范围，避免误读题内数据或其他时限。' },
    },
  },
}

// Parse only a quantity supplied in a separate field. The independent
// reviewer determines the subject and meaning of the original statement.
function quantity(metric: Target['metric'], literal: string) {
  const match = /^(\d+)(?:\.(\d+))?[ \t]*(%|％|毫秒|秒|次|ms|s|milliseconds?|seconds?|requests?)$/u.exec(literal)
  if (!match) return
  const [, integer, fraction = '', unit] = match
  const percent = unit === '%' || unit === '％'
  const requests = unit === '次' || unit === 'request' || unit === 'requests'
  if (!percent && (metric === 'requests') !== requests) return
  // Preserve exact equality at the stated boundary, including decimal
  // percentages. For example, 0.07 * 10000 rounds above 700 in binary.
  const seconds = ['秒', 's', 'second', 'seconds'].includes(unit)
  const numerator = BigInt(integer + fraction) * (seconds ? 1000n : 1n)
  const denominator = 10n ** BigInt(fraction.length) * (percent ? 100n : 1n)
  return { percent, numerator, denominator }
}

// A quoted substring can omit a negation or shorten "12%" to "2%".
function completeQuantity(quote: string, literal: string) {
  const at = quote.indexOf(literal)
  return at >= 0 && !/(?:[\d.\-+−]|\d,)$/u.test(quote.slice(0, at).trimEnd()) &&
    !/^[a-z0-9]/iu.test(quote.slice(at + literal.length))
}

export function readEfficiency(goal: string, basis: Pick<Basis, 'objectives' | 'tradeoffs'>, raw: unknown) {
  if (raw === undefined) return
  if (!Array.isArray(raw)) throw new CheckIssue('请用数组列出效率目标。')
  const targets: Target[] = []
  for (const entry of raw) {
    const { metric, role, quote, target, rationale } = entry ?? {}
    if (!metrics.includes(metric) || targets.some(item => item.metric === metric) ||
        (role !== 'objective' && role !== 'tradeoff'))
      throw new CheckIssue('每项效率指标只能登记一个明确的目标或取舍。')
    const source = role === 'objective' ? basis.objectives : basis.tradeoffs
    if (!validQuote(goal, quote) || !source.includes(quote) || !wholeStatement(goal, quote) ||
        typeof rationale !== 'string' || !rationale.trim())
      throw new CheckIssue('请引用目标或取舍中完整的用户原句，并说明为何适用该答题指标和均值口径。')
    const q = typeof target === 'string' && quantity(metric, target)
    if (!q || !completeQuantity(quote, target) ||
        (role === 'objective' && (!q.numerator || (q.percent && q.numerator > q.denominator))))
      throw new CheckIssue('请逐字引用原句中与指标一致的数值及单位。改善幅度须为正值。')
    const { requirementVersion } = requirementLink({ goal }, 'goal', quote)
    targets.push({ metric, role, quote, target, rationale, requirementVersion })
  }
  if (targets.length) return targets
}

function wholeStatement(goal: string, quote: string) {
  const offset = goal.indexOf(quote)
  const before = goal.slice(0, offset)
  const after = goal.slice(offset + quote.length)
  const end = /[。！？.!?\n]\s*$/u
  return (!before.trim() || end.test(before)) &&
    (!after.trim() || end.test(quote) || /^\s*[。！？.!?\n]/u.test(after))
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
  const q = quantity(target.metric, target.target)!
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
  const groups = ctx.acceptance?.casePlan?.items.filter(item => item.method === 'paired' && !item.reason) ?? []
  const planned = new Map(groups.map(item => [item.id, item.count]))
  const occupied = new Set<string>()
  const verify = pairVerifier(ctx, configs, locked?.at)
  const sample = rows.filter(row => {
    if (!locked) return !row.candidateOnly
    if (row.kind !== 'validation' || row.source === 'history' || row.usedInReview?.length || !row.planId || !planned.has(row.planId))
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
    let before = 0, after = 0, pairs = 0
    for (const row of eligible) {
      const a = metric === 'durationMs' ? row.original!.durationMs : row.original!.usage?.requests
      const b = metric === 'durationMs' ? row.candidate!.durationMs : row.candidate!.usage?.requests
      if (a === undefined || b === undefined || !Number.isSafeInteger(a) || !Number.isSafeInteger(b) ||
          a < 0 || b < 0) continue
      before += a
      after += b
      pairs++
    }
    const missing = absent + sample.length - pairs
    const valid = pairs && Number.isSafeInteger(before) && Number.isSafeInteger(after)
    return {
      metric, scope: locked ? 'initial' : 'all', role: target?.role ?? 'observation', pairs, missing,
      ...(target && verified && { target: target.target }),
      status: !valid ? 'unverified' : !target ? 'observed' :
        !verified || missing ? 'unverified' : status(target, before, after, pairs),
      ...(valid && { before: before / pairs, after: after / pairs, delta: (after - before) / pairs }),
    }
  })
}
