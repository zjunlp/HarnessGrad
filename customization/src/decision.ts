import type { Comparison, Run, Skill } from '../contract.ts'
import { compareEfficiency } from './decision-efficiency.ts'
import { benefitFacts, objectives } from './acceptance/assessment/benefits.ts'
import { compareCases, reportFailure, type Configurations } from './acceptance/assessment/comparison.ts'
import { fulfillment, taskScope, type ScopePlans } from './acceptance/assessment/fulfillment.ts'
import type { Assessment } from './decision-contract.ts'
import type { RequirementCoverage } from './evaluation-contract.ts'
import { recommendationAuthor } from './review-policy.ts'

type Plans = ScopePlans

export function components(run?: Run): Skill[] {
  return run?.skills ?? (run?.skill ? [run.skill] : [])
}

// The independent review may have its own recommendation and population.
// Rebuild the commission from its current records both at review and at re-install.
export function commissionSummary(run: Run, baseline: Skill[] = []) {
  const rows = run.comparisons ?? []
  const main = run.skills
    ? resultSummary(rows, run.coverage, { baseline, candidate: run.skills }, run)
    : originalSummary(rows, run.coverage, run, baseline)
  if (run.recommendationRequest === 'required') {
    const author = recommendationAuthor(run)
    if (author === 'planner' && !run.selectionRationale?.decision)
      main.limitations.push('本次要求提供选版建议，主 Agent 尚未给出建议或说明无法判断的原因。')
    if (author === 'reviewer') {
      const findings = run.acceptance?.field?.report?.findings ?? []
      const corrected = new Set(findings.map(f => f.supersedes))
      if (!findings.some(f => f.action && !(f.id && corrected.has(f.id))))
        main.limitations.push('本次要求提供选版建议，复核 Agent 尚未给出建议或说明无法判断的原因。')
    }
  }
  if (run.priorDeliveryReview) main.limitations.push(run.priorDeliveryReview.note)
  if ((!run.skills || run.versionKind === 'bare') && run.installationTrials?.length)
    main.limitations.push('未生成交付包，约定的装后业务实测未执行。')
  if (run.versionKind === 'bare')
    main.limitations.push('候选为无插件的裸底座。本次不生成交付包，项目选用和本机安装保持不变。')
  return main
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
    gaps: [...selected.gaps, ...(selected === baseline ? [] : baseline.gaps.map(gap => '起始版本' + gap))],
    gapDetails: { selected: selected.gaps, baseline: selected === baseline ? [] : baseline.gaps, comparison: [] },
  }
}

function comparisonIssues(assessment: Assessment, issues: string[]) {
  assessment.gaps!.push(...issues)
  assessment.gapDetails!.comparison.push(...issues)
  const efficiency = assessment.efficiency?.filter(item => item.role !== 'observation') ?? []
  if (efficiency.some(item => item.status === 'unmet')) assessment.fulfillment = 'unmet'
  else if (assessment.fulfillment !== 'unmet' && efficiency.some(item => item.status === 'unverified'))
    assessment.fulfillment = 'unverified'
}

export function originalSummary(
  comparisons: Comparison[],
  coverage?: RequirementCoverage[],
  plans?: Plans,
  baseline: Skill[] = [],
) {
  const scope = taskScope(comparisons, plans, coverage)
  const original = fulfillment(scope, 'original', coverage)
  const { prefix, summary } = original
  const assessment = facts(original)
  assessment.efficiency = compareEfficiency(scope.cases, new Set(), plans, { baseline, candidate: [] })
  reportFailure(scope, assessment)
  const { issues } = objectives(assessment)
  comparisonIssues(assessment, issues)
  assessment.baseline = assessment.fulfillment
  summary.limitations.push(...issues)
  const conclusion = prefix + (original.issue ?? issues[0] ?? '')
  return { ...summary, assessment, conclusion: conclusion || '未记录计分首答。' }
}

export function resultSummary(
  comparisons: Comparison[],
  coverage?: RequirementCoverage[],
  configurations?: Configurations,
  plans?: Plans,
) {
  const scope = taskScope(comparisons, plans, coverage)
  const candidate = fulfillment(scope, 'candidate', coverage)
  const baseline = fulfillment(scope, 'original', coverage, false)
  const { summary, prefix } = candidate
  const assessment = facts(candidate, baseline)
  const comparison = compareCases(scope, assessment, configurations)
  const { issues } = benefitFacts(assessment, comparison, !!configurations, summary.limitations)
  comparisonIssues(assessment, issues)
  summary.limitations.push(...issues)
  const conclusion = prefix + (candidate.issue ?? issues[0] ?? '')
  return { ...summary, assessment, conclusion: conclusion || '未记录计分首答。' }
}
