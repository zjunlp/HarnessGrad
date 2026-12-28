import { hasServiceChecks } from './service-contract.ts'
import { serviceFacts } from './evaluation/service-evidence.ts'
import type { Answer, Comparison, Run, Verdict } from '../contract.ts'
import type { Execution } from './project-contract.ts'
import type { RequirementChange } from './acceptance-contract.ts'
import { artifactEncoding, deliveryInventory, deliveryPaths, openCollection, fileCoverage, replyMode } from './file-contract.ts'
import { checkTaskEnvironment, contextPass, hostMethod, isEnvironmentMethod, submissionTargets } from './evaluation/environment.ts'
import type { Finding, GradingRecord, Metric } from './evaluation/types.ts'

type Side = 'original' | 'candidate'
type Status = Verdict['status']
type Method = GradingRecord['methods'][number]

// A trial can request observation alone, even in a run with scored cases.
export function isUngradedTrial(row: Comparison) {
  return !!(row.observeOnly || row.sample?.scored === false ||
    row.originalVerdict?.ungraded || row.candidateVerdict?.ungraded)
}

// A later assessment describes an observation and never supplies a predeclared score.
export function criterionTiming(row: Comparison): 'prior' | 'observation' {
  return row.postHocEvaluation || row.sample?.postHoc ? 'observation' : 'prior'
}

function aggregate(statuses: (Status | undefined)[]) {
  if (statuses.includes('fail')) return 'fail'
  if (statuses.includes('uncertain')) return 'uncertain'
  if (statuses.includes('pass')) return 'pass'
}

function statusOf(f: Finding): Status | undefined {
  if (f.invalidCriterion) return 'uncertain'
  if (f.outcome === 'not_applicable' || (f.contextOnly && contextPass(f))) return
  if (f.outcome && f.outcome !== f.status) return 'uncertain'
  return f.status
}

// One requirement can have several explicitly named tests. Older reviews
// have no IDs, so duplicate findings for a single requirement are ambiguous.
export function findingStatus(verdict: Verdict | undefined, requirement: string) {
  if (!verdict?.findings) return
  const matches = verdict.findings.filter((f) => f.requirement === requirement)
  if (
    !matches.length ||
    (matches.length > 1 &&
      (matches.some((f) => !f.id) || new Set(matches.map((f) => f.id)).size !== matches.length))
  )
    return 'uncertain'
  return aggregate(matches.map(statusOf))
}

// For legacy file tasks a matching chat reply says nothing about the files.
// Absent artifact records cannot establish the identity of a submission.
export function sameFiles(a: Answer, b: Answer) {
  const left = a.artifacts
  const right = b.artifacts
  if (!left || !right || (a.extraArtifactCount ?? 0) !== (b.extraArtifactCount ?? 0)) return false
  const names = Object.keys(left)
  return (
    names.length === Object.keys(right).length &&
    names.every(
      (name) =>
        typeof left[name] === 'string' &&
        Object.hasOwn(right, name) &&
        left[name] === right[name] &&
        a.artifactEncodings?.[name] === b.artifactEncodings?.[name],
    )
  )
}

export function unavailable(row: Comparison, side?: Side) {
  const mismatched = (tested: Side) => {
    const binding = (tested === 'original' ? row.originalVerdict : row.candidateVerdict)?.binding
    const execution = row.executionIds?.[tested]
    return binding && (binding.side !== tested || binding.executionId !== execution ||
      (execution && binding.integrity !== 'verified'))
  }
  return (
    !!row.error ||
    (side !== 'candidate' && mismatched('original')) ||
    (side !== 'original' && mismatched('candidate')) ||
    (row.check.scoring && !row.grading?.methods.length) ||
    (side !== 'candidate' && row.originalVerdict?.version && row.originalVerdict.version !== row.grading?.version) ||
    (side !== 'original' && row.candidateVerdict?.version && row.candidateVerdict.version !== row.grading?.version) ||
    (row.grading && row.grading.status !== 'validated')
  )
}

type Reading = {
  requirement?: string
  status?: Status
  metric?: Finding['metric']
  method?: Method
}

