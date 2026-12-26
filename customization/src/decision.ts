import type { Comparison, EvaluationPolicy, Run, Skill } from '../contract.ts'
import { benefitFacts, objectives } from './acceptance/assessment/benefits.ts'
import { compareCases, type Configurations } from './acceptance/assessment/comparison.ts'
import { fulfillment, taskScope, type ScopePlans } from './acceptance/assessment/fulfillment.ts'
import { decide } from './acceptance/decision/selection.ts'
import type { Assessment, Selection } from './decision-contract.ts'
import type { RequirementCoverage } from './evaluation-contract.ts'
import { needsDeliveryReview } from './review-policy.ts'

type Plans = ScopePlans

export function components(run?: Run): Skill[] {
  return run?.skills ?? (run?.skill ? [run.skill] : [])
}

function facts(selected: ReturnType<typeof fulfillment>, baseline = selected): Assessment {
  return {
    fulfillment: selected.status,
    baseline: baseline.status,
    observations: {
      selected: selected.observations,
      ...(selected !== baseline && { baseline: baseline.observations }),
    },
    comparison: 'notCompared',
    contribution: 'notCompared',
    gains: 0,
    losses: 0,
    independentGains: 0,
    gaps: [...selected.gaps, ...(selected === baseline ? [] : baseline.gaps.map(gap => '起始版本' + gap))],
    gapDetails: { selected: selected.gaps, baseline: selected === baseline ? [] : baseline.gaps, comparison: [] },
  }
}

function selectionValue(value: unknown): Selection | undefined {
  return value === 'adopt' || value === 'keep' || value === 'alternatives' || value === 'no_selection'
    ? value
    : undefined
}

function recommendation({ policy, ablation, plans }: ReturnType<typeof taskScope>) {
  // A commissioned delivery review produces its own independent report.
  // Otherwise non-trial, non-ablation runs carry the author's explicit recommendation,
  // falling back to an existing Selection decision on recomputation when recommendation was omitted.
  return !ablation && policy !== 'trial' && !(plans && needsDeliveryReview(plans))
    ? plans?.recommendation ?? selectionValue(plans?.decision)
    : undefined
}

export function originalSummary(
  comparisons: Comparison[],
  policy: EvaluationPolicy = 'independent',
  coverage?: RequirementCoverage[],
  plans?: Plans,
) {
  const scope = taskScope(comparisons, policy, plans)
  const original = fulfillment(scope, 'original', coverage)
  const { prefix, summary } = original
  const assessment = facts(original)
  const { issues, vetoKeep } = objectives(scope, assessment)
  if (policy === 'repair') issues.push('仅测起始版本，尚未核实修复效果。')
  assessment.gaps!.push(...issues)
  assessment.gapDetails!.comparison.push(...issues)
  summary.limitations.push(...issues)
  return {
    ...summary,
    ...decide({
      assessment, policy, candidate: false, prefix, issue: original.issue, comparisonIssue: issues[0],
      vetoKeep, requested: recommendation(scope), deliveryReview: plans?.deliveryReview,
    }),
  }
}

export function resultSummary(
  comparisons: Comparison[],
  policy: EvaluationPolicy = 'independent',
  coverage?: RequirementCoverage[],
  configurations?: Configurations,
  plans?: Plans,
) {
  const scope = taskScope(comparisons, policy, plans)
  const candidate = fulfillment(scope, 'candidate', coverage)
  const baseline = fulfillment(scope, 'original', coverage, false)
  const { summary, prefix, fresh } = candidate
  const assessment = facts(candidate, baseline)
  const comparison = compareCases(scope, assessment, fresh, configurations)
  const { issues, benefit, vetoKeep } = benefitFacts(scope, assessment, comparison, !!configurations, summary.limitations)
  assessment.gaps!.push(...issues)
  assessment.gapDetails!.comparison.push(...issues)
  summary.limitations.push(...issues)
  return {
    ...summary,
    ...decide({
      assessment, policy, candidate: true, prefix, issue: candidate.issue, comparisonIssue: issues[0],
      benefit, vetoKeep, requested: recommendation(scope), deliveryReview: plans?.deliveryReview,
    }),
  }
}
