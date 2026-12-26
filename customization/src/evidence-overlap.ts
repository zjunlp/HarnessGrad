import { usesDailyRequest } from './usage-scenarios.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Comparison, FileTask, Run } from '../contract.ts'
import { effectiveStatus, invalidFor } from './assessment-score.ts'
import { controlEvidence } from './evaluation-contract.ts'
import { digest } from './execution.ts'
import {
  conditionTitle, type AcceptanceCondition, type AcceptanceRisk, type AcceptanceSpace,
  type ContrastStatus, type RequirementOrigin, type RiskCheck, type RiskContrast,
} from './acceptance-contract.ts'
import type { EvaluationDiagnostic } from './acceptance-resources-contract.ts'
import { reviewedRiskBinding } from './evaluation/risk-binding.ts'
import { fileChanges, matchesFileChange } from './evaluation/risk-controls.ts'
import { environmentMethod, isEnvironmentMethod } from './evaluation/environment.ts'
import { deliveryPaths } from './file-contract.ts'
import { caseKey } from './records.ts'

export { findingStatus, invalidFor } from './assessment-score.ts'

// Identical prompts do not establish that two versions faced the same
// grading contract. Older pairs have the check but no recorded version.
export function sameCheck(a: Comparison, b: Comparison) {
  return a.grading?.version === b.grading?.version && isDeepStrictEqual(a.check, b.check)
}

export function samePublicCase(a: Comparison, b: Comparison) {
  return a.source === b.source && a.planId === b.planId && a.planSample === b.planSample &&
    isDeepStrictEqual(a.publicCase, b.publicCase) && sameCheck(a, b)
}

export function binary(task?: FileTask) {
  return !!task?.encodings && Object.keys(task.encodings).length > 0
}

type Side = 'original' | 'candidate'

export function originContrasts(origin?: RequirementOrigin) {
  return origin?.contrast ? [origin.contrast, ...(origin.additionalContrasts ?? [])] : []
}

function target(row: Comparison, requirement: string, id: string) {
  const method = row.grading?.methods.find((m) => m.id === id)
  if (!method || row.grading?.status !== 'validated') return
  if (id.startsWith('@file:')) return method.path === id.slice(6) ? method : undefined
  if (id === '@delivery') return method.kind === 'files' ? method : undefined
  if (method.requirement === requirement ||
      (id === 'Q1' && !row.check.scoring && row.review?.covers?.length === 1)) return method
}

// A content contrast can establish detection on the complete submission.
// This does not give Q1 the authority to locate a single failed requirement.
function controlTarget(
  row: Comparison, title: string, link: Pick<RiskContrast, 'criterion' | 'targets'>, diagnostic = false,
) {
  // Simulated controls never receive a sealed environment report.
  if (isEnvironmentMethod(link.criterion)) return
  const method = target(row, title, link.criterion)
  if (method) return method
  if (link.criterion !== 'Q1' || !row.check.fileTask ||
      row.check.scoring || row.grading?.explicit || row.grading?.status !== 'validated') return
  if (diagnostic || (reviewedRiskBinding(row) && link.targets?.every(id =>
      id.startsWith('@file:') && target(row, title, id))))
    return row.grading.methods.find(m => m.id === 'Q1' && m.kind === 'files')
}

// This measures only the grader's response to two submissions. The reviewer
// separately judges whether the change represents the registered hypothesis.
export function contrastStatus(row: Comparison, origin: RequirementOrigin): ContrastStatus | undefined {
  if (!origin.contrast) return
  return controlStatus(row, origin.requirement, origin.contrast)
}