// In implicit file tasks Q1 is the aggregate used by scoring controls. The
// observations for an actual submission are the file, inventory and operation
// checks. Older file-only receipts may have retained just the aggregate.
function measuredMethods(row: Comparison, verdict: Verdict) {
  const methods = row.grading?.methods ?? []
  if (row.check.scoring || row.grading?.explicit) return methods
  if (methods.some(m => m.kind === 'service' || m.kind === 'environment') ||
      (row.check.fileTask && verdict.findings && methods.some(m => m.id === '@delivery')))
    return methods.filter(m => !(m.kind === 'files' && m.id === 'Q1'))
}

// Keys distinguish named tests of one requirement from older, unnamed
// findings. Never substitute the whole verdict for a missing named test.
function readings(row: Comparison, verdict: Verdict) {
  const items = new Map<string, Reading>()
  // Console snapshots omit the executable plan. The validated method index
  // and named findings still identify every check, including trace access.
  const methods = measuredMethods(row, verdict)
  if (methods) {
    const findings = new Map<string, Finding | undefined>()
    for (const f of verdict.findings ?? []) {
      if (f.id) findings.set(f.id, findings.has(f.id) ? undefined : f)
    }
    for (const method of methods) {
      const { id, requirement } = method
      const match = findings.get(id)
      const f = match?.requirement === requirement && (!match.kind || match.kind === method.kind) ? match : undefined
      let status = f ? statusOf(f) : 'uncertain'
      if (verdict.binding && !verdict.binding.observations.some(item => item.id === id)) status = 'uncertain'
      if (method.kind === 'environment' && f?.status === 'pass') {
        // A stripped scope flag must not turn readiness into a scored pass.
        const answer = row.originalVerdict === verdict ? row.original : row.candidate
        const report = answer?.environment
        if (answer && report?.components.length) {
          const expected = checkTaskEnvironment(report.id, answer, report.digest, id, row)
          if (report.id !== row.check.fileTask?.environment || expected.status !== f.status ||
              expected.contextOnly !== f.contextOnly) status = 'uncertain'
        } else status = 'uncertain'
      }
      items.set(id, { requirement, method, status, metric: f?.metric })
    }
  } else if (verdict.findings) {
    const covered = row.check.fileTask ? undefined : row.review?.covers ?? row.check.requirements
    const requirements = covered?.length ? covered : verdict.findings.map((f) => f.requirement)
    for (const r of requirements) items.set(r, { requirement: r, status: findingStatus(verdict, r) })
  } else {
    items.set('', { status: verdict.invalidCriterion ? 'uncertain' : verdict.status })
  }
  return items
}

// A profile binds configured inputs. Stateful providers can additionally
// attest the reset they observed, before either harness performed an action.
// Calls, final state and success belong to each answer and may differ.
function sameStart(profile: string | undefined, left: Answer, right: Answer) {
  const a = left.environment, b = right.environment
  if (!a && !b) return !profile
  if (!a || !b || !a.id || a.id !== b.id || (profile && a.id !== profile) ||
      !a.digest || a.digest !== b.digest || !a.components?.length ||
      a.components.length !== b.components?.length) return false
  return a.components.every((item, i) => {
    const other = b.components[i]
    if (!item?.id || !item.type || item.id !== other?.id || item.type !== other.type || item.verifies !== other.verifies) return false
    const reset = item.details?.resetDigest
    if (reset !== other.details?.resetDigest) return false
    return reset === undefined ? item.type !== 'simulation' : typeof reset === 'string' && !!reset
  })
}

export function differentStart(row: Comparison) {
  return !!row.original && !!row.candidate && !sameStart(row.check.fileTask?.environment, row.original, row.candidate)
}

