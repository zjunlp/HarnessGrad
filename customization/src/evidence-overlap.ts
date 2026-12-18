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
import type { Control } from './evaluation/types.ts'
import { reviewedRiskBinding } from './evaluation/risk-binding.ts'
import { environmentMethod } from './evaluation/environment.ts'
import { deliveryPaths } from './file-contract.ts'
import { caseKey } from './records.ts'

export { findingStatus, invalidFor } from './assessment-score.ts'

// Identical prompts do not establish that two versions faced the same
// grading contract. Older pairs have the check but no recorded version.
export function sameCheck(a: Comparison, b: Comparison) {
  return a.grading?.version === b.grading?.version && isDeepStrictEqual(a.check, b.check)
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
function controlTarget(row: Comparison, title: string, link: Pick<RiskContrast, 'criterion' | 'targets'>) {
  // Simulated controls never receive a sealed environment report.
  if (link.criterion === environmentMethod.id) return
  const method = target(row, title, link.criterion)
  if (method) return method
  if (link.criterion !== 'Q1' || !link.targets || !row.check.fileTask ||
      row.check.scoring || row.grading?.explicit || row.grading?.status !== 'validated' ||
      !reviewedRiskBinding(row)) return
  if (link.targets.every(id => id.startsWith('@file:') && target(row, title, id)))
    return row.grading.methods.find(m => m.id === 'Q1' && m.kind === 'files')
}

// Supplementary controls may restore other outputs to isolate the reviewed
// error. They cannot substitute a different, easier-to-detect error.
function sameDeviation(
  good: Control, bad: Control, original: Control | undefined, counterexample: Control | undefined,
) {
  if (!original || !counterexample) return false
  const paths = new Set([...Object.keys(bad.artifacts ?? {}), ...Object.keys(good.artifacts ?? {})])
  return isDeepStrictEqual(good.artifacts ?? {}, original.artifacts ?? {}) &&
    (good.output ?? '') === (original.output ?? '') &&
    isDeepStrictEqual(good.executions ?? [], original.executions ?? []) &&
    [...paths].every((path) => bad.artifacts?.[path] === good.artifacts?.[path] ||
      bad.artifacts?.[path] === counterexample.artifacts?.[path]) &&
    ((bad.output ?? '') === (good.output ?? '') || (bad.output ?? '') === (counterexample.output ?? '')) &&
    (isDeepStrictEqual(bad.executions ?? [], good.executions ?? []) ||
      isDeepStrictEqual(bad.executions ?? [], counterexample.executions ?? []))
}

// The reviewer supplies a falsifiable hypothesis and a derivation. Only
// service-observed grading controls can establish that the method rejected it.
export function contrastStatus(row: Comparison, origin: RequirementOrigin): ContrastStatus | undefined {
  if (!origin.contrast) return
  return controlStatus(row, origin.requirement, origin.contrast)
}

function controlStatus(
  row: Comparison, requirement: string,
  link: Pick<RiskContrast, 'criterion' | 'positive' | 'negative' | 'targets'>,
  diagnostic?: EvaluationDiagnostic,
  supplement?: NonNullable<RequirementOrigin['supplements']>[number],
): ContrastStatus {
  const { criterion, positive, negative } = link
  const method = controlTarget(row, requirement, link)
  const grading = row.grading
  if (!method || !grading || invalidFor(row, requirement)) return 'unverified'
  if ((grading.riskBinding || link.targets || supplement) && !reviewedRiskBinding(row)) return 'unverified'
  if (supplement && supplement.version !== grading.version) return 'unverified'
  if (diagnostic && (diagnostic.status !== 'validated' || diagnostic.version !== grading.version))
    return 'unverified'
  const controls = supplement?.tests ?? diagnostic?.tests ?? row.review?.controls ?? []
  const good = controls[positive - 1]
  const bad = controls[negative - 1]
  if (!good || !bad) return 'unverified'
  if (positive === negative) return 'indistinguishable'
  const paths = new Set([...Object.keys(good.artifacts ?? {}), ...Object.keys(bad.artifacts ?? {})])
  const changed = [...paths].filter((name) => good.artifacts?.[name] !== bad.artifacts?.[name])
  const changedOutput = (good.output ?? '') !== (bad.output ?? '')
  const changedTrace = !!method.trace && !isDeepStrictEqual(good.executions ?? [], bad.executions ?? [])
  const changes = changed.length + Number(changedOutput) + Number(changedTrace)
  let visible = changedOutput
  if (criterion === '@delivery') {
    visible = !!good.output?.trim() !== !!bad.output?.trim() ||
      changed.some((path) => Object.hasOwn(good.artifacts ?? {}, path) !== Object.hasOwn(bad.artifacts ?? {}, path))
  } else if (method.path) visible = changed.includes(method.path)
  else if (method.kind === 'python' || method.kind === 'files') visible = changes > 0
  if (!visible) return 'indistinguishable'
  if (diagnostic) {
    const origin = row.review?.origins?.find((o) => o.requirement === requirement)
    const matching = originContrasts(origin).some(c => c.riskId === diagnostic.riskId && c.criterion === criterion &&
      sameDeviation(good, bad, row.review?.controls?.[c.positive - 1], row.review?.controls?.[c.negative - 1]))
    if (!matching) return 'unverified'
  }

  const extra = supplement ?? diagnostic
  const record = extra ? { ...grading, checks: extra.checks } : grading
  const offset = extra ? 0 : row.check.scoring?.tests?.length ?? 0
  // Guard against a stale link after a rescore changed the controls. A
  // one-based position alone does not establish which sample was executed.
  for (const index of [positive, negative]) {
    const receipt = record.checks[index - 1 + offset]
    if ((grading.riskBinding || extra) && !receipt?.sample) return 'unverified'
    if (receipt?.sample && receipt.sample !== digest({ test: controls[index - 1], source: receipt.source }))
      return 'unverified'
  }
  if (criterion === 'Q1' && method.kind === 'files' && (row.review?.covers?.length ?? 0) > 1) {
    const ids = link.targets ?? []
    const delivery = controlEvidence(record, '@delivery', !extra)
    if (!ids.length || !isDeepStrictEqual([...ids].sort(), changed.map(p => '@file:' + p).sort()) ||
        !delivery.positive.includes(positive + offset) || !delivery.positive.includes(negative + offset))
      return 'unverified'
    for (const id of ids) {
      const evidence = controlEvidence(record, id, !extra)
      if (!evidence.positive.includes(positive + offset) ||
          ![...evidence.negative, ...evidence.joint].includes(negative + offset)) return 'unverified'
    }
  }
  const observed = controlEvidence(record, criterion, !extra)
  if (!observed.positive.includes(positive + offset)) return 'unverified'
  if (observed.joint.includes(negative + offset)) return 'joint'
  if (!observed.negative.includes(negative + offset)) return 'unverified'
  // Multiple changed files are joint evidence only after the target rejected
  // the wrong delivery. Input differences alone never attest to a rejection.
  return changes > 1 || (method.kind === 'files' && criterion === 'Q1') ? 'joint' : 'verified'
}

// Reusing a prescribed header in the prompt need not reuse the actual output.
// Check the reviewed binding and, after execution, the actual measurement.
function fixedDelivery(row: Comparison, title: string, origin: RequirementOrigin | undefined, side: Side | 'preflight') {
  if (row.kind !== 'validation' || row.source === 'history' || row.review?.status !== 'accept' ||
      binary(row.check.fileTask) || row.error || row.grading?.status !== 'validated') return false
  const methods = row.grading.methods
  const named = methods.filter((m) => m.requirement === title)
  // Earlier private reviews sometimes located a delivery through the
  // target of a contrast. Do not infer a path from the requirement's prose.
  const bindings = new Set(originContrasts(origin).map((c) => c.criterion))
  const id = origin?.delivery ?? (named.length === 1 ? named[0].id :
    bindings.size === 1 ? origin?.contrast?.criterion : undefined)
  if (!id) return false
  if (id === environmentMethod.id) {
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
  if (side === 'preflight') return true
  const answer = row[side]
  const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
  const status = effectiveStatus(row, side, title)
  if (!answer || !verdict || (status !== 'pass' && status !== 'fail')) return false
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
  if (row.source === 'history' || row.usedInReview?.length || row.review?.status === 'overlap') return []
  const { covers, independentCoverage, origins } = row.review ?? {}
  if (!covers) return independentCoverage || invalidFor(row) ? [] : undefined
  const graded = [row.originalVerdict, row.candidateVerdict]
  const omitted = graded.some((v) => v?.findings?.some((f) => f.outcome === 'not_applicable'))
  return covers.filter((r) => {
    if (invalidFor(row, r)) return false
    const origin = origins?.find((o) => o.requirement === r)
    if (origin?.delivery === environmentMethod.id ||
        conditions?.some((c) => c.verification === 'fixed' && c.kind === 'behavior' && conditionTitle(c) === r))
      return fixedDelivery(row, r, origin, side)
    if (origins && (origin?.method !== 'original' || !origin.records.length)) return false
    if (independentCoverage && !independentCoverage.includes(r)) return false
    return (
      !omitted ||
      effectiveStatus(row, 'original', r) !== undefined ||
      effectiveStatus(row, 'candidate', r) !== undefined
    )
  })
}

// Even a one-bit rejection can change the next selection. Returning to an
// earlier candidate restores its measurements, never the independence of a
// second selection. Leave the immutable round, its claims and proofs intact.
export function markFeedbackInputs(run: Run) {
  if (!run.rounds?.length || !run.comparisons?.length) return
  const decisions = new Map<string, Set<number>>()
  for (const [i, round] of run.rounds.entries()) {
    for (const item of round.comparisons) {
      const key = caseKey(item.check.prompt, item.check.fileTask)
      const uses = decisions.get(key) ?? new Set()
      decisions.set(key, uses.add(i + 1))
    }
  }
  run.comparisons = run.comparisons.map((row) => {
    if (row.kind !== 'validation') return row
    const uses = decisions.get(caseKey(row.check.prompt, row.check.fileTask))
    if (!uses) return row
    const usedInReview = [...new Set([...(row.usedInReview ?? []), ...uses])].sort((a, b) => a - b)
    return isDeepStrictEqual(usedInReview, row.usedInReview) ? row : { ...row, usedInReview }
  })
}

// Review catches disguised replays. Block identical inputs regardless of
// public/history row order. Which conditions the task proves is separate.
export function independentCases(cases: Comparison[]) {
  const keys = new Set(
    cases
      .filter((c) => c.kind !== 'validation' || c.source === 'history' || c.review?.status === 'overlap' ||
        c.usedInReview?.length)
      .map(({ check }) => caseKey(check.prompt, check.fileTask)),
  )
  const fresh = new Set<Comparison>()
  for (const c of cases) {
    if (c.kind !== 'validation' || c.source === 'history' || c.review?.status !== 'accept') continue
    const key = caseKey(c.check.prompt, c.check.fileTask)
    if (!invalidFor(c) && !binary(c.check.fileTask) && !keys.has(key)) fresh.add(c)
    keys.add(key)
  }
  return fresh
}

// A reviewer can bind an unpinned comparator before the answers arrive.
// A diagnostic request cannot introduce a different target afterwards.
export function riskCriterion(row: Comparison, risk: AcceptanceRisk, title: string, criterion: string) {
  if (!row.review?.covers?.includes(title) || invalidFor(row, title) ||
      (risk.criterion && risk.criterion !== criterion) ||
      (risk.targetFiles && criterion.startsWith('@file:') && !risk.targetFiles.includes(criterion.slice(6)))) return
  const origin = row.review.origins?.find((o) => o.requirement === title)
  const links = [...originContrasts(origin), ...(origin?.supplements ?? []).map(s => s.contrast)]
  const link = links.find(c => c.riskId === risk.id && c.criterion === criterion)
  if (criterion.startsWith('@') && risk.criterion !== criterion && origin?.delivery !== criterion && !link) return
  return controlTarget(row, title, link ?? { criterion })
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
    const outside = risk.targetFiles && targets?.some(id => !risk.targetFiles!.includes(id.slice(6)))
    const status: ContrastStatus = method && !outside
      ? controlStatus(row, title, contrast, undefined, extra) : 'unverified'
    const source = extra ? 'blind' as const : 'review' as const
    return { criterion, positive, negative, ...(targets && { targets }), source, status }
  }
  return [
    ...originContrasts(origin).filter(c => c.riskId === risk.id).map(c => controls(c)),
    ...(origin?.supplements ?? []).filter(s => s.contrast.riskId === risk.id).map(s => controls(s.contrast, s)),
  ]
}

export function blindControlVerified(row: Comparison, risk: AcceptanceRisk, title: string) {
  const last = reviewedControls(row, risk, title).at(-1)
  return last?.source === 'blind' && sufficient(risk, last.status)
}

// This is a check of the proposed evidence only. Never consult an answer or
// credit the risk here. A routine input need not demonstrate every failure.
export function riskPreflight(row: Comparison, space: AcceptanceSpace, requested: string[] = []) {
  const conflicts: string[] = []
  const missing: string[] = []
  if (row.kind !== 'validation' || row.source === 'history' || row.review?.status !== 'accept' ||
      binary(row.check.fileTask) || row.error || row.grading?.status !== 'validated') return { conflicts, missing }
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
    else if (requested.includes(risk.id) && !states.includes('indistinguishable')) missing.push(risk.id)
  }
  return { conflicts, missing }
}

