import { isDeepStrictEqual } from 'node:util'
import type { Answer, Comparison, Run } from '../contract.ts'
import { comparisonOutcome, contrastScope, deploymentChange, publicComparison } from './contrast-contract.ts'
import { publicRepetitions } from './contrast-repeats.ts'
import { publicResult } from './diagnosis.ts'
import { publicSlots } from './public-cases.ts'
import { invalidFor, unavailable } from './assessment-score.ts'
import { compatibleRules, rules, sameExecution } from './knowledge-state.ts'
import type { Records } from './records.ts'
import type { DiscoveryCandidate, Provider, SearchCounts, DiscoverySearch } from './discovery-contract.ts'

type Evidence = {
  imports: Set<string>
  pinned: Set<string>
  uses: Set<string>
  pairs: Set<string>
  otherContext?: boolean
  active: boolean
  better: number
  worse: number
  tied: number
  repeated?: boolean
  varied?: boolean
  scoringConflict?: boolean
}

// Listing IDs can refer to moving branches or the latest release. Retaining
// an old import does not prove the next download will contain that version.
function pinnedVersion(hit: DiscoveryCandidate, receipt: NonNullable<Run['discoveries']>[number]) {
  const s = hit.source
  if (!s || hit.unavailable || !isDeepStrictEqual(s, receipt.candidate.source)) return false
  switch (s.kind) {
    case 'github':
      return !!s.ref && /^[a-f0-9]{40}$/.test(s.ref) && s.ref === receipt.version
    case 'clawhub':
      return !!s.version && s.version === receipt.version
    case 'opensauce':
      return s.version === receipt.version && !!s.sha256 && /^[a-f0-9]{64}$/i.test(s.sha256)
    default:
      return false
  }
}

function sameEnvironment(run: Run, current: Run) {
  return run.policy === current.policy && sameExecution(run, current)
}

function observed(answer: Answer | undefined, name: string, service = false) {
  if (service)
    return answer?.executions?.some(
      (call) => call.component === name && call.kind === 'mcp' && call.status === 'succeeded',
    )
  return (
    answer?.skillReads?.includes(name) ||
    answer?.executions?.some((call) => call.component === name && call.status === 'succeeded')
  )
}

function visible(row?: Comparison) {
  return row && !row.error && publicComparison(row)
}

// Direct replays include private rows. In a session, both answers must match
// the public case and its grading instructions, even after a recovery.
function pair(run: Run, control: number, candidate: number, index: number, session?: Map<number, Comparison>) {
  const row = session ? session.get(index + 1) : run.comparisons?.[index]
  if (!row || !visible(row) || invalidFor(row) || unavailable(row) ||
      (row.review && row.review.status !== 'accept')) return
  if (!session) return row
  const left = run.attempts?.[control - 1]
  const right = run.attempts?.[candidate - 1]
  const a = control === 0 ? row : left && publicResult(left, row)
  const b = right && publicResult(right, row)
  if (!a || !b || invalidFor(a) || unavailable(a) || invalidFor(b) || unavailable(b)) return
  if ([a, b].some((trial) => trial.review && trial.review.status !== 'accept')) return
  if (control === 0) return { ...b, original: row.original, originalVerdict: row.originalVerdict,
    executionIds: { original: row.executionIds?.original, candidate: b.executionIds?.candidate } }
  return { ...b, original: a.candidate, originalVerdict: a.candidateVerdict,
    executionIds: { original: a.executionIds?.candidate, candidate: b.executionIds?.candidate } }
}

function describe(e: Evidence) {
  const notes = ['本项目历史导入 ' + e.imports.size + ' 个组件版本']
  if (e.uses.size) notes.push(e.uses.size + ' 次定制观察到读取、加载或成功调用')
  if (e.active) notes.push('当前启用的组合包含已导入版本')
  if (e.otherContext) notes.push('其他需求、参考资料或运行环境下的记录仅供参考')
  if (e.pinned.size !== e.imports.size) notes.push('无法确认是同一版本的历史记录不参与排序')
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
  if (!e || e.varied || e.scoringConflict || (e.worse && e.better)) return 0
  return e.worse ? 1 : e.better ? -1 : 0
}

// A workspace receipt survives a hand-off unchanged. Older tickets may
// carry only a parent link, which can itself be another reused ticket.
function receiptIndex(history: Map<string, Run>) {
  const tickets = new Map([...history].map(([runId, owner]) => [
    runId, new Map(owner.executionHistory?.map(ticket => [ticket.id, ticket])),
  ]))
  return (runId: string, executionId: string | undefined, version: number, example: number) => {
    if (!executionId) return JSON.stringify([runId, version, example])
    let id: string = executionId
    const seen = new Set<string>()
    while (true) {
      const key = JSON.stringify([runId, id])
      if (seen.has(key)) return
      seen.add(key)
      const ticket = tickets.get(runId)?.get(id)
      if (ticket?.receipt?.complete && ticket.receipt.attemptId && ticket.receipt.sessionId)
        return JSON.stringify(['submission', ticket.receipt.sessionId, ticket.receipt.attemptId])
      if (!ticket?.reusedFrom) return key
      runId = ticket.reusedFrom.runId
      id = ticket.reusedFrom.id
    }
  }
}