// Compare only inputs visible to this method. In particular a Python test
// with trace access sees ordered kinds and statuses, not names or timestamps.
function sameInput(row: Comparison, method: Method | undefined, a: Answer, b: Answer) {
  const files = row.check.fileTask
  if (!sameStart(files?.environment, a, b)) return false
  if (method?.kind === 'environment' || (!method && files?.environment)) {
    // Latency is measured separately. It cannot justify a scoring difference.
    const host = method && isEnvironmentMethod(method.id) ? hostMethod(method.id) : undefined
    const selected = (answer: Answer) => answer.environment!.components
      .filter(c => !host || !('component' in host) || host.component === c.id)
    const observed = (answer: Answer) => JSON.stringify(selected(answer).map(({ calls, details }) => ({
      details, calls: calls.map(({ sequence, tool, ok, digest }) => ({ sequence, tool, ok, digest })),
    })))
    if (!a.environment || !b.environment || observed(a) !== observed(b)) return false
    const targets = submissionTargets(selected(a))
    if (targets.reply && a.output !== b.output) return false
    if (targets.artifacts && (a.artifacts || b.artifacts) && !sameFiles(a, b)) return false
    if (method) return true
  }
  if (method?.kind === 'service' || (!method && hasServiceChecks(files?.service))) {
    if (!a.service || !b.service || JSON.stringify(serviceFacts(a.service)) !== JSON.stringify(serviceFacts(b.service)))
      return false
    if (method) return true
  } else if (method?.reads?.includes('serviceTrace')) {
    const left = a.service?.calls
    const right = b.service?.calls
    if (!left || !right || a.service?.state !== b.service?.state || left.length !== right.length ||
        left.some((c, i) => c.method !== right[i].method || c.path !== right[i].path || c.status !== right[i].status))
      return false
  }
  const paths = files ? deliveryPaths(files) : []
  if (files && (!method || method.kind === 'files') &&
      replyMode(files) !== 'optional' &&
      !!a.output.trim() !== !!b.output.trim()) return false
  if (!method) return files ? sameFiles(a, b) : a.output === b.output
  if (method.kind !== 'python' && method.kind !== 'files') {
    const sameArtifact = (path: string) => a.artifacts?.[path] === b.artifacts?.[path] &&
      artifactEncoding(files, a, path) === artifactEncoding(files, b, path)
    // Older model methods saw no inventory. Preserve that comparison even
    // when reopening the record in Console without the executable plan.
    if (files && method.kind === 'model' && method.reads?.includes('inventory'))
      return JSON.stringify(deliveryInventory(files, a)) === JSON.stringify(deliveryInventory(files, b)) &&
        method.reads.every(key => key === 'output' ? a.output === b.output :
          !key.startsWith('artifact:') || sameArtifact(key.slice('artifact:'.length)))
    return method.path ? sameArtifact(method.path) : a.output === b.output
  }
  if (method.trace) {
    const left = a.executions ?? []
    const right = b.executions ?? []
    if (
      left.length !== right.length ||
      left.some((e, i) => e.kind !== right[i].kind || e.status !== right[i].status)
    )
      return false
  }
  if (method.kind === 'python' && a.output !== b.output) return false
  if (files && openCollection(files)) return method.kind === 'python'
    ? sameFiles(a, b)
    : JSON.stringify(deliveryInventory(files, a)) === JSON.stringify(deliveryInventory(files, b))
  const extras = (answer: Answer) =>
    (answer.extraArtifactCount ?? 0) +
    Object.keys(answer.artifacts ?? {}).filter((name) => !paths.includes(name)).length
  if (extras(a) !== extras(b)) return false
  return paths.every((path) => {
    if (method.kind === 'files')
      return Object.hasOwn(a.artifacts ?? {}, path) === Object.hasOwn(b.artifacts ?? {}, path)
    return (
      a.artifacts?.[path] === b.artifacts?.[path] &&
      artifactEncoding(files, a, path) === artifactEncoding(files, b, path)
    )
  })
}

function disagreement(a: Reading, b: Reading) {
  if (a.status === 'uncertain' || b.status === 'uncertain') return false
  return a.status !== b.status || (a.metric && b.metric && a.metric.value !== b.metric.value)
}

