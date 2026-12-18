import type { Comparison, EvaluationPolicy, Run, Skill } from '../contract.ts'
import { benefitFacts, objectives } from './acceptance/assessment/benefits.ts'
import { compareCases, type Configurations } from './acceptance/assessment/comparison.ts'
import { fulfillment, taskScope } from './acceptance/assessment/fulfillment.ts'
import { decide } from './acceptance/decision/selection.ts'
import type { Assessment } from './decision-contract.ts'
import type { DecisionContext as Plans } from './decision-efficiency.ts'
import type { RequirementCoverage } from './evaluation-contract.ts'

export function components(run?: Run): Skill[] {
  return run?.skills ?? (run?.skill ? [run.skill] : [])
}

function facts(selected: ReturnType<typeof fulfillment>, baseline = selected): Assessment {
  return {
    fulfillment: selected.status,
    baseline: baseline.status,
    comparison: 'notCompared',
    contribution: 'notCompared',
    gains: 0,
    losses: 0,
    independentGains: 0,
    gaps: [...selected.gaps, ...(selected === baseline ? [] : baseline.gaps.map(gap => '起始版本' + gap))],
  }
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
  if (policy === 'repair' && original.status === 'met') {
    assessment.fulfillment = assessment.baseline = 'unverified'
    issues.push('尚未复现需要修复的错误，请补充可复现的输入。')
  }
  assessment.gaps!.push(...issues)
  summary.limitations.push(...issues)
  return {
    ...summary,
    ...decide({
      assessment, policy, candidate: false, prefix, issue: original.issue, comparisonIssue: issues[0],
      vetoKeep, proposal: plans?.acceptance?.proposal,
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
  if (policy === 'repair' && assessment.fulfillment === 'met' && !comparison.repaired)
    assessment.fulfillment = 'unverified'
  assessment.gaps!.push(...issues)
  summary.limitations.push(...issues)
  return {
    ...summary,
    ...decide({
      assessment, policy, candidate: true, prefix, issue: candidate.issue, comparisonIssue: issues[0],
      hasPreference: scope.space?.considerations?.some(item => item.scope === 'preference'),
      benefit, vetoKeep, proposal: plans?.acceptance?.proposal,
    }),
  }
}
