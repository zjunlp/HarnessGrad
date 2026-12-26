import { sameCheck } from './evidence-overlap.ts'
import { actorWire } from './harness.ts'
import type { Comparison, Component, Run } from '../contract.ts'
import { componentDigest } from './components.ts'
import {
  comparisonOutcome,
  metricPairs,
  publicComparison,
  sameDeployment,
  type RepeatedMetric,
  type RepeatSummary,
} from './contrast-contract.ts'
import { contrastReport, lockedReplay } from './contrast.ts'
import { conflicts } from './assessment-score.ts'

// A repeated tool call within one session can reuse both answers. Only a new
// replay of the same parent runs both sides again. Preserve installation order.
function replayKey(run: Run) {
  if (!run.executionEnvironment || !run.parentId || !run.reuseSkill ||
      !(run.variant || run.omitSkill) || !lockedReplay(run)) return
  return JSON.stringify([
    run.projectId ?? run.id,
    run.parentId,
    run.executionEnvironment,
    run.mode,
    run.harness ?? 'codex',
    run.harnessVersion,
    run.actor,
    run.actorWireApi ?? actorWire(run.harness ?? 'codex'),
    run.planner,
    run.actorThinkingLevel,
    run.plannerThinkingLevel,
    run.modelRoute,
    run.policy,
    run.skills.map((s) => [
      s.origin?.id,
      s.origin?.version,
      s.plugin?.id,
      s.plugin?.version,
      componentDigest(s),
    ]),
  ])
}

type Repetition = { summary: RepeatSummary; conflict: boolean }

// Descriptive statistics over paired differences, never a composite score.
// Scale the observations before squaring to avoid overflow for large values.
function differences(deltas: number[], total: number) {
  const count = deltas.length
  const samples = { count, unresolved: total - count }
  if (!count) return samples
  const minDelta = deltas.reduce((a, b) => Math.min(a, b))
  const maxDelta = deltas.reduce((a, b) => Math.max(a, b))
  const scale = Math.max(Math.abs(minDelta), Math.abs(maxDelta)) || 1
  const mean = deltas.reduce((sum, x) => sum + x / scale, 0) / count
  const measured = { ...samples, minDelta, maxDelta, meanDelta: mean * scale }
  if (count < 2) return measured
  const squares = deltas.reduce((sum, x) => sum + (x / scale - mean) ** 2, 0)
  const sdDelta = scale * Math.sqrt(squares / (count - 1))
  return Number.isFinite(sdDelta) ? { ...measured, sdDelta } : measured
}

function summarize(rows: Comparison[], result: Map<Comparison, Repetition>) {
  const disputed = conflicts(rows)
  const observations = new Map<string, number[]>()
  for (const row of rows) {
    for (const { id, delta } of metricPairs(row)) {
      if (disputed.get(row)?.has(id)) continue
      const deltas = observations.get(id) ?? []
      deltas.push(delta)
      observations.set(id, deltas)
    }
  }
  const metrics: RepeatedMetric[] = []
  for (const { id, metric } of rows[0].check.scoring?.criteria ?? []) {
    if (metric) metrics.push({ id, ...metric, ...differences(observations.get(id) ?? [], rows.length) })
  }
  const summary: RepeatSummary = {
    gain: 0,
    loss: 0,
    bothPass: 0,
    bothFail: 0,
    unresolved: 0,
    scoringConflict: disputed.size > 0,
    varied: false,
    ...(metrics.length && { metrics }),
  }
  const measured = new Set<string>()
  rows.forEach((row) => {
    const outcome = comparisonOutcome(row)
    // Revisit earlier pairs too. A later conflicting grade affects both.
    const conflict = disputed.has(row)
    if (conflict || outcome === 'unresolved' || outcome === 'conflict') summary.unresolved++
    else {
      summary[outcome]++
      measured.add(outcome)
    }
    result.set(row, { summary, conflict })
  })
  summary.varied = measured.size > 1
}

// History may contain earlier summaries. Rebuild from raw pairs, counting each
// run ID once. Keep private rows out of discovery even when the prompt matches.
function repetitions(history: readonly Run[], current?: Run) {
  const result = new Map<Comparison, Repetition>()
  const target = current && replayKey(current)
  if (current && !target) return result
  const groups = new Map<string, Comparison[][]>()
  const runs = new Map(history.filter(run => run.stage === 'ready' ||
    (run.stage === 'unchanged' && run.versionKind === 'bare')).map(run => [run.id, run]))
  if (current) runs.set(current.id, current)
  for (const run of runs.values()) {
    if (current && current.parentId !== run.parentId) continue
    const key = replayKey(run)
    if (!key || (current && key !== target)) continue
    run.comparisons?.forEach((row, index) => {
      if (!current && (!publicComparison(row) || row.error || (row.review && row.review.status !== 'accept'))) return
      const id = key + '/' + index + '/' + row.kind
      const cases = groups.get(id) ?? []
      const group = cases.find(([first]) => sameCheck(first, row))
      if (group) group.push(row)
      else cases.push([row])
      groups.set(id, cases)
    })
  }
  for (const cases of groups.values()) for (const rows of cases) if (rows.length > 1) summarize(rows, result)
  return result
}

export function publicRepetitions(history: readonly Run[]) {
  return repetitions(history)
}

export function replayReport(run: Run, baseline: Component[], history: readonly Run[]) {
  const rows = run.comparisons!
  const report = contrastReport(0, baseline, run.skills!, rows)
  if (sameDeployment(report.scope)) return report
  const repeated = repetitions(history, run)
  for (const check of report.checks) {
    const item = repeated.get(rows[check.example - 1])
    if (item) check.repeats = item.summary
  }
  return report
}