// Compare complete and partial pairs using the same rule, including across
// replays of this exact check. Retain which tests conflict for metric reports.
export function conflicts(rows: Comparison[], jointFiles?: ReadonlySet<string>, affectedSide?: Side) {
  const disputed = new Map<Comparison, Set<string>>()
  type Prior = { id: string; answer: Answer; reading: Reading; rows: Set<Comparison> }
  const byTest = new Map<string, Map<string, Prior[]>>()
  const inconsistent = new Set<Prior>()
  for (const row of rows) {
    if (row.review && !['accept', 'overlap'].includes(row.review.status)) continue
    for (const side of ['original', 'candidate'] as const) {
      const answer = row[side]
      const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
      if (!answer || !verdict || unavailable(row, side) || verdict.ungraded) continue
      const items = readings(row, verdict)
      if (!measuredMethods(row, verdict) && verdict.findings && !verdict.findings.some(f => f.id)) {
        items.set('', { status: aggregate([...items.values()].map((f) => f.status)) })
      }
      for (const [id, reading] of items) {
        if (reading.status === 'uncertain') continue
        const { method } = reading
        const buckets = byTest.get(id) ?? new Map<string, Prior[]>()
        byTest.set(id, buckets)
        const path = method ? method.path : row.check.fileTask && deliveryPaths(row.check.fileTask)[0]
        const key = method?.kind === 'files' || method?.kind === 'service' || method?.kind === 'environment'
          ? '' : path ? (answer.artifacts?.[path] ?? '') : answer.output
        const choices = buckets.get(key) ?? []
        buckets.set(key, choices)
        // A joint calculation can legitimately grade identical bytes
        // differently when the companion file differs.
        const previous = choices.find((p) => p.reading.method?.dependency === method?.dependency &&
          sameInput(row, method, p.answer, answer) &&
          (!jointFiles?.has(id) || sameFiles(p.answer, answer)))
        const affected = !affectedSide || affectedSide === side
        if (!previous) {
          choices.push({ id, answer, reading, rows: new Set(affected ? [row] : []) })
          continue
        }
        if (affected) previous.rows.add(row)
        if (disagreement(previous.reading, reading)) inconsistent.add(previous)
      }
    }
  }
  for (const { id, rows } of inconsistent) {
    for (const row of rows) {
      const ids = disputed.get(row) ?? new Set<string>()
      disputed.set(row, ids.add(id))
    }
  }
  return disputed
}

// Include every measured attempt of this check. A conflict between one
// side and a repeat leaves a different observation on the other side intact.
export function attemptsOf(row: Comparison) {
  return [row, ...(row.repetitions ?? []).filter(rep => rep.kind === row.kind &&
    rep.observeOnly === row.observeOnly && rep.grading?.version === row.grading?.version &&
    (row.grading?.version || JSON.stringify(rep.check) === JSON.stringify(row.check)))]
}

export function scoringConflict(row: Comparison) {
  return conflicts(attemptsOf(row)).has(row)
}

// The paired comparison must not count a missing test as a gain. A test
// inapplicable to both answers is omitted without creating a gap.
export function differentScope(row: Comparison) {
  if (differentStart(row)) return true
  if (!row.grading || !row.originalVerdict || !row.candidateVerdict) return false
  const omitted = (v: Verdict) =>
    new Set(
      v.findings
        ?.filter((f) => f.outcome === 'not_applicable')
        .map((f) => f.id),
    )
  const before = omitted(row.originalVerdict)
  const after = omitted(row.candidateVerdict)
  return before.size !== after.size || [...before].some((id) => !after.has(id))
}

