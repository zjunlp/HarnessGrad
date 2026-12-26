import type { Run, Skill } from '../../contract.ts'
import { differentStart } from '../assessment-score.ts'
import { componentDigest } from '../components.ts'
import { scriptInputDigest } from '../dependency-probe.ts'
import { digest } from '../execution.ts'
import { publicCase, publicProbes, selectionRound } from '../public-evidence.ts'
import type { ScriptObservation, ScriptRequest } from '../script-probe-contract.ts'
import type { assemble } from './observations.ts'
import { scriptArchive } from './script-probe.ts'
import { scriptPair } from './script-pair.ts'

type Snapshot = ReturnType<typeof assemble>
type Source = Snapshot['sources'] extends Map<string, infer T> ? T : never

export function measuredDuration(source: Source) {
  const ms = source.row[source.side]?.durationMs
  if (source.timeSource === 'measured' && typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) return ms
}

// Shared by the full report and by citations in a particular timing answer.
export function timingPairs(run: Run, state: Snapshot) {
  const tickets = new Map(run.executionHistory?.map(t => [t.id, t]))
  return (after: Source) => {
    const before = state.sources.get([after.comparison, 'original', after.repeat ?? 0].join('/'))
    const a = tickets.get(after.row.executionIds?.original ?? '')
    const b = tickets.get(after.row.executionIds?.candidate ?? '')
    if (after.side !== 'candidate' || !before || differentStart(after.row) || !a || !b ||
        a.input !== b.input || a.environment !== b.environment || a.taskEnvironment !== b.taskEnvironment) return
    const original = measuredDuration(before), candidate = measuredDuration(after)
    if (original !== undefined && candidate !== undefined) return { before, original, candidate, input: a.input }
  }
}

function counters() {
  return { pairs: 0, faster: 0, slower: 0, originalTotalMs: 0, candidateTotalMs: 0,
    inputs: new Set<string>(), privateRuns: [] as string[] }
}

function timingDisclosure() {
  const publish = ({ privateRuns: _privateRuns, inputs: _inputs, ...totals }: ReturnType<typeof counters>) => totals
  return { publish }
}

// Execution time is a different observation from the content grade. Use
// verified fresh pairs only. Repeats are never new independent inputs.
function elapsed(run: Run, state: Snapshot, repeat: boolean, publishTime: ReturnType<typeof timingDisclosure>['publish']) {
  const pair = timingPairs(run, state)
  const total = counters()
  const byOutcome = { bothPassed: counters(), withFailure: counters(), unverified: counters() }
  let excluded = 0
  for (const after of state.sources.values()) {
    if (after.side !== 'candidate' || Boolean(after.repeat) !== repeat) continue
    const times = pair(after)
    if (!times) {
      excluded++
      continue
    }
    const { before, original, candidate } = times
    const bucket = before.status === 'pass' && after.status === 'pass' ? byOutcome.bothPassed
      : before.status === 'fail' || after.status === 'fail' ? byOutcome.withFailure : byOutcome.unverified
    for (const tally of [total, bucket]) {
      tally.pairs++
      if (candidate < original) tally.faster++
      if (candidate > original) tally.slower++
      tally.originalTotalMs += original
      tally.candidateTotalMs += candidate
      if (repeat || !publicCase(after.row)) {
        tally.inputs.add(times.input)
        tally.privateRuns.push(after.row.executionIds!.original!, after.row.executionIds!.candidate!)
      }
    }
  }
  return {
    ...publishTime(total), excluded,
    byOutcome: {
      bothPassed: publishTime(byOutcome.bothPassed),
      withFailure: publishTime(byOutcome.withFailure),
      unverified: publishTime(byOutcome.unverified),
    },
  }
}