function collect(
  run: Run,
  matches: (run: Run, candidate?: number) => boolean,
  versions: Map<string, Evidence>,
  repeats: ReturnType<typeof publicRepetitions>,
  receipt: ReturnType<typeof receiptIndex>,
) {
  const selected = { skills: run.skills ?? (run.skill ? [run.skill] : []), comparisons: run.comparisons }
  const inherited = new Set(run.executionHistory?.filter(t =>
    t.reusedFrom && t.reusedFrom.runId !== run.id).map(t => t.id))
  const local = (id?: string) => !id || !inherited.has(id)
  for (const trial of [...(run.attempts ?? []), selected]) {
    for (const skill of trial.skills) {
      const e = skill.origin && versions.get(skill.origin.id)
      if (!e) continue
      if (trial === selected && run.active && run.stage === 'ready' && run.restored) e.active = true
      if (trial.comparisons?.some(row => visible(row) && local(row.executionIds?.candidate) &&
          observed(row.candidate, skill.name, skill.kind === 'mcp')))
        e.uses.add(run.id)
    }
  }
  let roster: Map<number, Comparison> | undefined
  for (const { candidate, report } of run.contrasts ?? []) {
    if (contrastScope(report.changes) !== 'single') continue
    const change = report.changes.find(deploymentChange)!
    const before = change.before && versions.get(change.before)
    const after = change.after && versions.get(change.after)
    if (before === after) continue
    // A baseline comparison can be attached to an unselected candidate.
    // Only a direct replay stores both answers on the final comparison.
    const direct = report.control === 0 && (run.reuseSkill || !run.versionKind)
    if (!direct) roster ??= new Map(publicSlots(run).map(({ row, example }) => [example, row]))
    const comparable = direct
      ? matches(run) : matches(run, report.control) && matches(run, candidate)
    for (const check of report.checks) {
      const row = pair(run, report.control, candidate, check.example - 1, direct ? undefined : roster)
      if (!row) continue
      const outcome = comparisonOutcome(row)
      const left = receipt(run.id, row.executionIds?.original, report.control, check.example)
      const right = receipt(run.id, row.executionIds?.candidate, candidate, check.example)
      if (!left || !right || left === right) continue
      const key = JSON.stringify([left, right].sort())
      const repeat = repeats.get(row)
      // A loss after removal favors the original version.
      const sides = [
        [before, change.before, row.original, 'loss', check.observations?.before],
        [after, change.after, row.candidate, 'gain', check.observations?.after],
      ] as const
      for (const [e, id, answer, win, observations] of sides) {
        if (!e || !observed(answer, change.name)) continue
        if (observations && !observations.some((item) =>
          item.name === change.name && (item.access || item.calls?.succeeded),
        )) continue
        if (local(win === 'gain' ? row.executionIds?.candidate : row.executionIds?.original)) e.uses.add(run.id)
        if (!comparable) e.otherContext = true
        if (!comparable || !id || !e.pinned.has(id)) continue
        if (check.scoringConflict || outcome === 'conflict' || repeat?.conflict) {
          e.scoringConflict = true
          continue
        }
        if (check.outcome === 'unresolved' || outcome !== check.outcome) continue
        if (e.pairs.has(key)) continue
        e.pairs.add(key)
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
  records?: Pick<Records, 'get'>,
): DiscoveryCandidate[] {
  const project = current.projectId ?? current.id
  const runs = new Map<string, Run>()
  for (const run of history)
    if ((run.projectId ?? run.id) === project && (run.stage === 'ready' || run.stage === 'unchanged'))
      runs.set(run.id, run)
  runs.set(current.id, current)

  // Keep corrections from the current branch when a later trial switches
  // inputs. Nonterminal parents can be absent from the discovery index.
  const reader = { get: (id: string) => runs.get(id) ?? records?.get(id, project) }
  const context = rules(current, reader)
  const comparisons = new Map<Run, Map<number | undefined, boolean>>()
  function matches(run: Run, candidate?: number) {
    if (!sameEnvironment(run, current)) return false
    const cached = comparisons.get(run) ?? new Map<number | undefined, boolean>()
    comparisons.set(run, cached)
    if (!cached.has(candidate)) cached.set(candidate, compatibleRules(rules(run, reader, candidate), context))
    return cached.get(candidate)!
  }

  // Imports can predate the run that tested or activated a particular version.
  // Never join by a component's display name, repository or author alone.
  const sources = new Map<string, Evidence>()
  const versions = new Map<string, Evidence>()
  const wanted = new Map(candidates.map((c) => [c.id, c]))
  for (const run of runs.values()) {
    for (const receipt of run.discoveries ?? []) {
      const { candidate, catalogId } = receipt
      const hit = wanted.get(candidate.id)
      if (!candidate.id || !catalogId || !hit) continue
      const evidence: Evidence = sources.get(candidate.id) ?? {
        imports: new Set(),
        pinned: new Set(),
        uses: new Set(),
        pairs: new Set(),
        active: false,
        better: 0,
        worse: 0,
        tied: 0,
      }
      evidence.imports.add(catalogId)
      if (pinnedVersion(hit, receipt)) evidence.pinned.add(catalogId)
      if (!matches(run)) evidence.otherContext = true
      sources.set(candidate.id, evidence)
      versions.set(catalogId, evidence)
    }
  }
  if (versions.size) {
    const repeats = publicRepetitions([...runs.values()].filter(run => matches(run)))
    const receipt = receiptIndex(runs)
    for (const run of runs.values()) collect(run, matches, versions, repeats, receipt)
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
  // Platform activity can inform a deliberate selection. It does not measure
  // the quality of other components on that platform.
  return { order: [...enabled], stats }
}
