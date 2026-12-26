import { hasServiceChecks } from './service-contract.ts'
import type { Answer, Comparison, Verdict } from '../contract.ts'
import type { RequirementChange } from './acceptance-contract.ts'
import { deliveryInventory, deliveryPaths, replyMode } from './file-contract.ts'
import { checkTaskEnvironment, contextPass, hostMethod, isEnvironmentMethod, submissionTargets } from './evaluation/environment.ts'
import type { Finding, GradingRecord, Metric } from './evaluation/types.ts'

type Side = 'original' | 'candidate'
type Status = Verdict['status']
type Method = GradingRecord['methods'][number]

export function invalidFor(row: Comparison, requirement?: string) {
  const review = row.reassessment
  if (review?.outcome !== 'invalid') return false
  const { affected } = review
  const covered = row.review?.covers ?? row.check.requirements
  // With whole-answer grading the ruling can omit item labels. Its scope
  // still ends at the originally reviewed checks on this input.
  if (!affected?.length) return requirement === undefined || !covered?.length || covered.includes(requirement)
  if (requirement !== undefined) return affected.includes(requirement)
  return !!covered?.length && covered.every((r) => affected.includes(r))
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

export function unavailable(row: Comparison) {
  const ruling = row.reassessment
  const revision = row.revisions?.at(-1)?.status
  return (
    !!row.error ||
    ruling?.outcome === 'unresolved' ||
    ruling?.pendingGrade ||
    ruling?.pendingRuling ||
    revision === 'reviewing' ||
    revision === 'approved' ||
    revision === 'unresolved' ||
    (row.check.scoring && !row.grading?.methods.length) ||
    (row.originalVerdict?.version && row.originalVerdict.version !== row.grading?.version) ||
    (row.candidateVerdict?.version && row.candidateVerdict.version !== row.grading?.version) ||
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
      if (invalidFor(row, requirement)) continue
      const match = findings.get(id)
      const f = match?.requirement === requirement && (!match.kind || match.kind === method.kind) ? match : undefined
      let status = f ? statusOf(f) : 'uncertain'
      if (method.kind === 'environment' && f?.status === 'pass') {
        // A stripped scope flag must not turn readiness into a scored pass.
        const answer = row.originalVerdict === verdict ? row.original : row.candidate
        const report = answer?.environment
        if (answer && report?.components.some(c => c.verifies)) {
          const expected = checkTaskEnvironment(report.id, answer, report.digest, id, row)
          if (report.id !== row.check.fileTask?.environment || expected.status !== f.status ||
              expected.contextOnly !== f.contextOnly) status = 'uncertain'
        }
      }
      items.set(id, { requirement, method, status, metric: f?.metric })
    }
  } else if (verdict.findings) {
    const covered = row.check.fileTask ? undefined : row.review?.covers ?? row.check.requirements
    const requirements = covered?.length ? covered : verdict.findings.map((f) => f.requirement)
    for (const r of requirements) {
      if (!invalidFor(row, r)) items.set(r, { requirement: r, status: findingStatus(verdict, r) })
    }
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
  if (method?.kind === 'service' || method?.reads?.includes('serviceTrace') || (!method && hasServiceChecks(files?.service))) {
    const left = a.service?.calls
    const right = b.service?.calls
    if (!left || !right || a.service?.state !== b.service?.state || left.length !== right.length ||
        left.some((c, i) => c.method !== right[i].method || c.path !== right[i].path || c.status !== right[i].status))
      return false
    if (method?.kind === 'service') return true
  }
  const paths = files ? deliveryPaths(files) : []
  if (files && (!method || method.kind === 'files') &&
      replyMode({ outputs: paths, reply: files.reply }) !== 'optional' &&
      !!a.output.trim() !== !!b.output.trim()) return false
  if (!method) return files ? sameFiles(a, b) : a.output === b.output
  if (method.kind !== 'python' && method.kind !== 'files') {
    const sameArtifact = (path: string) => a.artifacts?.[path] === b.artifacts?.[path] &&
      (a.artifactEncodings?.[path] ?? files?.encodings?.[path]) ===
        (b.artifactEncodings?.[path] ?? files?.encodings?.[path])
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
  const extras = (answer: Answer) =>
    (answer.extraArtifactCount ?? 0) +
    Object.keys(answer.artifacts ?? {}).filter((name) => !paths.includes(name)).length
  if (extras(a) !== extras(b)) return false
  return paths.every((path) => {
    if (method.kind === 'files')
      return Object.hasOwn(a.artifacts ?? {}, path) === Object.hasOwn(b.artifacts ?? {}, path)
    return (
      a.artifacts?.[path] === b.artifacts?.[path] &&
      (a.artifactEncodings?.[path] ?? files?.encodings?.[path]) ===
        (b.artifactEncodings?.[path] ?? files?.encodings?.[path])
    )
  })
}

function disagreement(a: Reading, b: Reading) {
  if (a.status === 'uncertain' || b.status === 'uncertain') return false
  return a.status !== b.status || (a.metric && b.metric && a.metric.value !== b.metric.value)
}

// Compare complete and partial pairs using the same rule, including across
// replays of this exact check. Retain which tests conflict for metric reports.
export function conflicts(rows: Comparison[], jointFiles?: ReadonlySet<string>) {
  const disputed = new Map<Comparison, Set<string>>()
  type Prior = { id: string; answer: Answer; reading: Reading; rows: Set<Comparison> }
  const byTest = new Map<string, Map<string, Prior[]>>()
  const inconsistent = new Set<Prior>()
  for (const row of rows) {
    if (
      unavailable(row) ||
      invalidFor(row) ||
      (row.review && !['accept', 'overlap'].includes(row.review.status))
    )
      continue
    for (const side of ['original', 'candidate'] as const) {
      const answer = row[side]
      const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
      if (!answer || !verdict) continue
      const items = readings(row, verdict)
      if (!row.check.scoring && !row.grading?.explicit && verdict.findings) {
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
        const previous = choices.find((p) => sameInput(row, method, p.answer, answer) &&
          (!jointFiles?.has(id) || sameFiles(p.answer, answer)))
        if (!previous) {
          choices.push({ id, answer, reading, rows: new Set([row]) })
          continue
        }
        previous.rows.add(row)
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

export function scoringConflict(row: Comparison) {
  return !!row.original && !!row.candidate && conflicts([row]).has(row)
}

// The paired comparison must not count a missing test as a gain. A test
// inapplicable to both answers is omitted without creating a gap.
export function differentScope(row: Comparison) {
  if (differentStart(row)) return true
  if (!row.grading || !row.originalVerdict || !row.candidateVerdict) return false
  const omitted = (v: Verdict) =>
    new Set(
      v.findings
        ?.filter((f) => f.outcome === 'not_applicable' && !invalidFor(row, f.requirement))
        .map((f) => f.id),
    )
  const before = omitted(row.originalVerdict)
  const after = omitted(row.candidateVerdict)
  return before.size !== after.size || [...before].some((id) => !after.has(id))
}

function effective(row: Comparison, verdict?: Verdict, requirement?: string, disputes?: Set<string>): Status | undefined {
  if (!verdict || invalidFor(row, requirement)) return
  if (unavailable(row)) return 'uncertain'
  const disputed = disputes ?? (row.original && row.candidate ? conflicts([row]).get(row) : undefined)
  if (requirement && !verdict.findings && row.check.fileTask && !row.check.scoring && !row.grading?.explicit) {
    // A legacy file receipt can attest to the reviewed *whole* delivery.
    // It cannot locate a rejected file, or support an unreviewed condition.
    const covered = row.review?.covers ?? row.check.requirements
    if (!covered?.includes(requirement) || verdict.status !== 'pass') return 'uncertain'
  }
  // Only the reviewer's explicit binding locates a task-environment
  // requirement. A sibling file or reply failure says nothing about it.
  const target = row.review?.origins?.find(o => o.requirement === requirement)?.delivery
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
  // Built-in file methods name paths. A reviewed fixed constraint can name
  // the same method by ID. Never use the aggregate or infer a path from prose.
  const bound = target?.startsWith('@file:') || target === '@delivery' ? target : undefined
  if (bound) {
    const observed = items.get(bound)
    const method = observed?.method
    const side = row.originalVerdict === verdict ? 'original' : 'candidate'
    if (!requirement || row.review?.status !== 'accept' || !row.review.covers?.includes(requirement) ||
        !method || !row.check.fileTask || row.grading?.status !== 'validated' ||
        verdict.version !== row.grading.version || verdict.binding?.side !== side ||
        !verdict.binding.observations.some(o => o.id === bound) ||
        (bound === '@delivery' ? method.kind !== 'files' : method.path !== bound.slice(6)))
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
    if (!requirement && ((reading.method?.kind === 'files' && status === 'pass') ||
        (reading.method?.kind === 'environment' && !status))) continue
    states.push(status)
  }
  // An implicitly graded delivery can witness only requirements the reviewer
  // linked before execution. A failed delivery cannot identify which of those
  // requirements failed. It must not turn every sibling check into a repair.
  const scoped = (row.originalVerdict === verdict ? row.original : row.candidate)?.environment?.components.some(c => c.verifies)
  if (requirement && !states.length && !scoped && row.check.fileTask && !row.check.scoring && !row.grading?.explicit &&
      (row.review?.covers ?? row.check.requirements)?.includes(requirement) &&
      effective(row, verdict, undefined, disputed) === 'pass') return 'pass'
  if (!states.length || (disputed?.has('') && requirement === undefined)) return 'uncertain'
  return aggregate(states)
}

export function effectiveStatus(row: Comparison, side: Side, requirement?: string, disputes?: Set<string>) {
  return effective(row, side === 'original' ? row.originalVerdict : row.candidateVerdict, requirement, disputes)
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

// Holding execution conditions constant is separate from the availability
// of a definite grade. A reviewer may inspect both answers without turning
// the pair into a measured improvement.
export function sameComparisonScope(row: Comparison) {
  return !!row.original && !!row.candidate && !!row.originalVerdict && !!row.candidateVerdict &&
    row.originalVerdict.version === row.candidateVerdict.version &&
    (!row.review || ['accept', 'overlap'].includes(row.review.status)) && !differentScope(row)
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

// For a released case only. Names and paths stay out of portable assessments.
export function pairedChecks(row: Comparison): PairedCheck[] {
  if (!comparablePair(row)) return []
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
    const change = before === 'uncertain' || after === 'uncertain' || a?.requirement !== b?.requirement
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
    invalidFor(row) ||
    (row.review && !['accept', 'overlap'].includes(row.review.status))
  )
    return []
  const disputed = conflicts([row]).get(row)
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
