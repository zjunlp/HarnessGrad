import { usesDailyRequest } from './usage-scenarios.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Comparison, FileTask, Run } from '../contract.ts'
import { criterionTiming, effectiveStatus } from './assessment-score.ts'
import { controlEvidence } from './evaluation-contract.ts'
import { digest, taskInput } from './execution.ts'
import { exposedInputs } from './field/input-history.ts'
import {
  conditionTitle, type AcceptanceCondition, type ContrastStatus, type RequirementOrigin, type ReviewContrast,
} from './acceptance-contract.ts'
import { matchesReview } from './evaluation/review-binding.ts'
import { fileChanges } from './evaluation/file-contrasts.ts'
import { environmentMethod, isEnvironmentMethod } from './evaluation/environment.ts'
import { deliveryPaths } from './file-contract.ts'
import { caseKey } from './records.ts'

export { findingStatus } from './assessment-score.ts'

// Identical prompts do not establish that two versions faced the same
// grading contract. Older pairs have the check but no recorded version.
export function sameCheck(a: Comparison, b: Comparison) {
  return a.grading?.version === b.grading?.version && isDeepStrictEqual(a.check, b.check)
}

export function samePublicCase(a: Comparison, b: Comparison) {
  return a.source === b.source && a.caseId === b.caseId &&
    isDeepStrictEqual(a.publicCase, b.publicCase) && sameCheck(a, b)
}

export function binary(task?: FileTask) {
  return !!task?.encodings && Object.keys(task.encodings).length > 0
}

type Side = 'original' | 'candidate'

export function originContrasts(origin?: RequirementOrigin) {
  return origin?.contrasts ?? []
}

function target(row: Comparison, requirement: string, id: string) {
  const method = row.grading?.methods.find((m) => m.id === id)
  if (!method || row.grading?.status !== 'validated') return
  if (id.startsWith('@file:')) return method.path === id.slice(6) ? method : undefined
  if (id === '@delivery') return method.kind === 'files' ? method : undefined
  if (id === '@service') return method.kind === 'service' ? method : undefined
  if (method.requirement === requirement ||
      (id === 'Q1' && !row.check.scoring && row.review?.covers?.length === 1)) return method
}

// A content contrast can establish detection on the complete submission.
// This does not give Q1 the authority to locate a single failed requirement.
function controlTarget(
  row: Comparison, title: string, link: Pick<ReviewContrast, 'criterion' | 'targets'>,
) {
  // Simulated controls never receive a sealed service or environment report.
  if (isEnvironmentMethod(link.criterion) || link.criterion === '@service') return
  const method = target(row, title, link.criterion)
  if (method) return method
  if (link.criterion !== 'Q1' || !row.check.fileTask ||
      row.check.scoring || row.grading?.explicit || row.grading?.status !== 'validated') return
  if (matchesReview(row) && link.targets?.every(id =>
      id.startsWith('@file:') && target(row, title, id)))
    return row.grading.methods.find(m => m.id === 'Q1' && m.kind === 'files')
}

