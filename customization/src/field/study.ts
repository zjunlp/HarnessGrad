// A study records what happened. It does not grant permission, pick a
// candidate, invent a passing score, or decide if the sample is sufficient.
import { createHash } from 'node:crypto'
import type { FileReuse } from './types.ts'

export type Outcome = 'pass' | 'fail' | 'unknown'
export type Observation = {
  check: string
  method: string
  kind: 'measurement' | 'judgment'
  outcome: Outcome
  detail: string
  ref?: string
  sha256?: string
}

export type Trial = {
  id: string
  subject: string
  scenario: string
  family: string
  source: 'development' | 'heldOut' | 'exploration' | 'regression'
  // The recorder, not the candidate, binds this to identical execution
  // inputs, observer permissions and starting state.
  pair?: string
  fileReuse?: FileReuse
  observations: Observation[]
}

export type Entry =
  | { type: 'trial'; trial: Trial }
  | { type: 'inspect'; trial: string; observation: Observation; replaces?: string; reason: string }
  | { type: 'withdraw'; check: string; method: string; reason: string; ref: string }
  | { type: 'expose'; scenarios: string[]; reason: string }

// Methods are registered per question in a trusted commissioning step.
// No observation can promote itself to the user-specified test.
// Optional observations remain visible and citable. Turning a diagnostic
// into a criterion requires a new scope and cannot change the old advice.
export type Question = { check: string; methods: string[]; contextOnly?: true }
export type Scope = {
  request: string
  subject: string
  questions: Question[]
  against?: string
  // If specified this is the original input population, not just the
  // list the actor chose to finish.
  scenarios?: string[]
}
type Status = Outcome | 'conflict'
type Fact = Observation & { id: string; replaced?: string; reason?: string }
type Row = { trial: Omit<Trial, 'observations'>; facts: Fact[]; seenInDevelopment: boolean }
type Decision = { check: string; state: Status; used: string[]; excluded: { id: string; reason: string }[]; counter: string[] }

export function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function label(s: string) {
  return typeof s === 'string' && !!s.trim()
}

function labels(values: string[]) {
  return Array.isArray(values) && values.length > 0 && values.every(label) && new Set(values).size === values.length
}

function fact(id: string, input: Observation, reason?: string): Fact {
  ensure(label(input?.check) && label(input?.method) && label(input?.detail) &&
    (input.ref === undefined || label(input.ref)) &&
    (input.sha256 === undefined || (input.ref && /^[a-f0-9]{64}$/.test(input.sha256))) &&
    ['measurement', 'judgment'].includes(input.kind) && ['pass', 'fail', 'unknown'].includes(input.outcome),
  'Invalid observation')
  const { check, method, kind, outcome, detail, ref, sha256 } = input
  const data = [id, check, method, kind, outcome, detail, ref, reason]
  if (sha256) data.push(sha256)
  return { id: fingerprint(data), check, method, kind, outcome, detail, ref, sha256, reason }
}

function state(items: Status[]): Status {
  if (items.includes('fail')) return 'fail'
  if (items.includes('conflict')) return 'conflict'
  return !items.length || items.includes('unknown') ? 'unknown' : 'pass'
}

function resolve(facts: Fact[], q: Question, withdrawals: Map<string, string>): Decision {
  const used: string[] = [], excluded: Decision['excluded'] = []
  const counter: string[] = []
  const results = new Set<Outcome>()
  for (const f of facts) {
    if (f.check !== q.check) continue
    const problem = withdrawals.get(JSON.stringify([f.check, f.method]))
    const unavailable = f.replaced ? 'superseded ' + f.replaced : problem ? 'withdrawn ' + problem :
      !q.methods.includes(f.method) ? 'outside scope' : !f.ref ? 'missing evidence' : undefined
    if (unavailable) {
      excluded.push({ id: f.id, reason: unavailable })
      if (!f.replaced && !problem && f.outcome === 'fail') counter.push(f.id)
    } else {
      used.push(f.id)
      results.add(f.outcome)
    }
  }
  const pass = results.has('pass'), fail = results.has('fail')
  return { check: q.check, used, excluded, counter, state: pass && fail ? 'conflict' : fail ? 'fail' : pass ? 'pass' : 'unknown' }
}