function controlStatus(
  row: Comparison, requirement: string,
  link: Pick<RiskContrast, 'criterion' | 'positive' | 'negative' | 'targets' | 'changes'>,
  diagnostic?: EvaluationDiagnostic,
  supplement?: NonNullable<RequirementOrigin['supplements']>[number],
): ContrastStatus {
  const { criterion, positive, negative } = link
  const method = controlTarget(row, requirement, link, !!diagnostic)
  const grading = row.grading
  if (!method || !grading || invalidFor(row, requirement)) return 'unverified'
  if ((grading.riskBinding || supplement || (!diagnostic && (link.targets || link.changes))) &&
      !reviewedRiskBinding(row)) return 'unverified'
  if (supplement && supplement.version !== grading.version) return 'unverified'
  if (diagnostic && (diagnostic.status !== 'validated' || diagnostic.version !== grading.version))
    return 'unverified'
  const controls = supplement?.tests ?? diagnostic?.tests ?? row.review?.controls ?? []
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
  const extra = supplement ?? diagnostic
  const record = extra ? { ...grading, checks: extra.checks } : grading
  const offset = extra ? 0 : row.check.scoring?.tests?.length ?? 0
  // Guard against a stale link after a rescore changed the controls. A
  // one-based position alone does not establish which sample was executed.
  for (const index of [positive, negative]) {
    const receipt = record.checks[index - 1 + offset]
    if ((grading.riskBinding || extra) && !receipt?.sample) return 'unverified'
    if (receipt?.sample && (receipt.sample !== digest({ test: controls[index - 1], source: receipt.source }) ||
        digest(receipt.expected) !== digest(controls[index - 1].expected)))
      return 'unverified'
  }
  if (criterion === 'Q1' && method.kind === 'files' && (row.review?.covers?.length ?? 0) > 1) {
    const ids = changed.map(path => '@file:' + path)
    if (!ids.length || ((!diagnostic || link.targets) && !isDeepStrictEqual([...(link.targets ?? [])].sort(), [...ids].sort())))
      return 'unverified'
    // The summary may reject a delivery even when a second changed file
    // remains valid. Attribute a rejection only to observed failing checks.
    const before = record.checks[positive + offset - 1]
    const after = record.checks[negative + offset - 1]
    if (before?.actual['@delivery'] !== 'pass' || after?.actual['@delivery'] !== 'pass' ||
        !ids.some(id => before.actual[id] === 'pass' && after.actual[id] === 'fail' &&
        after.triggered?.includes(id))) return 'unverified'
  }
  const observed = controlEvidence(record, criterion, !extra)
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
  // Earlier private reviews sometimes located a delivery through the
  // target of a contrast. Do not infer a path from the requirement's prose.
  const bindings = new Set(originContrasts(origin).map((c) => c.criterion))
  const id = origin?.delivery ?? (named.length === 1 ? named[0].id :
    bindings.size === 1 ? origin?.contrast?.criterion : undefined)
  if (!id) return false
  if (isEnvironmentMethod(id)) {
    // The profile is shared by many tasks. Only a reviewer-bound, fresh
    // input for this constraint can support a new environment observation.
    if (!row.check.fileTask?.environment || origin?.delivery !== id ||
        origin.method !== 'original' || !origin.records.length || !row.review.independentCoverage?.includes(title) ||
        !methods.some(m => m.id === id && m.kind === environmentMethod.kind) || !reviewedRiskBinding(row)) return false
    if (side === 'preflight') return true
    const answer = row[side]
    const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
    if (!answer || verdict?.binding?.answerSha256 !== digest(answer)) return false
    const status = effectiveStatus(row, side, title)
    return status === 'pass' || status === 'fail'
  }
  const method = target(row, title, id)
  if (!method || (id === '@delivery' && !row.check.fileTask)) return false
  if (origin?.delivery && (id.startsWith('@file:') || id === '@delivery') && !reviewedRiskBinding(row))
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
  if (row.source === 'history' || row.review?.status === 'overlap') return []
  const { covers, independentCoverage, origins } = row.review ?? {}
  if (!covers) return independentCoverage || invalidFor(row) || binary(row.check.fileTask) ? [] : undefined
  const graded = [row.originalVerdict, row.candidateVerdict]
  const omitted = graded.some((v) => v?.findings?.some((f) => f.outcome === 'not_applicable'))
  return covers.filter((r) => {
    if (invalidFor(row, r)) return false
    if (conditions?.some(c => c.dailyRequest && conditionTitle(c) === r &&
        !usesDailyRequest(row.check, c.dailyRequest))) return false
    const origin = origins?.find((o) => o.requirement === r)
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
export function independentMeasurements(row: Comparison, conditions: AcceptanceCondition[] | undefined, side: Side) {
  if (!row[side] || row.error || row.review?.status !== 'accept') return []
  const eligible = independentRequirements(row, conditions, side)
  const registered = conditions?.filter(c => c.kind === 'behavior').map(conditionTitle)
  if (!eligible) return registered?.length ? [] : undefined
  return eligible.filter(title => {
    if (registered?.length && !registered.includes(title)) return false
    const status = effectiveStatus(row, side, title)
    return status === 'pass' || status === 'fail'
  })
}

// Review catches disguised replays. Block identical inputs regardless of
// public/history row order. Which conditions the task proves is separate.
export function independentCases(cases: Comparison[]) {
  const keys = new Set(
    cases
      .filter((c) => c.kind !== 'validation' || c.source === 'history' || c.review?.status === 'overlap')
      .map(({ check }) => caseKey(check.prompt, check.fileTask)),
  )
  const fresh = new Set<Comparison>()
  for (const c of cases) {
    if (c.kind !== 'validation' || c.source === 'history' || c.review?.status !== 'accept') continue
    const key = caseKey(c.check.prompt, c.check.fileTask)
    if (!invalidFor(c) && !keys.has(key)) fresh.add(c)
    keys.add(key)
  }
  return fresh
}

// A diagnostic can exercise an existing comparator even without a prior
// example. It cannot change a pinned criterion, file scope or grading plan.
export function riskCriterion(row: Comparison, risk: AcceptanceRisk, title: string, criterion: string) {
  if (!row.review?.covers?.includes(title) || invalidFor(row, title) ||
      (risk.criterion && risk.criterion !== criterion) ||
      (risk.change && (risk.change === 'missing') !== (criterion === '@delivery')) ||
      (risk.targetFiles && criterion.startsWith('@file:') && !risk.targetFiles.includes(criterion.slice(6)))) return
  if (criterion === '@delivery' && risk.targetFiles) {
    const paths = row.check.fileTask && deliveryPaths(row.check.fileTask)
    if (!paths || !risk.targetFiles.some(path => paths.includes(path))) return
  }
  const origin = row.review.origins?.find((o) => o.requirement === title)
  const links = [...originContrasts(origin), ...(origin?.supplements ?? []).map(s => s.contrast)]
  const link = links.find(c => c.riskId === risk.id && c.criterion === criterion)
  const method = controlTarget(row, title, link ?? { criterion }, !link)
  if (risk.targetFiles && method?.kind === 'model' && method.reads?.includes('inventory')) {
    if (!risk.targetFiles.some(path => method.reads?.includes('artifact:' + path))) return
  } else if (method?.path && risk.targetFiles && !risk.targetFiles.includes(method.path)) return
  return method
}

function combine(statuses: ContrastStatus[]): ContrastStatus {
  if (statuses.includes('verified')) return 'verified'
  if (statuses.includes('joint')) return 'joint'
  if (statuses.includes('indistinguishable')) return 'indistinguishable'
  return statuses.length && statuses.every((s) => s === 'not_applicable') ? 'not_applicable' : 'unverified'
}

function applicable(risk: AcceptanceRisk, row: Comparison) {
  return !risk.planIds || (!!row.planId && risk.planIds.includes(row.planId))
}

function sufficient(risk: AcceptanceRisk, status: ContrastStatus) {
  return status === 'verified' || (risk.scope === 'joint' && status === 'joint')
}

function reviewedControls(row: Comparison, risk: AcceptanceRisk, title: string) {
  const origin = row.review?.origins?.find(o => o.requirement === title)
  const controls = (contrast: RiskContrast, extra?: NonNullable<RequirementOrigin['supplements']>[number]) => {
    const { criterion, positive, negative, targets } = contrast
    const method = riskCriterion(row, risk, title, criterion)
    const samples = extra?.tests ?? row.review?.controls
    const good = samples?.[positive - 1], bad = samples?.[negative - 1]
    const changes = row.check.fileTask && good && bad ? fileChanges(row.check, good, bad) : undefined
    const matches = (!contrast.changes || isDeepStrictEqual(changes, contrast.changes)) &&
      (positive === negative || matchesFileChange(risk, changes ?? [], criterion))
    const status: ContrastStatus = method && matches
      ? controlStatus(row, title, contrast, undefined, extra) : 'unverified'
    const judgment = contrast.hypothesis === risk.hypothesis && !contrast.conflictingHypothesis &&
      !!contrast.derivation?.trim() && typeof contrast.supportsHypothesis === 'boolean' && reviewedRiskBinding(row)
    const source = extra ? 'blind' as const : 'review' as const
    return {
      criterion, positive, negative, ...(targets && { targets }), ...(changes && { changes }), source, status,
      ...(judgment && { supportsHypothesis: contrast.supportsHypothesis }),
    }
  }
  return [
    ...originContrasts(origin).filter(c => c.riskId === risk.id).map(c => controls(c)),
    ...(origin?.supplements ?? []).filter(s => s.contrast.riskId === risk.id).map(s => controls(s.contrast, s)),
  ]
}

// This is a check of the proposed evidence only. Never consult an answer or
// credit the risk here. A routine input need not demonstrate every failure.
export function riskPreflight(row: Comparison, space: AcceptanceSpace, requested: string[] = []) {
  const conflicts: string[] = []
  const missing: string[] = []
  if (row.kind !== 'validation' || row.source === 'history' || row.review?.status !== 'accept' ||
      row.error || row.grading?.status !== 'validated') return { conflicts, missing }
  const eligible = independentRequirements(row, space.conditions, 'preflight')
  for (const risk of space.risks ?? []) {
    if (risk.purpose !== 'required' || !applicable(risk, row)) continue
    const condition = space.conditions.find(c => c.id === risk.conditionId)
    if (!condition) continue
    const title = conditionTitle(condition)
    // A control can test the grader, never recover missing evidence about
    // provenance or extend the conditions reviewed on this input.
    if (!eligible?.includes(title) || !row.review.origins?.some(o => o.requirement === title)) continue
    const states = reviewedControls(row, risk, title).map(c => c.status)
    if (sufficient(risk, combine(states))) continue
    if (states.includes('unverified')) conflicts.push(risk.id)
    else if (requested.includes(risk.id) && !states.includes('indistinguishable'))
      missing.push(risk.id)
  }
  return { conflicts, missing }
}

// Status/open describe the requested grading experiment. Only an explicit
// review can link that experiment to the meaning of the registered hypothesis.
// Neither field determines whether the actual answer met a requirement.
export function riskState(rows: Comparison[], side: Side, space: AcceptanceSpace) {
  if (!space.risks?.length) return []
  const fresh = independentCases(rows)
  const reviewed = rows.flatMap((row, i) => fresh.has(row)
    ? [{ row, comparison: i + 1, eligible: independentRequirements(row, space.conditions, side) }]
    : [])
  const diagnostics = space.resources?.diagnostics ?? []
  return space.risks.map((risk) => {
    const condition = space.conditions.find(c => c.id === risk.conditionId)
    const title = condition && conditionTitle(condition)
    const checks: RiskCheck[] = []
    const groups = new Map<string, ContrastStatus[]>()
    const supported = new Set<string>()
    let unsupported = false
    for (const id of risk.planIds ?? []) groups.set(id, [])
    for (const { row, comparison, eligible } of reviewed) {
      if (!title || !applicable(risk, row) || !row.review?.covers?.includes(title) || invalidFor(row, title)) continue
      const pairs: Omit<RiskCheck, 'comparison'>[] = reviewedControls(row, risk, title)
      if (!pairs.length) {
        if (risk.coverage === 'witness') continue
        const methods = row.grading?.methods.filter(m => m.requirement === title) ?? []
        const origin = row.review.origins?.find(o => o.requirement === title)
        const criterion = risk.criterion ?? origin?.delivery ?? (methods.length === 1 ? methods[0].id : '')
        pairs.push({ criterion, source: 'review', status: 'unverified' })
      }
      const version = row.grading?.version
      const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
      const status = effectiveStatus(row, side, title)
      const answer = row[side]
      const measured = answer && (status === 'pass' || status === 'fail') &&
        (!verdict?.binding || (verdict.binding.side === side && verdict.binding.answerSha256 === digest(answer)))
      for (const pair of pairs) {
        const { criterion } = pair
        const finding = verdict?.findings?.find(f => f.id === criterion)
        if (finding?.outcome === 'not_applicable' && !finding.invalidCriterion) {
          checks.push({ ...pair, comparison, version, status: 'not_applicable' })
          if (risk.planIds) groups.get(row.planId!)?.push('not_applicable')
          continue
        }
        if (!eligible?.includes(title)) continue
        const method = riskCriterion(row, risk, title, criterion)
        const observed = measured ? pair.status : 'unverified'
        checks.push({ ...pair, comparison, version, status: observed })
        const key = risk.planIds ? row.planId! : risk.coverage === 'witness' ? 'witness' :
          JSON.stringify([criterion, method?.dependency ?? version ?? comparison])
        const evidence = groups.get(key) ?? []
        groups.set(key, evidence)
        evidence.push(observed)
        if (sufficient(risk, observed)) {
          if (pair.supportsHypothesis === true) supported.add(key)
          if (pair.supportsHypothesis === false) unsupported = true
        }
      }
    }
    const scopes = [...groups.values()].map(combine)
    const status: ContrastStatus = !scopes.length ? combine(checks.map(c => c.status))
      : scopes.includes('unverified') ? 'unverified'
      : scopes.includes('indistinguishable') ? 'indistinguishable'
      : scopes.includes('not_applicable') ? 'not_applicable'
      : scopes.includes('joint') ? 'joint' : 'verified'
    // An explicitly unrelated control does not cancel a separate supporting
    // example. Keep both judgments for inspection.
    const hypothesisStatus: NonNullable<AcceptanceRisk['hypothesisStatus']> =
      sufficient(risk, status) && supported.size > 0 && supported.size === groups.size ? 'supported'
        : unsupported ? 'unsupported' : 'unassessed'
    // Diagnostics can exercise a locked grader even on a non-independent
    // example. Append them only after all pre-reveal aggregates are final.
    for (const extra of diagnostics) {
      const { comparison, version, criterion, positive, negative, targets } = extra
      const row = rows[comparison - 1]
      if (!title || !row || extra.riskId !== risk.id || !criterion || !positive || !negative ||
          !extra.derivation?.trim() || !version || row.grading?.version !== version ||
          !riskCriterion(row, risk, title, criterion)) continue
      const good = extra.tests[positive - 1], bad = extra.tests[negative - 1]
      const changes = row.check.fileTask && good && bad ? fileChanges(row.check, good, bad) : undefined
      const matches = (!extra.changes || isDeepStrictEqual(changes, extra.changes)) &&
        matchesFileChange(risk, changes ?? [], criterion)
      const supplemental = matches
        ? controlStatus(row, title, { criterion, positive, negative, changes, targets }, extra) : 'unverified'
      checks.push({
        comparison, version, criterion, positive, negative, ...(changes && { changes }), ...(targets && { targets }),
        source: 'diagnostic', status: supplemental,
      })
    }
    return { ...risk, status, hypothesisStatus, checks, open: risk.purpose === 'required' && !sufficient(risk, status) }
  })
}

export function contrastGaps(rows: Comparison[], side: Side, space?: AcceptanceSpace) {
  const open = new Set<string>()
  if (space) {
    for (const item of riskState(rows, side, space)) {
      const condition = space.conditions.find((c) => c.id === item.conditionId)
      if (item.open) open.add(condition ? conditionTitle(condition) : item.conditionId)
    }
  }
  // Earlier records have no registry. Preserve each unresolved check without
  // equating prose or guessing that two checks used the same grading method.
  for (const row of independentCases(rows)) {
    for (const origin of row.review?.origins ?? []) {
      const title = origin.requirement
      if (!row.review?.covers?.includes(title) || invalidFor(row, title)) continue
      for (const contrast of originContrasts(origin)) {
        if (contrast.exploratory || space?.risks?.some((risk) => risk.id === contrast.riskId &&
            space.conditions.some((c) => c.id === risk.conditionId && conditionTitle(c) === title))) continue
        if (controlStatus(row, title, contrast) !== 'verified' ||
            !independentRequirements(row, space?.conditions, side)?.includes(title) ||
            effectiveStatus(row, side, title) !== 'pass') open.add(title)
      }
    }
  }
  return open
}

// A ruling invalidates the identified measurement. A still-valid, independent
// observation on this side retains its value regardless of the ruling date.
export function needsReplacement(
  comparisons: Comparison[],
  requirement: string,
  side: Side,
  conditions?: AcceptanceCondition[],
): boolean {
  if (!comparisons.some(row => row.kind === 'validation' && invalidFor(row, requirement))) return false
  for (const row of independentCases(comparisons)) {
    if (row[side] && independentRequirements(row, conditions, side)?.includes(requirement) &&
        effectiveStatus(row, side, requirement) === 'pass') return false
  }
  return true
}
