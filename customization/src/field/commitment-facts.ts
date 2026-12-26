import type { Run, Skill } from '../../contract.ts'
import { conditionTitle } from '../acceptance-contract.ts'
import { selectedPlanGaps } from '../acceptance-evidence.ts'
import { objectives } from '../acceptance/assessment/benefits.ts'
import { effectiveStatus } from '../assessment-score.ts'
import type { Assessment } from '../decision-contract.ts'
import { compareEfficiency } from '../decision-efficiency.ts'
import { unassignedFailure } from '../requirement-comparison.ts'
import type { FieldReport } from './types.ts'

// Only frozen user requirements and the execution-derived independent evidence
// authenticated by this report can establish an objective. Optional agent plans
// and advisory shortfalls are reported separately without blocking adoption.
export function commitmentFacts(run: Run, report: FieldReport, baseline: Skill[] = []) {
  const space = run.acceptance!
  const { basis, conditions } = space
  const facts: Pick<Assessment, 'efficiency' | 'improvementTargets'> = {}
  const independent = report.coverage.independent ?? { candidate: [], original: [], paired: [], gains: [] }
  const rows = run.comparisons ?? []
  if (basis?.efficiency?.length && run.skills) {
    const paired = new Set(rows.filter((_, i) => independent.paired.includes(i + 1)))
    // Verify the prospective committed state without publishing a partial report.
    const context = { ...run, acceptance: { ...space, status: 'completed' as const } }
    facts.efficiency = compareEfficiency(rows, paired, paired, context, { baseline, candidate: run.skills })
  }
  const improvedConditions = new Set<string>()
  for (const id of basis?.improvementIds ?? []) {
    const c = conditions.find(c => c.id === id)
    if (!c) continue
    const title = conditionTitle(c)
    for (const n of independent.gains) {
      const row = rows[n - 1]
      if (!row || !space.proofs.some(p => p.kind === 'comparison' && p.comparison === n && p.conditionIds.includes(id)))
        continue
      if (!unassignedFailure(row, 'original', title) && effectiveStatus(row, 'original', title) === 'fail' &&
          effectiveStatus(row, 'candidate', title) === 'pass') improvedConditions.add(id)
    }
  }
  const { issues } = objectives({ space }, facts, { improvedConditions })
  const pending = commitmentGaps(run, space)
  return { facts, issues: [...issues, ...pending.issues], advisoryGaps: pending.advisoryGaps, failed: pending.failed }
}

// A supplemental reply can add a user requirement without changing any cited answer.
// Report genuine unmet user-committed obligations explicitly while keeping optional
// agent plan shortfalls in advisoryGaps rather than blocking issues.
export function commitmentGaps(run: Run, space: NonNullable<Run['acceptance']>) {
  const { conditions } = space
  const issues: string[] = []
  const advisoryGaps: string[] = []
  const gaps = selectedPlanGaps(run, space)
  if (gaps?.committedRemaining || gaps?.committedRepeatsRemaining) {
    const missing: string[] = []
    if (gaps.committedRemaining) missing.push(`${gaps.committedRemaining} 个约定样本`)
    if (gaps.committedRepeatsRemaining) missing.push(`${gaps.committedRepeatsRemaining} 次约定复测`)
    issues.push(`约定的${missing.join('、')}尚未全部完成。`)
  }
  if (gaps?.failed.size) issues.push(`已登记要求（${[...gaps.failed].join('、')}）有复测未通过。`)
  if (gaps?.advisoryGaps.length) advisoryGaps.push(...gaps.advisoryGaps)
  const unmet = conditions
    .filter(c => c.status !== 'not_applicable' &&
      (c.status !== 'passed' || gaps?.committedConditions.has(c.id) || gaps?.unstable.has(c.id)))
    .map(c => c.id)
  if (unmet.length)
    issues.push(`有已登记的要求（${unmet.join('、')}）未核实或未通过。`)
  const failed = !!gaps?.failed.size || conditions.some(c => c.status === 'failed')
  return { issues, advisoryGaps, failed }
}