// This measures only the grader's response to two submissions. The reviewer
// separately judges what the difference means for the task.
export function contrastStatus(row: Comparison, origin: RequirementOrigin, link: ReviewContrast): ContrastStatus {
  const requirement = origin.requirement
  const { criterion, positive, negative } = link
  const method = controlTarget(row, requirement, link)
  const grading = row.grading
  if (!method || !grading) return 'unverified'
  if (!matchesReview(row) || !origin.contrasts?.includes(link)) return 'unverified'
  const controls = row.review?.controls ?? []
  const good = controls[positive - 1]
  const bad = controls[negative - 1]
  if (!good || !bad) return 'unverified'
  if (positive === negative) return 'indistinguishable'
  const edits = link.changes ?? (row.check.fileTask ? fileChanges(row.check, good, bad) : [])
  const changed = edits.filter(edit => edit.kind !== 'equivalent').map(edit => edit.path)
  const changedOutput = (good.output ?? '') !== (bad.output ?? '')
  const changedTrace = !!method.trace && !isDeepStrictEqual(good.executions ?? [], bad.executions ?? [])
  const changes = changed.length + Number(changedOutput) + Number(changedTrace)
  let visible = changedOutput
  if (criterion === '@delivery') {
    visible = !!good.output?.trim() !== !!bad.output?.trim() ||
      changed.some((path) => Object.hasOwn(good.artifacts ?? {}, path) !== Object.hasOwn(bad.artifacts ?? {}, path))
  } else if (method.path) visible = changed.includes(method.path)
  else if (method.kind === 'python' || method.kind === 'files') visible = changes > 0
  // Seeing a name in the inventory does not exercise a content criterion.
  if (method.kind === 'model')
    visible ||= edits.some(edit => (edit.kind === 'content' || edit.kind === 'empty') &&
      method.reads?.includes('artifact:' + edit.path))
  if (!visible) return 'indistinguishable'
  const record = grading
  const offset = row.check.scoring?.tests?.length ?? 0
  // A one-based position alone cannot identify the executed control.
  for (const index of [positive, negative]) {
    const receipt = record.checks[index - 1 + offset]
    if (!receipt?.sample) return 'unverified'
    if (receipt.sample !== digest({ test: controls[index - 1], source: receipt.source }) ||
        digest(receipt.expected) !== digest(controls[index - 1].expected))
      return 'unverified'
  }
  if (criterion === 'Q1' && method.kind === 'files' && (row.review?.covers?.length ?? 0) > 1) {
    const ids = changed.map(path => '@file:' + path)
    if (!ids.length || !isDeepStrictEqual([...(link.targets ?? [])].sort(), [...ids].sort()))
      return 'unverified'
    // The summary may reject a delivery even when a second changed file
    // remains valid. Attribute a rejection only to observed failing checks.
    const before = record.checks[positive + offset - 1]
    const after = record.checks[negative + offset - 1]
    if (before?.actual['@delivery'] !== 'pass' || after?.actual['@delivery'] !== 'pass' ||
        !ids.some(id => before.actual[id] === 'pass' && after.actual[id] === 'fail' &&
        after.triggered?.includes(id))) return 'unverified'
  }
  const observed = controlEvidence(record, criterion)
  if (!observed.positive.includes(positive + offset)) return 'unverified'
  if (observed.joint.includes(negative + offset)) {
    // Omitting one file necessarily triggers its own check as well as the
    // inventory. These are two observations of a single missing path.
    const missing = edits.find(e => e.kind === 'missing')
    const triggered = record.checks[negative + offset - 1].triggered
    if (criterion === '@delivery' && changes === 1 && missing &&
        triggered?.every(id => id === '@delivery' || id === '@file:' + missing.path || id === 'Q1'))
      return 'verified'
    return 'joint'
  }
  if (!observed.negative.includes(negative + offset)) return 'unverified'
  // Multiple changed files are joint evidence only after the target rejected
  // the wrong delivery. Input differences alone never attest to a rejection.
  return changes > 1 || (method.kind === 'files' && criterion === 'Q1') ? 'joint' : 'verified'
}

// Reusing a prescribed header in the prompt need not reuse the actual output.
// Check the reviewed binding and, after execution, the actual measurement.
function fixedDelivery(row: Comparison, title: string, origin: RequirementOrigin | undefined, side: Side | 'preflight') {
  if (row.kind !== 'validation' || row.source === 'history' || row.review?.status !== 'accept' ||
      row.error || row.grading?.status !== 'validated') return false
  // Older reviews stored a veto on new material only in the coverage subset.
  // A repeated instruction can still be checked against a fresh submission.
  const fresh = origin?.method === 'original' || (origin?.method === 'derived' && origin.transformation)
  if (origin?.independent === false ||
      (fresh && row.review.independentCoverage && !row.review.independentCoverage.includes(title))) return false
  const methods = row.grading.methods
  const named = methods.filter((m) => m.requirement === title)
  const id = origin?.delivery ?? (named.length === 1 ? named[0].id : undefined)
  if (!id) return false
  if (isEnvironmentMethod(id)) {
    // The profile is shared by many tasks. Only a reviewer-bound, fresh
    // input for this constraint can support a new environment observation.
    if (!row.check.fileTask?.environment || origin?.delivery !== id ||
        origin.method !== 'original' || !origin.records.length || !row.review.independentCoverage?.includes(title) ||
        !methods.some(m => m.id === id && m.kind === environmentMethod.kind) || !matchesReview(row)) return false
    if (side === 'preflight') return true
    const answer = row[side]
    const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
    if (!answer || verdict?.binding?.answerSha256 !== digest(answer)) return false
    const status = effectiveStatus(row, side, title)
    return status === 'pass' || status === 'fail'
  }
  const method = target(row, title, id)
  if (!method || (id === '@delivery' && !row.check.fileTask)) return false
  if (origin?.delivery && (id.startsWith('@file:') || id === '@delivery' || id === '@service') && !matchesReview(row))
    return false
  if (method.path && row.check.fileTask?.encodings?.[method.path] && method.kind !== 'bytes') return false
  if (side === 'preflight') return true
  const answer = row[side]
  const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
  const status = effectiveStatus(row, side, title)
  if (!answer || !verdict || (status !== 'pass' && status !== 'fail') ||
      (verdict.binding && (verdict.binding.side !== side || verdict.binding.answerSha256 !== digest(answer)))) return false
  if (method.kind === 'bytes' && (verdict.version !== row.grading.version ||
      !verdict.binding?.observations.some(item => item.id === id))) return false
  const finding = verdict.findings?.find((f) => f.id === id)
  // An aggregate failure does not identify the constraint that failed.
  if (!finding && (verdict.findings || status !== 'pass')) return false
  if (finding?.invalidCriterion || (finding?.outcome && finding.outcome !== finding.status)) return false
  if (finding?.status === 'fail') return true
  if (finding && finding.status !== 'pass') return false
  if (method.kind === 'service') return !!answer.service && verdict.binding?.integrity === 'verified'
  const files = answer.artifacts ?? {}
  const delivered = (path: string) => Object.hasOwn(files, path) && typeof files[path] === 'string'
  if (method.path) return delivered(method.path)
  const paths = row.check.fileTask && deliveryPaths(row.check.fileTask)
  if (method.kind === 'files' || (method.kind === 'python' && paths?.length))
    return !!paths?.length && paths.every(delivered)
  return !!answer.output.trim()
}