// New plans ask whether a measured input exposed each particular error.
// Earlier plans retain per-method grouping; no control is ever counted as
// another input's measured result. Individual readings remain visible.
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
    for (const id of risk.planIds ?? []) groups.set(id, [])
    for (const { row, comparison, eligible } of reviewed) {
      if (!title || !applicable(risk, row) || !row.review?.covers?.includes(title) || invalidFor(row, title)) continue
      const pairs = reviewedControls(row, risk, title)
      if (!pairs.length && risk.coverage === 'witness') continue
      const methods = row.grading?.methods.filter(m => m.requirement === title) ?? []
      const origin = row.review.origins?.find(o => o.requirement === title)
      const fallback = risk.criterion ?? origin?.delivery ?? (methods.length === 1 ? methods[0].id : '')
      const version = row.grading?.version
      const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict
      const status = effectiveStatus(row, side, title)
      const measured = row[side] && (status === 'pass' || status === 'fail')
      for (const pair of pairs.length ? pairs : [{ criterion: fallback, source: 'review' as const, status: 'unverified' as const }]) {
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
      }
      for (const extra of diagnostics) {
        if (extra.comparison !== comparison || extra.riskId !== risk.id || !extra.criterion ||
            extra.version !== version || !extra.positive || !extra.negative || !extra.derivation?.trim()) continue
        const criterion = extra.criterion
        const method = riskCriterion(row, risk, title, criterion)
        if (!method || !eligible?.includes(title)) continue
        const prior = checks.filter(c => c.comparison === comparison && c.source === 'review' && c.criterion === criterion)
        if (!prior.length) continue
        const supplemental = controlStatus(row, title, {
          criterion, positive: extra.positive, negative: extra.negative,
        }, extra)
        checks.push({ comparison, version, criterion, source: 'diagnostic', status: supplemental })
        // Synthetic isolation can refine a reviewed rejection, never turn an
        // indistinguishable input into a real discriminator.
        if (measured && prior.some(c => c.status === 'joint' || c.status === 'verified')) {
          const key = risk.planIds ? row.planId! : risk.coverage === 'witness' ? 'witness' :
            JSON.stringify([criterion, method.dependency ?? version ?? comparison])
          groups.get(key)?.push(supplemental)
        }
      }
    }
    const scopes = [...groups.values()].map(combine)
    const status: ContrastStatus = !scopes.length ? combine(checks.map(c => c.status))
      : scopes.includes('unverified') ? 'unverified'
      : scopes.includes('indistinguishable') ? 'indistinguishable'
      : scopes.includes('not_applicable') ? 'not_applicable'
      : scopes.includes('joint') ? 'joint' : 'verified'
    return { ...risk, status, checks, open: risk.purpose === 'required' && !sufficient(risk, status) }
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

// A withdrawn condition needs a new measurement on the same side. An
// earlier pass (even one on another input) cannot repair a later withdrawal.
export function needsReplacement(
  comparisons: Comparison[],
  requirement: string,
  side: Side,
  conditions?: AcceptanceCondition[],
): boolean {
  const validation = comparisons.filter((row) => row.kind === 'validation')
  let after = 0
  for (const [i, row] of validation.entries()) {
    if (invalidFor(row, requirement)) after = Math.max(after, i + 1, row.reassessment?.priorMeasurements ?? 0)
  }
  if (!after) return false
  const independent = independentCases(comparisons)
  return !validation
    .slice(after)
    .some(
      (row) =>
        independent.has(row) &&
        independentRequirements(row, conditions, side)?.includes(requirement) &&
        effectiveStatus(row, side, requirement) === 'pass',
    )
}
