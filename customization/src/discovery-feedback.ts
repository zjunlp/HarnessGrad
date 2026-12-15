import type { Answer, Comparison, Run } from '../contract.ts'
import { comparisonOutcome, contrastScope } from './contrast-contract.ts'
import { publicRepetitions } from './contrast-repeats.ts'
import { publicResult } from './diagnosis.ts'
import type { DiscoveryCandidate, Provider, SearchCounts, DiscoverySearch } from './discovery-contract.ts'

type Evidence = {
  imports: Set<string>
  uses: Set<string>
  active: boolean
  better: number
  worse: number
  tied: number
  repeated?: boolean
  varied?: boolean
  scoringConflict?: boolean
}

function observed(answer: Answer | undefined, name: string) {
  return (
    answer?.skillReads?.includes(name) ||
    answer?.executions?.some((call) => call.component === name && call.status === 'succeeded')
  )
}

function visible(row?: Comparison) {
  return (
    row && !row.error && (row.kind === 'development' || row.kind === 'ablation' || row.kind === 'regression')
  )
}

// Direct replays include private rows. In a session, both answers must match
// the public case and its grading instructions, even after a recovery.
function pair(run: Run, control: number, candidate: number, index: number) {
  const row = run.comparisons?.[index]
  if (!row || !visible(row) || (row.review && row.review.status !== 'accept')) return
  if (control === 0) return row
  const left = run.attempts?.[control - 1]
  const right = run.attempts?.[candidate - 1]
  const a = left && publicResult(left, row, index)
  const b = right && publicResult(right, row, index)
  if (!a || !b || a.error || b.error) return
  if ([a, b].some((trial) => trial.review && trial.review.status !== 'accept')) return
  return { ...b, original: a.candidate, originalVerdict: a.candidateVerdict }
}

function describe(e: Evidence) {
  const notes = ['本项目历史导入 ' + e.imports.size + ' 个组件版本']
  if (e.uses.size) notes.push(e.uses.size + ' 次定制观察到读取、加载或成功调用')
  if (e.active) notes.push('当前启用的组合包含已导入版本')
  if (e.better + e.worse + e.tied) {
    notes.push(
      `公开单项对照中，只有包含该组件的一方通过 ${e.better} 次，只有另一方通过 ${e.worse} 次，双方结果相同 ${e.tied} 次`,
    )
    if (!e.repeated) notes.push('尚无同题多次有效对照，无法判断稳定性')
  }
  if (e.varied) notes.push('同题重跑结果有波动，保留平台顺序')
  if (e.scoringConflict) notes.push('相同回答的评分有冲突，相关对照未计入，保留平台顺序')
  return notes.join('。') + '。'
}

// Stable groups only. Mixed evidence keeps the provider's order. The ordering
// does not estimate a success rate or attribute a bundle's grade to a member.
function group(e?: Evidence) {
  if (!e || e.varied || e.scoringConflict || (e.worse && e.better)) return 4
  if (e.worse) return 5
  if (e.better) return 0
  if (e.active) return 1
  return e.uses.size ? 2 : 3
}

function collect(run: Run, versions: Map<string, Evidence>, repeats: ReturnType<typeof publicRepetitions>) {
  const selected = { skills: run.skills ?? (run.skill ? [run.skill] : []), comparisons: run.comparisons }
  for (const trial of [...(run.attempts ?? []), selected]) {
    for (const skill of trial.skills) {
      const e = skill.origin && versions.get(skill.origin.id)
      if (!e) continue
      if (trial === selected && run.active && run.stage === 'ready' && run.restored) e.active = true
      if (trial.comparisons?.some((row) => visible(row) && observed(row.candidate, skill.name)))
        e.uses.add(run.id)
    }
  }
  for (const { candidate, report } of run.contrasts ?? []) {
    if (contrastScope(report.changes) !== 'single') continue
    const change = report.changes[0]
    const before = change.before && versions.get(change.before)
    const after = change.after && versions.get(change.after)
    if (before === after) continue
    for (const check of report.checks) {
      const row = pair(run, report.control, candidate, check.example - 1)
      if (!row) continue
      const outcome = comparisonOutcome(row)
      const repeat = repeats.get(row)
      // A loss after removal favors the original version.
      const sides = [
        [before, row.original, 'loss'],
        [after, row.candidate, 'gain'],
      ] as const
      for (const [e, answer, win] of sides) {
        if (!e || !observed(answer, change.name)) continue
        e.uses.add(run.id)
        if (check.scoringConflict || outcome === 'conflict' || repeat?.conflict) {
          e.scoringConflict = true
          continue
        }
        if (check.outcome === 'unresolved' || outcome !== check.outcome) continue
        if (repeat) {
          const { gain, loss, bothPass, bothFail, varied } = repeat.summary
          if (gain + loss + bothPass + bothFail > 1) e.repeated = true
          if (varied) e.varied = true
        }
        if (check.outcome === 'bothPass' || check.outcome === 'bothFail') e.tied++
        else if (check.outcome === win) e.better++
        else e.worse++
      }
    }
  }
}

