import type { Comparison, Skill } from '../../../contract.ts'
import { comparablePair, criterionTiming, differentStart, freshPair, pairedChecks } from '../../assessment-score.ts'
import { comparisonRequirements, requirementChanges, summarizeChanges } from '../../requirement-comparison.ts'
import { componentChanges, observedChange } from '../../contrast.ts'
import { contrastScope, deploymentChange, sameDeployment } from '../../contrast-contract.ts'
import type { Assessment } from '../../decision-contract.ts'
import { compareEfficiency } from '../../decision-efficiency.ts'
import { disputeAffects } from '../../field/disputes.ts'
import { matchesAssignment } from '../../case-obligations.ts'
import { caseKey } from '../../records.ts'
import type { taskScope } from './fulfillment.ts'

function key(c: Comparison) {
  return caseKey(c.check.prompt, c.check.fileTask)
}

export type Configurations = { baseline: Skill[]; candidate: Skill[] }

type Scope = ReturnType<typeof taskScope>

function selectedOnly(scope: Scope, row: Comparison) {
  if (scope.mandatory.some(ref => ref.side === 'both' && matchesAssignment(row, ref, scope.plans ?? {}))) return false
  // A later control can complete a pair. If either attempt is unresolved,
  // report the gap instead of describing the trial as deliberately one-sided.
  const attempted = (side: 'original' | 'candidate') => row[side] || (row.executionIds?.[side] &&
    scope.plans?.executionHistory?.some(t => t.id === row.executionIds?.[side] && t.scope === row.kind && t.side === side))
  if (attempted('original') && attempted('candidate')) return false
  return Boolean(row.candidateOnly || row.originalOnly)
}

// Preserve row identity so released reports can link to the original execution.
export function comparablePairs(scope: Scope) {
  const history = scope.plans?.executionHistory
  const tickets = history && new Map(history.map(t => [t.id, t]))
  const coverage = scope.reviewCoverage
  const settled = (row: Comparison, side: 'original' | 'candidate') => {
    const status = scope.read(row, side)
    return status === 'pass' || status === 'fail'
  }
  return new Set(scope.cases.filter(row => {
    const comparison = scope.rows.indexOf(row) + 1
    return !scope.ungraded.has(row) && !selectedOnly(scope, row) && !scope.inconsistent.has(row) && comparablePair(row) &&
      (!coverage?.pairedCases || coverage.pairedCases.includes(comparison)) &&
      criterionTiming(row) === 'prior' &&
      settled(row, 'original') && settled(row, 'candidate') && (!tickets || freshPair(row, tickets))
  }))
}

// Compare like-for-like judgments only. When a task fails on both sides,
// a fixed condition and a new regression can coexist in the same task.
export function compareCases(
  scope: Scope, assessment: Assessment, configurations?: Configurations,
) {
  const { cases, plans, read } = scope
  const changes = configurations && componentChanges(configurations.baseline, configurations.candidate)
  const changed = new Set(changes?.filter(deploymentChange).map(item => item.name))
  const reordered = new Set(changes?.filter(c => c.parts.includes('order')).map(c => c.name))
  if (changes) assessment.scope = contrastScope(changes)
  const repeat = sameDeployment(assessment.scope)
  const singles = new Set(cases.filter(row => !scope.ungraded.has(row) && selectedOnly(scope, row)))
  const paired = comparablePairs(scope)
  const byRequirement = requirementChanges(repeat ? [] : cases, new Set(cases.filter(row => !paired.has(row))), singles, read)
  const requirements = summarizeChanges(byRequirement)
  if (requirements) assessment.requirements = requirements
  const gains = new Set<Comparison>()
  let incomplete = 0
  let mismatchedStarts = 0
  let observed = false
  for (const row of cases) {
    if (scope.ungraded.has(row)) continue
    if (singles.has(row)) continue
    if (!paired.has(row)) {
      if (differentStart(row)) mismatchedStarts++
      incomplete++
      continue
    }
    if (repeat) continue
    const comparison = scope.rows.indexOf(row) + 1
    const before = read(row, 'original')
    const after = read(row, 'candidate')
    const checks = pairedChecks(row).map(check => {
      const disputed = (['original', 'candidate'] as const).some(side =>
        disputeAffects(scope.disputes, row, { comparison, side, criterion: check.id }))
      return disputed ? { ...check, change: 'unknown' as const } : check
    })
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
      checks.some(item => item.change === (to === 'pass' ? 'fixed' : 'regressed')) ||
      titles.some(
        (r) => read(row, 'original', r) === from && read(row, 'candidate', r) === to,
      )
    if (moved('pass', 'fail')) assessment.losses++
    if (!moved('fail', 'pass')) continue
    gains.add(row)
    if (configurations && observedChange(row, configurations.baseline, configurations.candidate, changed, reordered))
      observed = true
  }
  assessment.gains = gains.size
  if (!repeat) {
    assessment.paired = paired.size
    assessment.publicPairs = [...paired].filter(row => row.kind === 'development').length
  }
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
  assessment.efficiency = compareEfficiency(cases, repeat ? new Set() : paired, plans, configurations)
  reportFailure(scope, assessment, repeat ? new Set() : paired)
  return { gains, incomplete, mismatchedStarts, repeat, singles: singles.size }
}

// Match the commissioned case, never a similar prompt or an unrelated improvement.
// These are first-answer facts. Later attempts and disputes remain separately visible.
export function reportFailure(scope: Scope, assessment: Assessment, paired = new Set<Comparison>()) {
  const caseId = scope.plans?.repairTargetCaseId
  if (!caseId) return
  const ref = scope.mandatory.find(item => item.id === caseId)
  const matches = ref ? scope.cases.filter(row => matchesAssignment(row, ref, scope.plans ?? {})) : []
  const target = matches.length === 1 ? matches[0] : undefined
  const result = (side: 'original' | 'candidate') => {
    if (!target?.[side]) return 'missing'
    if (target.error || scope.inconsistent.has(target) ||
        (target.review && !['accept', 'overlap'].includes(target.review.status))) return 'uncertain'
    if (scope.ungraded.has(target)) return 'observed'
    return scope.read(target, side) ?? 'uncertain'
  }
  const otherInputs = [...paired].filter(row => target && row.review?.status !== 'overlap' &&
    key(row) !== key(target) && scope.read(row, 'original') === 'pass' && scope.read(row, 'candidate') === 'pass')
  assessment.reportedFailure = {
    caseId, original: result('original'), candidate: result('candidate'),
    comparable: !!target && paired.has(target), otherInputsBothPassed: new Set(otherInputs.map(key)).size,
  }
}