function effective(row: Comparison, verdict?: Verdict, requirement?: string, disputes?: Set<string>): Status | undefined {
  if (!verdict || verdict.ungraded || isUngradedTrial(row)) return
  const side = row.originalVerdict === verdict ? 'original' : 'candidate'
  if (unavailable(row, side)) return 'uncertain'
  const disputed = disputes ?? conflicts(attemptsOf(row), undefined, side).get(row)
  const target = row.review?.origins?.find(o => o.requirement === requirement)?.delivery
  if (requirement && !verdict.findings) {
    // The literal comparison grades one answer. Only a named criterion or
    // an explicit review binding can identify the condition it checks.
    if (row.check.fileTask || row.check.scoring || row.grading?.explicit) return 'uncertain'
    const reviewed = row.review && ['accept', 'overlap'].includes(row.review.status) &&
      row.review.covers?.includes(requirement)
    // A whole-answer mismatch alone cannot attribute a particular error.
    const specified = row.source === 'user' && row.check.inputSource === 'user' && !row.sample?.delegated
    const literal = row.check.match === 'exact' && (specified || !!row.review?.literalBasis) &&
      row.check.requirements?.length === 1 && row.check.requirements[0] === requirement
    const method = row.grading?.methods.length === 1 ? row.grading.methods[0] : undefined
    if (!reviewed || !(target === 'Q1' || literal ||
        (method?.kind === 'model' && method.requirement === requirement && row.check.requirements?.includes(requirement))))
      return 'uncertain'
  }
  // Only the reviewer's explicit binding locates a task-environment
  // requirement. A sibling file or reply failure says nothing about it.
  if (requirement !== undefined && isEnvironmentMethod(target)) {
    if (row.review?.status !== 'accept' || !row.review.covers?.includes(requirement) ||
        row.review.origins?.some(o => o.delivery === target && o.requirement !== requirement)) return 'uncertain'
    const { id, kind, requirement: title } = hostMethod(target)
    const binding = verdict.binding
    const side = row.originalVerdict === verdict ? 'original' : 'candidate'
    const report = row[side]?.environment
    const findings = verdict.findings?.filter(f => f.id === id)
    if (!report?.components.length || report.id !== row.check.fileTask?.environment ||
        !binding?.executionId || binding.side !== side || binding.integrity !== 'verified' ||
        binding.executionId !== row.executionIds?.[side] || !binding.observations.some(o => o.id === id) ||
        row.grading?.status !== 'validated' || verdict.version !== row.grading.version ||
        !row.grading.methods.some(m => m.id === id && m.kind === kind) ||
        disputed?.has(id) || disputed?.has('') || findings?.length !== 1 ||
        findings[0].kind !== kind || findings[0].requirement !== title)
      return 'uncertain'
    const expected = checkTaskEnvironment(report.id, row[side]!, report.digest, id, row)
    if (expected.contextOnly || findings[0].contextOnly || findings[0].status !== expected.status)
      return 'uncertain'
    const status = statusOf(findings[0])
    if (status !== 'pass') return status
    const states: (Status | undefined)[] = [status]
    for (const [key, reading] of readings(row, verdict))
      if (key !== id && reading.requirement === requirement)
        states.push(disputed?.has(key) ? 'uncertain' : reading.status)
    return aggregate(states)
  }
  const items = readings(row, verdict)
  const states: (Status | undefined)[] = []
  const files = row.check.fileTask
  const scope = files && row.grading && fileCoverage(files, row.grading.methods)
  const inventoryAlone = scope?.onlyPresence && ![...items.values()].some(item =>
    item.method?.kind !== 'files' && item.method?.kind !== 'environment')
  // Built-in methods have host-supplied labels. A reviewed fixed constraint can name
  // the same method by ID. Never use the aggregate or infer a path from prose.
  const bound = target?.startsWith('@file:') || target === '@delivery' || target === '@service' ? target : undefined
  if (bound) {
    const observed = items.get(bound)
    const method = observed?.method
    const side = row.originalVerdict === verdict ? 'original' : 'candidate'
    if (!requirement || row.review?.status !== 'accept' || !row.review.covers?.includes(requirement) ||
        !method || !row.check.fileTask || row.grading?.status !== 'validated' ||
        verdict.version !== row.grading.version || verdict.binding?.side !== side ||
        !verdict.binding.observations.some(o => o.id === bound) ||
        (bound === '@delivery' && method.kind !== 'files') ||
        (bound.startsWith('@file:') && method.path !== bound.slice(6)) ||
        (bound === '@service' && (method.kind !== 'service' || !hasServiceChecks(files?.service) ||
          !row[side]?.service || verdict.binding.integrity !== 'verified' || !verdict.binding.executionId ||
          verdict.binding.executionId !== row.executionIds?.[side])))
      return 'uncertain'
    // A shared rejection cannot locate which of the linked conditions failed.
    if (observed.status === 'fail' &&
        row.review?.origins?.some(o => o.delivery === bound && o.requirement !== requirement))
      return 'uncertain'
  }
  for (const [id, reading] of items) {
    if (requirement !== undefined && reading.requirement !== undefined && reading.requirement !== requirement &&
        id !== bound)
      continue
    // Neither a correct file list nor readiness alone proves the result.
    const status = disputed?.has(id) ? 'uncertain' : reading.status
    if (!requirement && ((reading.method?.kind === 'files' && status === 'pass' && !inventoryAlone) ||
        (reading.method?.kind === 'environment' && !status))) continue
    states.push(status)
  }
  // A reviewed case or plan can name more goals than its methods test.
  // Only a corresponding finding or an explicit delivery binding counts.
  if (!states.length || (disputed?.has('') && requirement === undefined)) return 'uncertain'
  return aggregate(states)
}