export function rankDiscoveries(
  candidates: readonly DiscoveryCandidate[],
  current: Run,
  history: readonly Run[],
): DiscoveryCandidate[] {
  const project = current.projectId ?? current.id
  const runs = new Map<string, Run>()
  for (const run of history)
    if ((run.projectId ?? run.id) === project && (run.stage === 'ready' || run.stage === 'unchanged'))
      runs.set(run.id, run)
  runs.set(current.id, current)

  // Imports can predate the run that tested or activated a particular version.
  // Never join by a component's display name, repository or author alone.
  const sources = new Map<string, Evidence>()
  const versions = new Map<string, Evidence>()
  const wanted = new Set(candidates.map((c) => c.id))
  for (const run of runs.values()) {
    for (const { candidate, catalogId } of run.discoveries ?? []) {
      if (!candidate.id || !catalogId || !wanted.has(candidate.id)) continue
      const evidence: Evidence = sources.get(candidate.id) ?? {
        imports: new Set(),
        uses: new Set(),
        active: false,
        better: 0,
        worse: 0,
        tied: 0,
      }
      evidence.imports.add(catalogId)
      sources.set(candidate.id, evidence)
      versions.set(catalogId, evidence)
    }
  }
  if (versions.size) {
    const repeats = publicRepetitions([...runs.values()])
    for (const run of runs.values()) collect(run, versions, repeats)
  }
  return candidates
    .map(({ feedback: _, ...candidate }) => {
      const e = sources.get(candidate.id)
      return { ...candidate, ...(e && { feedback: describe(e) }) }
    })
    .sort((a, b) => group(sources.get(a.id)) - group(sources.get(b.id)))
}

// Count provider responses, not keywords, result positions or vendor popularity.
// Opening a second page is not a new search. A partial failure can still yield hits.
export function recordSearch(run: Run, result: DiscoverySearch) {
  const searches = (run.pluginSearches ??= {})
  for (const { provider, count, error } of result.providers) {
    const row = (searches[provider] ??= { searches: 0, withResults: 0, failures: 0 })
    row.searches++
    if (count) row.withResults++
    if (error) row.failures++
  }
}

// Give the agent evidence for choosing a subset next time. Keep every enabled
// provider in default searches, including untried and temporarily failing ones.
export function sourceOrder(enabled: Provider[], current: Run, history: Run[]) {
  type Stats = SearchCounts & { activeVersions: number }
  const stats = new Map<Provider, Stats>(
    enabled.map((p) => [p, { searches: 0, withResults: 0, failures: 0, activeVersions: 0 }]),
  )
  const runs = new Map(
    history
      .filter(
        (run) =>
          (run.projectId ?? run.id) === (current.projectId ?? current.id) &&
          (run.stage === 'ready' || run.stage === 'unchanged'),
      )
      .map((r) => [r.id, r]),
  )
  runs.set(current.id, current)
  const active = new Set<string>()
  for (const run of runs.values()) {
    if (run.active && run.stage === 'ready' && run.restored)
      for (const skill of run.skills ?? (run.skill ? [run.skill] : []))
        if (skill.origin) active.add(skill.origin.id)
    for (const [provider, info] of stats) {
      const searches = run.pluginSearches?.[provider]
      if (!searches) continue
      info.searches += searches.searches
      info.withResults += searches.withResults
      info.failures += searches.failures
    }
  }
  const counted = new Set<string>()
  for (const run of runs.values())
    for (const { catalogId, candidate } of run.discoveries ?? []) {
      if (!active.has(catalogId)) continue
      for (const { provider } of candidate.listings) {
        const info = stats.get(provider)
        const key = provider + '/' + catalogId
        if (!info || counted.has(key)) continue
        info.activeVersions++
        counted.add(key)
      }
    }
  const priority = (provider: Provider) => {
    const row = stats.get(provider)!
    if (row.activeVersions) return 0
    return row.searches && row.searches === row.failures && !row.withResults ? 2 : 1
  }
  return { order: [...enabled].sort((a, b) => priority(a) - priority(b)), stats }
}