export function study(entries: Entry[]) {
  const rows = new Map<string, Row>()
  const withdrawals = new Map<string, string>()
  const exposed = new Set<string>()
  const development = new Set<string>()
  for (const event of entries) {
    if (event.type === 'trial') {
      const { id, subject, scenario, family, source, pair, observations, fileReuse } = event.trial
      ensure([id, subject, scenario, family].every(label) && (!pair ? pair === undefined : label(pair)) &&
        (fileReuse === undefined || ['development', 'review', 'reserved'].includes(fileReuse)) &&
        Array.isArray(observations) && ['development', 'heldOut', 'exploration', 'regression'].includes(source), 'Invalid trial')
      ensure(!rows.has(id), 'Duplicate trial')
      const facts = observations.map(o => fact(id, o))
      ensure(new Set(facts.map(f => f.id)).size === facts.length, 'Duplicate observation')
      // A later relabelling cannot make a known development input fresh.
      // Disclosure between independent rounds is supplied by the recorder.
      if (source === 'development') development.add(scenario)
      rows.set(id, { trial: { id, subject, scenario, family, source, pair, ...(fileReuse && { fileReuse }) }, facts,
        seenInDevelopment: development.has(scenario) })
    } else if (event.type === 'inspect') {
      const row = rows.get(event.trial)
      ensure(row && label(event.reason), 'Recheck needs a trial and explanation')
      const next = fact(event.trial, event.observation, event.reason)
      ensure(!row.facts.some(f => f.id === next.id), 'Duplicate recheck')
      if (event.replaces !== undefined) {
        const prior = row.facts.find(f => f.id === event.replaces)
        ensure(prior && !prior.replaced && prior.check === next.check && next.ref, 'Replacement must cite the same trial and question')
        prior.replaced = next.id
      }
      row.facts.push(next)
    } else if (event.type === 'withdraw') {
      ensure([event.check, event.method, event.ref, event.reason].every(label), 'Missing counterexample')
      const key = JSON.stringify([event.check, event.method])
      ensure(!withdrawals.has(key), 'Already withdrawn')
      withdrawals.set(key, event.reason + ' #' + fingerprint(event.ref))
    } else if (event.type === 'expose') {
      ensure(labels(event.scenarios) && label(event.reason), 'Missing disclosure context')
      for (const scenario of event.scenarios) exposed.add(scenario)
    } else throw new Error('Unknown event')
  }
  return (scope: Scope) => {
    ensure(label(scope.request) && label(scope.subject) &&
        (!scope.against ? scope.against === undefined : label(scope.against) && scope.against !== scope.subject) &&
        Array.isArray(scope.questions) && labels(scope.questions.map(q => q.check)) &&
        scope.questions.every(q => labels(q.methods) && (q.contextOnly === undefined || q.contextOnly === true)) &&
        scope.questions.some(q => !q.contextOnly) &&
        (scope.scenarios === undefined || labels(scope.scenarios)), 'Invalid scope')
    const selected = Array.from(rows.values()).filter(({ trial: t }) =>
      (t.subject === scope.subject || t.subject === scope.against) &&
      (!scope.scenarios || scope.scenarios.includes(t.scenario)))
    const evidence = selected.map(({ trial, facts, seenInDevelopment }) => {
      const findings = scope.questions.map(q => ({ ...resolve(facts, q, withdrawals), contextOnly: q.contextOnly }))
      return {
        // A mechanical reuse screen. Only the reviewer can establish new requirement coverage.
        ...trial, eligibleAsUnseen: trial.source === 'heldOut' && !trial.fileReuse && !seenInDevelopment && !exposed.has(trial.scenario),
        facts: facts.filter(f => scope.questions.some(q => f.check === q.check)), findings,
        state: state(findings.filter((_, i) => !scope.questions[i].contextOnly).map(f => f.state)),
      }
    })
    const tested = evidence.filter(t => t.subject === scope.subject)
    const missing = scope.scenarios?.filter(id => !tested.some(t => t.scenario === id)) ?? []
    // Missing controls are not failures. Keep the expected population
    // separate from the set of claims that have a matched comparison.
    const pairs: {
      candidate: string; baseline: string; scenario: string; before: Status; after: Status
      questions: { check: string; before: Status; after: Status; contextOnly?: true }[]
    }[] = []
    if (scope.against) {
      const keys = new Set(evidence.map(t => t.pair).filter(Boolean))
      for (const key of keys) {
        const related = evidence.filter(t => t.pair === key)
        const chosen = related.find(t => t.subject === scope.subject)
        const other = related.find(t => t.subject === scope.against)
        if (!other || !chosen || related.length !== 2 || chosen.scenario !== other.scenario ||
            chosen.family !== other.family) continue
        pairs.push({
          before: other.state, after: chosen.state,
          candidate: chosen.id, baseline: other.id, scenario: chosen.scenario,
          questions: chosen.findings.map((f, i) => ({
            check: f.check, before: other.findings[i].state, after: f.state, ...(f.contextOnly && { contextOnly: f.contextOnly }),
          })),
        })
      }
    }
    const counts = (status: Status) => tested.filter(t => t.state === status).length
    const matched = new Set(pairs.flatMap(p => [p.candidate, p.baseline]))
    const unpaired = scope.against ? evidence.filter(t => !matched.has(t.id)).map(t => t.id) : []
    const withoutControl = !scope.against ? [] : [...new Set(scope.scenarios ?? tested.map(t => t.scenario))]
      .filter(s => !pairs.some(c => c.scenario === s))
    const summary = {
      attempts: tested.length, scenarios: new Set(tested.map(t => t.scenario)).size,
      unseen: new Set(tested.filter(t => t.eligibleAsUnseen).map(t => t.scenario)).size,
      pass: counts('pass'), fail: counts('fail'), conflict: counts('conflict'), unknown: counts('unknown'),
    }
    // New counterexamples invalidate advice even if the agent never cited
    // them. Changes unrelated to the scope do not invalidate it.
    return { revision: fingerprint([scope, evidence]), scope: structuredClone(scope),
      summary, missing, unpaired, pairs, withoutControl, evidence: structuredClone(evidence) }
  }
}

export type Report = ReturnType<ReturnType<typeof study>>
