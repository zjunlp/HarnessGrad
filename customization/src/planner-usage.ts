import type { CustomizationUsage, PlannerMetrics, Run, Work } from '../contract.ts'
import { currentActivity } from './activity.ts'
import type { WireApi } from './native-search.ts'
import type { DecisionUsage } from './planner.ts'

export type UsageTotals = Pick<Run, 'usage' | 'usageByWork' | 'plannerMetrics'>

// Transport attempts and provider counters are independent observations.
function addUsage(target: UsageTotals, work: Work, delta?: CustomizationUsage, metrics?: Partial<PlannerMetrics>) {
  if (metrics) {
    const totals = (target.plannerMetrics ??= {
      requests: 0, requestBytes: 0, retries: 0, failures: 0,
      missingUsage: 0, corrections: 0, compactions: 0, compactionFailures: 0,
    })
    for (const key of Object.keys(metrics) as (keyof PlannerMetrics)[]) {
      const value = metrics[key]
      if (value !== undefined) totals[key] = (totals[key] ?? 0) + value
    }
  }
  if (!delta) return
  const total = (target.usage ??= { calls: 0 })
  const byWork = (target.usageByWork ??= {})
  const part = (byWork[work] ??= { calls: 0 })
  for (const item of [total, part]) {
    for (const key of ['calls', 'input', 'output', 'requests', 'retries', 'missingUsage'] as const) {
      if (delta[key] !== undefined) item[key] = (item[key] ?? 0) + delta[key]
    }
  }
}

export function usageCallbacks(target: UsageTotals, work?: Work) {
  const purpose = () => work ?? currentActivity()?.work ?? 'planner'
  return {
    onUsage({ input, output }: DecisionUsage) {
      addUsage(target, purpose(), { calls: 1, input, output })
    },
    onMetrics(update: Partial<PlannerMetrics>) {
      const { requests, retries, missingUsage } = update
      const delta = requests || retries || missingUsage ? { calls: 0, requests, retries, missingUsage } : undefined
      addUsage(target, purpose(), delta, update)
    },
  }
}

function record(value: unknown) {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>
}

function tokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

type Report = { usage: DecisionUsage; cacheRead?: number; cacheWrite?: number }

// Pi normalizes omitted counters to zero. Observe the provider event before
// normalization, keep only complete numeric reports and consume one per turn.
export function plannerUsage(wire: WireApi) {
  const responses = wire === 'openai-responses'
  let latest: Report | undefined
  function feed(value: unknown) {
    const event = record(value)
    if (!event) return
    if (responses && event.type !== 'response.completed' && event.type !== 'response.incomplete' &&
        event.type !== 'response.failed') return
    const choice = Array.isArray(event.choices) && record(event.choices[0])
    const counters = record(responses ? record(event.response)?.usage : event.usage ?? (choice && choice.usage))
    if (!counters) return
    const input = responses ? counters.input_tokens : counters.prompt_tokens
    const output = responses ? counters.output_tokens : counters.completion_tokens
    if (!tokens(input) || !tokens(output)) return
    // Both protocols count cached tokens in input and reasoning in output.
    // Provider retries and repeated cumulative frames must never be added twice.
    latest = { usage: { input, output } }
    const detail = record(responses ? counters.input_tokens_details : counters.prompt_tokens_details)
    const read = detail?.cached_tokens ?? (responses ? undefined : counters.prompt_cache_hit_tokens ?? counters.cached_tokens)
    const write = detail?.cache_write_tokens
    if ((tokens(read) ? read : 0) + (tokens(write) ? write : 0) > input) return
    if (tokens(read)) latest.cacheRead = read
    if (tokens(write)) latest.cacheWrite = write
  }
  function finish() {
    const report = latest
    latest = undefined
    return report
  }
  return { feed, finish }
}