// A public input does not make the reviewer's arguments or collection paths
// public. Count files only when the host actually received a collection frame.
function scriptDiagnostics(request: ScriptRequest, result?: ScriptObservation) {
  const requested = request.outputs?.length ?? 0
  const timing = result?.timing
  const code = result?.exitCode
  const exited = typeof code === 'number' && Number.isSafeInteger(code) && code >= 0 && code <= 255
  const truncated = result?.truncated === true
  const observed = {
    ...(exited || code === null ? { exitCode: code } : {}),
    ...(truncated || exited || result?.truncated === false ? { truncated } : {}),
  }
  const artifacts = result?.artifacts
  if (!artifacts || !timing?.sandboxReady || timing.timedOut || truncated)
    return { ...observed, files: { state: 'unavailable', requested } }
  const collected = (request.outputs ?? []).filter(name =>
    Object.hasOwn(artifacts, name) && typeof artifacts[name] === 'string').length
  const missing = requested - collected
  const extra = result.extraArtifactCount ?? 0
  return { ...observed, files: {
    state: !requested ? 'not_requested' : missing ? 'missing' : 'complete',
    requested, collected, missing, ...(Number.isSafeInteger(extra) && extra >= 0 && { extra }),
  } }
}

// Share only typed observations. No reviewer arguments, synthetic inputs,
// filenames from private experiments, answers, citations or report prose.
export function decisionEvidence(run: Run, state: Snapshot, baseline: Skill[], key: string) {
  const space = run.acceptance!
  const archive = scriptArchive({ run, space, current: () => state, baseline }, key)
  const batches = space.field?.scriptProbes ?? []
  const entries = archive ? [
    ...archive.entries.map(entry => ({ ...entry, side: archive.primary })),
    ...archive.originalEntries.map(entry => ({ ...entry, side: 'original' as const })),
  ] : []
  const round = selectionRound(run)
  const publicInputs = new Set(publicProbes(run, space.candidate, round).map(p => p.inputDigest))
  const valid = batches.map((b, i) => archive && !archive.summary(b, i).error)
  const examples = archive?.publicInputs.list() ?? []
  let withheld = 0, invalid = 0
  const published = new Map<number, number>()
  const scripts = batches.flatMap((b, i) => {
    if (!valid[i] || !archive) { invalid++; return [] }
    if (!b.publicInput) { withheld++; return [] }
    const bound = archive.publicInputs.resolve(b.publicInput.cite)
    const request = b.variants[0]?.request
    const side = b.side
    const component = (side === archive.primary ? archive.selected() : archive.prior()).find(s => s.name === b.component)
    if (!bound || b.variants.length !== 1 || !request?.inputs || digest(request.inputs) !== digest(bound.inputs) ||
        (request.outputs !== undefined && !Array.isArray(request.outputs)) ||
        !component || request.component !== b.component || request.path !== b.path ||
        !entries.some(e => e.side === side && e.component === b.component && e.path === b.path)) { invalid++; return [] }
    const componentSha256 = componentDigest(component)
    const result = b.results[0], timing = result?.timing
    if (result?.componentSha256 !== undefined && result.componentSha256 !== componentSha256) { invalid++; return [] }
    const input = scriptInputDigest(request)
    const source = b.replay && valid[b.replay - 1] ? batches[b.replay - 1] : undefined
    const replayOf = source && published.get(source.index)
    const match = replayOf && source?.publicInput?.binding === b.publicInput.binding
      ? scriptPair(b, source).comparison?.items[0] : undefined
    const observation = published.size + 1
    published.set(b.index, observation)
    return [{
      observation, example: bound.example,
      source: 'probe_locked_script', revision: run.conversation?.revision ?? 1, round,
      candidate: side === 'original' ? 0 : space.candidate, component: b.component, path: b.path, side, componentSha256,
      ...(publicInputs.has(input) && { inputDigest: input }),
      state: !result ? 'interrupted' : !timing?.sandboxReady ? 'not_started' : timing.timedOut ? 'timeout' : result.ok ? 'completed' : 'error',
      durationMs: timing?.durationMs, limitMs: timing?.limitMs, sandboxReady: timing?.sandboxReady,
      ...scriptDiagnostics(request, result),
      ...(match && source && { replayOf, sameRequest: true,
        sameEntry: source.component === b.component && source.path === b.path,
        sameLimit: !!timing && source.results[0]?.timing?.limitMs === timing.limitMs,
        dependenciesEqual: match.dependenciesEqual, requestedText: match.requestedText }),
    }]
  })
  const { publish } = timingDisclosure()
  const fullAnswerTime = { first: elapsed(run, state, false, publish), repeats: elapsed(run, state, true, publish) }
  return {
    entries, publicExamples: examples.map(e => e.example), scripts, withheld, invalid,
    fullAnswerTime,
  }
}