export function effectiveStatus(row: Comparison, side: Side, requirement?: string, disputes?: Set<string>) {
  return effective(row, side === 'original' ? row.originalVerdict : row.candidateVerdict, requirement, disputes)
}

// A requested observation is complete when the answer arrives. It never
// supplies a score, and a diagnostic probe cannot stand in for a trial.
export function measurementStatus(row: Comparison, side: Side, read = effectiveStatus, disputes?: Set<string>) {
  if (!row[side] || row.error || row.observeOnly) return 'uncertain'
  if (row.kind === 'development' && row.sample?.scored === false) return 'observed'
  return read(row, side, undefined, disputes) ?? 'uncertain'
}

// The Console also passes a verdict directly when displaying stored results.
export function score(row: Comparison, verdict?: Verdict) {
  return effective(row, verdict)
}

export interface PairedCheck {
  id: string
  label: string
  kind?: Finding['kind']
  before: Status
  after: Status
  change: RequirementChange
}

// A previous candidate can be the control in an in-session comparison.
// Validate the recorded side first. Only the temporary view uses the relative
// roles of this comparison. Keep the source verdict and execution unchanged.
export function comparisonView(after: Comparison, before: Comparison | undefined, control: Side): Comparison {
  const left = (row?: Comparison) => {
    if (!row || unavailable(row, control) ||
        (row.review && !['accept', 'overlap'].includes(row.review.status))) return
    const verdict = control === 'candidate' ? row.candidateVerdict : row.originalVerdict
    return {
      answer: row[control],
      verdict: verdict?.binding && control === 'candidate'
        ? { ...verdict, binding: { ...verdict.binding, side: 'original' as const } }
        : verdict,
      id: row.executionIds?.[control],
      reuse: row.reusedExecutions?.[control],
    }
  }
  const start = left(before)
  // Repeats belong to their own branch. Do not import the other side of a
  // saved pair or invent a correspondence between two lists of repeats.
  const repetitions: Comparison[] = []
  for (const row of before?.repetitions ?? []) {
    const repeat = left(row)
    if (repeat?.answer) repetitions.push({
      ...row, original: repeat.answer, originalVerdict: repeat.verdict,
      candidate: undefined, candidateVerdict: undefined, executionIds: { original: repeat.id },
      reusedExecutions: { original: repeat.reuse },
    })
  }
  for (const row of after.repetitions ?? [])
    if (row.candidate) repetitions.push({ ...row, original: undefined, originalVerdict: undefined })
  return {
    ...after, original: start?.answer, originalVerdict: start?.verdict, repetitions,
    executionIds: { original: start?.id, candidate: after.executionIds?.candidate },
    reusedExecutions: { original: start?.reuse, candidate: after.reusedExecutions?.candidate },
    error: after.error ?? before?.error,
  }
}

