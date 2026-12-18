import type { Comparison, Run, Skill } from '../../../contract.ts'
import { differentScope, differentStart, effectiveStatus, invalidFor } from '../../assessment-score.ts'
import { requirementChanges, summarizeChanges } from '../../requirement-comparison.ts'
import { componentChanges, observedChange } from '../../contrast.ts'
import { contrastScope } from '../../contrast-contract.ts'
import type { Assessment } from '../../decision-contract.ts'
import { compareEfficiency } from '../../decision-efficiency.ts'
import { independentRequirements } from '../../evidence-overlap.ts'
import { caseKey } from '../../records.ts'
import type { taskScope } from './fulfillment.ts'

function key(c: Comparison) {
  return caseKey(c.check.prompt, c.check.fileTask)
}

function independentGain(row: Comparison, space?: Run['acceptance']) {
  const before = row.originalVerdict
  const independent = independentRequirements(row, space?.conditions, 'candidate')
  if (!before?.findings) {
    // An aggregate failure might be entirely due to a repeated condition.
    return (
      effectiveStatus(row, 'original') === 'fail' &&
      effectiveStatus(row, 'candidate') === 'pass' &&
      independent?.length === row.review?.covers?.length
    )
  }
  return independent?.some(
    (r) => effectiveStatus(row, 'original', r) === 'fail' && effectiveStatus(row, 'candidate', r) === 'pass',
  )
}

export type Configurations = { baseline: Skill[]; candidate: Skill[] }

// Compare like-for-like judgments only. When a task fails on both sides,
// a fixed condition and a new regression can coexist in the same task.
export function compareCases(
  scope: ReturnType<typeof taskScope>, assessment: Assessment, fresh: Set<Comparison>, configurations?: Configurations,
) {
  const { cases, inconsistent, plans } = scope
  const changes = configurations && componentChanges(configurations.baseline, configurations.candidate)
  const changed = new Set(
    changes
      ?.filter((item) => !(item.parts.length === 1 && item.parts[0] === 'source'))
      .map((item) => item.name),
  )
  if (changes) assessment.scope = contrastScope(changes)
  const repeat = assessment.scope === 'unchanged' || assessment.scope === 'sourceOnly'
  const singles = new Set(cases.filter(row => {
    // Repair mode always requests both versions, including for a task
    // originally proposed as a public single-version trial.
    if (invalidFor(row) || scope.policy === 'repair') return false
    const plan = row.kind === 'validation' ? scope.space?.casePlan : plans?.trialPlan
    const item = plan?.items.find(i => i.id === row.planId)
    return item ? item.method === 'selected' : !!row.candidateOnly
  }))
  const excluded = new Set([...inconsistent, ...singles, ...cases.filter(c => c.seal || c.sealed)])
  const byRequirement = requirementChanges(repeat ? [] : cases, excluded)
  const requirements = summarizeChanges(byRequirement)
  if (requirements) assessment.requirements = requirements
  const gains = new Set<Comparison>()
  const independent = new Set<Comparison>()
  const paired = new Set<Comparison>()
  let incomplete = false
  let mismatchedStarts = 0
  let observed = false
  for (const row of cases) {
    if (invalidFor(row)) continue
    // A planned single-sided check can establish fulfillment, never a gain.
    if (singles.has(row)) continue
    const before = effectiveStatus(row, 'original')
    const after = effectiveStatus(row, 'candidate')
    if (
      excluded.has(row) ||
      differentScope(row) ||
      (row.review && !['accept', 'overlap'].includes(row.review.status)) ||
      !row.original || !row.candidate ||
      !before ||
      !after ||
      before === 'uncertain' ||
      after === 'uncertain'
    ) {
      if (differentStart(row)) mismatchedStarts++
      incomplete = true
      continue
    }
    paired.add(row)
    if (repeat) continue
    const titles =
      row.originalVerdict?.findings && row.candidateVerdict?.findings
        ? (row.review?.covers ??
          row.check.requirements ??
          row.originalVerdict.findings.map((f) => f.requirement))
        : []
    const moved = (from: 'pass' | 'fail', to: 'pass' | 'fail') =>
      (before === from && after === to) ||
      titles.some(
        (r) => effectiveStatus(row, 'original', r) === from && effectiveStatus(row, 'candidate', r) === to,
      )
    if (moved('pass', 'fail')) assessment.losses++
    if (!moved('fail', 'pass')) continue
    gains.add(row)
    if (fresh.has(row) && independentGain(row, plans?.acceptance)) independent.add(row)
    if (configurations && observedChange(row, configurations.baseline, configurations.candidate, changed))
      observed = true
  }
  assessment.gains = gains.size
  assessment.independentGains = independent.size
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
  const target = cases.find(c => c.kind === 'development')
  const repaired = !!target && gains.has(target)
  const preserved = repaired && [...paired].some(row => row.review?.status !== 'overlap' && key(row) !== key(target) &&
    effectiveStatus(row, 'original') === 'pass' && effectiveStatus(row, 'candidate') === 'pass')
  return { gains, independent, incomplete, mismatchedStarts, repeat, singles: singles.size, repaired, preserved, byRequirement }
}
