import type { Comparison, Run, Skill } from '../../../contract.ts'
import { comparablePair, differentStart, effectiveStatus, invalidFor, pairedChecks } from '../../assessment-score.ts'
import { comparisonRequirements, requirementChanges, summarizeChanges, unassignedFailure } from '../../requirement-comparison.ts'
import { conditionTitle } from '../../acceptance-contract.ts'
import { componentChanges, observedChange } from '../../contrast.ts'
import { contrastScope, deploymentChange, sameDeployment } from '../../contrast-contract.ts'
import type { Assessment } from '../../decision-contract.ts'
import { compareEfficiency } from '../../decision-efficiency.ts'
import { independentMeasurements } from '../../evidence-overlap.ts'
import { comparisonCaseId } from '../../opinions.ts'
import { caseKey } from '../../records.ts'
import type { taskScope } from './fulfillment.ts'

function key(c: Comparison) {
  return caseKey(c.check.prompt, c.check.fileTask)
}

// A run can carry multiple public examples. Resolve by stable repairTargetCaseId
// first, falling back to 1-based repairTarget for legacy records.
function repairCase(scope: ReturnType<typeof taskScope>) {
  const { plans, cases } = scope
  const trials = cases.filter(c => c.kind === 'development')
  if (plans?.repairTargetCaseId) {
    const matched = trials.find(c => comparisonCaseId(c) === plans.repairTargetCaseId) ??
      cases.find(c => comparisonCaseId(c) === plans.repairTargetCaseId)
    if (matched) return matched
  }
  if (plans?.repairTarget !== undefined) {
    if (!Number.isSafeInteger(plans.repairTarget) || plans.repairTarget < 1) return
    return trials[plans.repairTarget - 1]
  }
  if (!plans?.trial) return
  const input = caseKey(plans.trial, plans.fileTask)
  const matching = trials.filter(c => c.source === 'user' && key(c) === input)
  return matching.length === 1 ? matching[0] : undefined
}

function sharedCoverage(row: Comparison, space?: Run['acceptance']) {
  const original = independentMeasurements(row, space?.conditions, 'original')
  const candidate = independentMeasurements(row, space?.conditions, 'candidate')
  return candidate?.filter(title => original?.includes(title))
}

function independentGain(row: Comparison, independent?: string[]) {
  const assigned = row.review?.origins?.some(origin => origin.delivery)
  if (!row.originalVerdict?.findings ||
      (row.check.fileTask && !row.check.scoring && !row.grading?.explicit && !assigned)) {
    // An aggregate failure might be entirely due to a repeated condition.
    return (
      effectiveStatus(row, 'original') === 'fail' &&
      effectiveStatus(row, 'candidate') === 'pass' &&
      independent?.length !== 0 && independent?.length === row.review?.covers?.length
    )
  }
  return independent?.some(
    (r) => effectiveStatus(row, 'original', r) === 'fail' && effectiveStatus(row, 'candidate', r) === 'pass',
  )
}

export type Configurations = { baseline: Skill[]; candidate: Skill[] }

type Scope = ReturnType<typeof taskScope>

function selectedOnly(scope: Scope, row: Comparison) {
  // Ungraded observation-only rows are never paired comparisons.
  if (row.observeOnly && !row.originalVerdict && !row.candidateVerdict) return true
  // Repair mode requires both versions even for an initially one-sided trial.
  if (invalidFor(row) || scope.policy === 'repair') return false
  // A reviewer can explicitly extend a selected-only check with a control.
  // Count the actual first pair once. Repeats do not supply extra inputs or
  // retroactively change the predeclared sample for efficiency objectives.
  if (row.kind === 'validation' && !row.candidateOnly && row.repeatRequests?.some(r => r.paired) &&
      row.executionIds?.original && row.executionIds?.candidate && comparablePair(row)) return false
  const plan = row.kind === 'validation' ? scope.space?.casePlan : scope.plans?.trialPlan
  const item = row.planId && plan?.items.find(i => i.id === row.planId)
  if (item) return item.method === 'selected'
  // Outside an explicit selected-only plan group, never ignore an actually
  // completed comparable pair just because the trial originally started single-sided.
  if (row.original && row.candidate && row.originalVerdict && row.candidateVerdict && comparablePair(row))
    return false
  return Boolean(row.candidateOnly || row.originalOnly)
}

// Preserve row identity so a released report can link back to the same
// comparisons even if a policy excluded some of the original cases.
export function comparablePairs(scope: Scope) {
  return new Set(scope.cases.filter(row =>
    !selectedOnly(scope, row) && !scope.inconsistent.has(row) && comparablePair(row)))
}

// A supplemental control can complete a pair without changing the locked plan.
// Offer further controls only while the report would still lack an independent pair.
export function hasIndependentPair(scope: Scope) {
  for (const row of comparablePairs(scope))
    if (scope.fresh.has(row) && sharedCoverage(row, scope.space)?.length !== 0) return true
  return false
}