// Holding execution conditions constant is separate from the availability
// of a definite grade. A reviewer may inspect both answers without turning
// the pair into a measured improvement.
export function sameComparisonScope(row: Comparison) {
  if (isUngradedTrial(row) || reusedExecution(row, 'original') || reusedExecution(row, 'candidate')) return false
  return !!row.original && !!row.candidate && !!row.originalVerdict && !!row.candidateVerdict &&
    row.originalVerdict.version === row.candidateVerdict.version &&
    (!row.review || ['accept', 'overlap'].includes(row.review.status)) && !differentScope(row)
}

export function sameDeployment(scope?: NonNullable<Run['assessment']>['scope']) {
  return scope === 'unchanged' || scope === 'sourceOnly'
}

// A reused verdict on two freshly produced answers does not imply that
// either execution was reused. A binding, however, records execution reuse.
export function reusedExecution(row: Comparison, side: Side, ticket?: Execution) {
  const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
  return Boolean(row.reusedExecutions?.[side] || ticket?.status === 'reused' ||
    ticket?.reusedFrom || verdict?.binding?.reusedFrom)
}

// Execution versions include input, environment and dependencies. Different
// versions alone cannot establish that the deployed components changed.
export function freshPair(
  row: Comparison, tickets: ReadonlyMap<string, Execution>, assessment?: Run['assessment'], publicCandidate?: Comparison,
) {
  if (assessment?.comparison === 'repeat' || sameDeployment(assessment?.scope) || !sameComparisonScope(row))
    return false
  // Supplemental review can compare a public first answer with a newly
  // commissioned control. Verify each receipt in its actual execution scope.
  if (publicCandidate && (row.kind !== 'validation' || row.source !== 'history' || !row.historyOf ||
      publicCandidate.kind !== 'development' || publicCandidate.source === 'history' ||
      (publicCandidate.caseId ?? publicCandidate.publicCase?.id ?? publicCandidate.sample?.id) !== row.historyOf ||
      row.executionIds?.candidate !== publicCandidate.executionIds?.candidate)) return false
  function fresh(side: Side) {
    const id = row.executionIds?.[side]
    const ticket = id && tickets.get(id)
    const binding = (side === 'original' ? row.originalVerdict : row.candidateVerdict)?.binding
    const scope = side === 'candidate' && publicCandidate ? publicCandidate.kind : row.kind
    if (!ticket || ticket.id !== id || ticket.status !== 'completed' || ticket.side !== side || ticket.scope !== scope ||
        !ticket.input || !ticket.environment || !ticket.version || !ticket.components ||
        reusedExecution(row, side, ticket) ||
        (binding && (binding.side !== side || binding.executionId !== id || binding.integrity !== 'verified')) ||
        (ticket.receipt && (!ticket.receipt.complete || ticket.receipt.version !== ticket.version))) return
    return ticket
  }
  const a = fresh('original'), b = fresh('candidate')
  return !!a && !!b && a.id !== b.id && a.version !== b.version && a.components !== b.components &&
    a.revision === b.revision && a.input === b.input && a.environment === b.environment &&
    a.taskEnvironment === b.taskEnvironment &&
    !(a.receipt && b.receipt && a.receipt.attemptId === b.receipt.attemptId)
}

// Whether the local pair can be compared. Collection-level exclusions
// (a single-version plan, a cross-case dispute) are handled by comparablePairs.
export function pairOutcome(row: Comparison): 'gain' | 'loss' | 'bothPass' | 'bothFail' | 'unresolved' | 'conflict' {
  if (!sameComparisonScope(row)) return 'unresolved'
  if (scoringConflict(row)) return 'conflict'
  const clean = new Set<string>()
  const before = effectiveStatus(row, 'original', undefined, clean)
  const after = effectiveStatus(row, 'candidate', undefined, clean)
  if ((before !== 'pass' && before !== 'fail') || (after !== 'pass' && after !== 'fail')) return 'unresolved'
  if (before === after) return before === 'pass' ? 'bothPass' : 'bothFail'
  return after === 'pass' ? 'gain' : 'loss'
}

export function comparablePair(row: Comparison) {
  const outcome = pairOutcome(row)
  return outcome !== 'unresolved' && outcome !== 'conflict'
}