// Older reviews identify covered requirements only. An explicit empty
// subset, unlike an omitted field, grants no independent scenario credit.
export function independentRequirements(
  row: Comparison, conditions?: AcceptanceCondition[], side: Side | 'preflight' = row.candidate ? 'candidate' : 'original',
) {
  if (criterionTiming(row) !== 'prior' || row.source === 'history' || row.review?.status === 'overlap') return []
  const { covers, independentCoverage, origins } = row.review ?? {}
  if (!covers) return independentCoverage || binary(row.check.fileTask) ? [] : undefined
  const graded = [row.originalVerdict, row.candidateVerdict]
  const omitted = graded.some((v) => v?.findings?.some((f) => f.outcome === 'not_applicable'))
  return covers.filter((r) => {
    if (conditions?.some(c => c.dailyRequest && conditionTitle(c) === r &&
        !usesDailyRequest(row.check, c.dailyRequest))) return false
    const origin = origins?.find((o) => o.requirement === r)
    if (origin?.independent === false) return false
    if (isEnvironmentMethod(origin?.delivery) ||
        conditions?.some((c) => c.verification === 'fixed' && c.kind === 'behavior' && conditionTitle(c) === r))
      return fixedDelivery(row, r, origin, side)
    const transformed = origin?.method === 'derived' &&
      origin.transformation?.trim() && independentCoverage?.includes(r)
    if (origins && (!origin?.records.length || (origin.method !== 'original' && !transformed))) return false
    if (independentCoverage && !independentCoverage.includes(r)) return false
    // A binary attachment has an input identity even when the reviewer can
    // see only its metadata. Its digest cannot by itself explain its contents.
    if (binary(row.check.fileTask)) {
      const readable = origin?.records.some(({ source }) =>
        !source.startsWith('inputs/') || !row.check.fileTask?.encodings?.[source.slice(7)])
      if (!readable && !fixedDelivery(row, r, origin, side)) return false
    }
    return (
      !omitted ||
      effectiveStatus(row, 'original', r) !== undefined ||
      effectiveStatus(row, 'candidate', r) !== undefined
    )
  })
}

// Input provenance alone does not show which behavior was measured. One
// fresh condition can be unresolved while a different, reused check fails.
// Older whole-task reviews without a named contract keep their legacy scope.
export function independentMeasurements(
  row: Comparison, conditions: AcceptanceCondition[] | undefined, side: Side, read = effectiveStatus,
) {
  if (!row[side] || row.error || row.review?.status !== 'accept') return []
  const eligible = independentRequirements(row, conditions, side)
  const registered = conditions?.filter(c => c.kind === 'behavior').map(conditionTitle)
  if (!eligible) return registered?.length ? [] : undefined
  return eligible.filter(title => {
    if (registered?.length && !registered.includes(title)) return false
    const status = read(row, side, title)
    return status === 'pass' || status === 'fail'
  })
}

// Review catches disguised replays. Block identical inputs regardless of
// public/history row order. Which conditions the task proves is separate.
export function independentCases(cases: Comparison[], run?: Partial<Run>) {
  const exposed = run && exposedInputs(run)
  const keys = new Set(
    cases
      .filter((c) => c.kind !== 'validation' || c.source === 'history' || c.review?.status === 'overlap')
      .map(({ check }) => caseKey(check.prompt, check.fileTask)),
  )
  const fresh = new Set<Comparison>()
  for (const c of cases) {
    if (c.kind !== 'validation' || c.source === 'history' || c.review?.status !== 'accept') continue
    const key = caseKey(c.check.prompt, c.check.fileTask)
    if (criterionTiming(c) === 'prior' && !keys.has(key) && !exposed?.(c, taskInput(c.check))) fresh.add(c)
    keys.add(key)
  }
  return fresh
}
