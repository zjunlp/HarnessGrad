import type { RequirementLink } from '../contract.ts'
import type { AcceptanceCondition } from './acceptance-contract.ts'
import type { GradingRecord } from './evaluation/types.ts'

// Indices point to actual control executions. A whole-answer failure or
// a failure on another file cannot demonstrate sensitivity to this item.
export function controlEvidence(record: GradingRecord | undefined, id: string, reviewerOnly = true) {
  const positive: number[] = [],
    negative: number[] = [],
    joint: number[] = []
  if (record?.status === 'validated') {
    for (const [i, check] of record.checks.entries()) {
      if (!check.passed || !check.source || (reviewerOnly && check.source !== 'reviewer')) continue
      if (check.expected[id] === 'pass' && check.actual[id] === 'pass') positive.push(i + 1)
      if (check.expected[id] !== 'fail' || check.actual[id] !== 'fail' || !check.triggered?.includes(id)) continue
      if (check.joint) joint.push(i + 1)
      else negative.push(i + 1)
    }
  }
  return { positive, negative, joint }
}

// Check numbers are one-based in the run's visible comparison list.
// A linked task can provide context for a file or execution check.
export interface RequirementCoverage extends RequirementLink {
  requirement: string
  source: 'goal' | 'reference'
  // Earlier records and case-only plans omit the condition types.
  kinds?: NonNullable<AcceptanceCondition['kind']>[]
  checks: number[]
  independent: number[]
  status: 'passed' | 'failed' | 'unverified' | 'missing' | 'not_applicable'
}

export function requiresIndependentCase(row: RequirementCoverage) {
  return !row.kinds?.length || row.kinds.includes('behavior')
}

// Persist the public assessment separately from reserved cases so a resume
// does not replan half of a test suite. No generated answers belong here.
export interface EvaluationPlan {
  requirements: {
    requirement: string
    source: 'goal' | 'reference'
    publicChecks: number[]
  }[]
  targets: { purpose: string; requirements: string[]; status?: 'verified' | 'unverified' }[]
  unavailable?: boolean
  contextDigest?: string
}