// A stored check can have its object keys reordered during serialization.
export function sameRecord(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b))
    return false
  const entries = Object.entries(a)
  return entries.length === Object.keys(b).length &&
    entries.every(([key, value]) => Object.hasOwn(b, key) && sameRecord(value, Reflect.get(b, key)))
}

// A transient view for ordinary comparisons only. Keep the two real
// citations, receipts and sample identities separate in storage and reports.
export function supplementalPair(
  after: Comparison, before: Comparison, tickets: ReadonlyMap<string, Execution>, assessment?: Run['assessment'],
) {
  if (!before.historyOf || before.candidate || after.original || before.error || after.error ||
      !before.original || !after.candidate || !before.originalVerdict || !after.candidateVerdict ||
      before.grading?.version !== after.grading?.version || !sameRecord(before.check, after.check) ||
      criterionTiming(before) !== 'prior' || criterionTiming(after) !== 'prior') return
  const row: Comparison = {
    ...before, candidate: after.candidate, candidateVerdict: after.candidateVerdict,
    executionIds: { ...before.executionIds, candidate: after.executionIds?.candidate },
    reusedExecutions: { ...before.reusedExecutions, candidate: after.reusedExecutions?.candidate },
    repetitions: [...before.repetitions ?? [], ...after.repetitions ?? []],
  }
  if (freshPair(row, tickets, assessment, after) && comparablePair(row)) return row
}

// For a released case only. Names and paths stay out of portable assessments.
export function pairedChecks(row: Comparison, partial = false): PairedCheck[] {
  if (partial ? (!sameComparisonScope(row) || unavailable(row)) : !comparablePair(row)) return []
  const disputed = conflicts(attemptsOf(row)).get(row)
  const left = readings(row, row.originalVerdict!)
  const right = readings(row, row.candidateVerdict!)
  const changes: PairedCheck[] = []
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(id), b = right.get(id)
    if (!id || (!a?.status && !b?.status)) continue
    const label = a?.requirement ?? b?.requirement
    if (!label) continue
    const before = a?.status ?? 'uncertain'
    const after = b?.status ?? 'uncertain'
    const change = disputed?.has(id) || before === 'uncertain' || after === 'uncertain' || a?.requirement !== b?.requirement
      ? 'unknown' : before === after ? 'unchanged' : before === 'fail' ? 'fixed' : 'regressed'
    changes.push({ id, label, kind: a?.method?.kind ?? b?.method?.kind, before, after, change })
  }
  return changes
}

export interface MetricPair extends Metric {
  id: string
  before: number
  after: number
  // Always candidate minus baseline, including for lower-is-better measures.
  delta: number
}

export function metricPairs(row: Comparison): MetricPair[] {
  if (
    !row.original ||
    !row.candidate ||
    !row.originalVerdict ||
    !row.candidateVerdict ||
    !row.grading ||
    differentStart(row) ||
    unavailable(row) ||
    (row.review && !['accept', 'overlap'].includes(row.review.status))
  )
    return []
  const disputed = conflicts(attemptsOf(row)).get(row)
  const before = readings(row, row.originalVerdict)
  const after = readings(row, row.candidateVerdict)
  const pairs: MetricPair[] = []
  for (const [id, left] of before) {
    const right = after.get(id)
    if (
      disputed?.has(id) ||
      !left.status ||
      left.status === 'uncertain' ||
      !right?.status ||
      right.status === 'uncertain' ||
      !left.metric ||
      !right.metric
    )
      continue
    const { name, unit, direction, value: a } = left.metric
    const { value: b } = right.metric
    const agreed = (m: Metric) => m.name === name && m.unit === unit && m.direction === direction
    const spec = row.check.scoring?.criteria.find((c) => c.id === id)?.metric
    if (!agreed(right.metric) || (row.check.scoring && (!spec || !agreed(spec)))) continue
    if (!Number.isFinite(b - a)) continue
    pairs.push({ id, name, unit, direction, before: a, after: b, delta: b - a })
  }
  return pairs
}