// Compare like-for-like judgments only. When a task fails on both sides,
// a fixed condition and a new regression can coexist in the same task.
export function compareCases(
  scope: ReturnType<typeof taskScope>, assessment: Assessment, fresh: Set<Comparison>, configurations?: Configurations,
) {
  const { cases, inconsistent, plans } = scope
  const changes = configurations && componentChanges(configurations.baseline, configurations.candidate)
  const changed = new Set(changes?.filter(deploymentChange).map(item => item.name))
  const reordered = new Set(changes?.filter(c => c.parts.includes('order')).map(c => c.name))
  if (changes) assessment.scope = contrastScope(changes)
  const repeat = sameDeployment(assessment.scope)
  const singles = new Set(cases.filter(row => selectedOnly(scope, row)))
  const byRequirement = requirementChanges(repeat ? [] : cases, inconsistent, singles)
  const requirements = summarizeChanges(byRequirement)
  if (requirements) assessment.requirements = requirements
  const gains = new Set<Comparison>()
  const independent = new Set<Comparison>()
  // Match the condition IDs on this independent pair's proof. Public labels
  // and unpaired answers are never witnesses for an improvement objective.
  const improvedConditions = new Set<string>()
  const bindings = new Map(scope.space?.proofs.filter(p => p.kind === 'comparison')
    .map(p => [p.comparison, p.conditionIds]))
  const paired = comparablePairs(scope)
  let independentPairs = 0
  let incomplete = 0
  let mismatchedStarts = 0
  let observed = false
  for (const [index, row] of cases.entries()) {
    if (invalidFor(row)) continue
    // A planned single-sided check can establish fulfillment, never a gain.
    if (singles.has(row)) continue
    if (!paired.has(row)) {
      if (differentStart(row)) mismatchedStarts++
      incomplete++
      continue
    }
    if (repeat) continue
    const independentTitles = fresh.has(row) ? sharedCoverage(row, plans?.acceptance) : []
    if (independentTitles?.length !== 0) independentPairs++
    const before = effectiveStatus(row, 'original')
    const after = effectiveStatus(row, 'candidate')
    const checks = pairedChecks(row)
    for (const item of checks) {
      const counts = assessment.checks ??= { fixed: 0, regressed: 0, unchanged: 0, unknown: 0 }
      counts[item.change]++
    }
    const titles =
      row.originalVerdict?.findings && row.candidateVerdict?.findings
        ? comparisonRequirements(row)
        : []
    const moved = (from: 'pass' | 'fail', to: 'pass' | 'fail') =>
      (before === from && after === to) ||
      titles.some(
        (r) => effectiveStatus(row, 'original', r) === from && effectiveStatus(row, 'candidate', r) === to,
      )
    if (moved('pass', 'fail')) assessment.losses++
    if (!moved('fail', 'pass')) continue
    gains.add(row)
    if (fresh.has(row) && independentGain(row, independentTitles)) {
      independent.add(row)
      const bound = bindings.get(index + 1)
      for (const c of scope.space?.conditions ?? []) {
        if (c.kind !== 'behavior' || ((bindings.size || scope.space?.casePlan?.obligations) && !bound?.includes(c.id))) continue
        // Older summaries have no proof index. The reviewed grade on this
        // pair must still show an attributable change on this condition.
        const title = conditionTitle(c)
        if (independentTitles?.includes(title) && !unassignedFailure(row, 'original', title) &&
            effectiveStatus(row, 'original', title) === 'fail' && effectiveStatus(row, 'candidate', title) === 'pass')
          improvedConditions.add(c.id)
      }
    }
    if (configurations && observedChange(row, configurations.baseline, configurations.candidate, changed, reordered))
      observed = true
  }
  assessment.gains = gains.size
  if (!repeat) {
    assessment.paired = paired.size
    assessment.publicPairs = [...paired].filter(row => row.kind === 'development').length
    assessment.independentPairs = independentPairs
  }
  assessment.independentGains = independent.size
  assessment.publicGains = [...gains].filter(row => row.kind === 'development').length
  assessment.unpaired = singles.size
  assessment.unverifiedPairs = incomplete
  assessment.comparison = repeat
    ? 'repeat'
    : gains.size && assessment.losses
      ? 'mixed'
      : assessment.losses
        ? 'loss'
        : gains.size
          ? 'gain'
          : !paired.size || incomplete || singles.size
            ? 'inconclusive'
            : 'tie'
  assessment.contribution = repeat ? 'unchanged' : observed ? 'observed' : 'unverified'
  if (!repeat && (paired.size || plans?.acceptance?.basis?.efficiency?.length))
    assessment.efficiency = compareEfficiency(cases, paired, fresh, plans, configurations)
  if (scope.policy === 'repair' && !scope.ablation) {
    const target = repairCase(scope)
    const repaired = !!target && gains.has(target) && effectiveStatus(target, 'original') === 'fail' &&
      effectiveStatus(target, 'candidate') === 'pass'
    const preservedCases = new Set([...paired].filter(row => target && row.review?.status !== 'overlap' &&
      key(row) !== key(target) && effectiveStatus(row, 'original') === 'pass' &&
      effectiveStatus(row, 'candidate') === 'pass').map(key)).size
    assessment.repair = { status: repaired ? 'verified' : 'unverified', preservedCases }
  }
  return { gains, independent, incomplete, mismatchedStarts, repeat, singles: singles.size, improvedConditions }
}
