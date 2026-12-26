import type { Comparison, Run } from '../contract.ts'
import type { Execution } from '../src/project-contract.ts'
import { componentDigest } from '../src/components.ts'
import { digest, executionVersion, publicTrialBinding, taskInput } from '../src/execution.ts'
import { issuePublicCase } from '../src/public-cases.ts'

export function publicRef(example = 1) {
  return { id: 'case-' + example, example, revision: 1, round: 0 }
}

export function bindTrial(run: Run, row: Comparison, item: Execution, candidate = item.side === 'original' ? 0 : 1) {
  if (row.grading) item.grading = row.grading.version
  if (candidate) item.components = digest(run.attempts![candidate - 1].skills.map(componentDigest))
  item.version = executionVersion(row.check, item, run.browserEnvironment)
  item.publicTrial = { candidate, binding: publicTrialBinding(run, row, item.side, candidate) }
}

export function candidateTrial(run: Run, row: Comparison, environment: string) {
  const state = { input: taskInput(row.check), components: digest(run.skills!.map(componentDigest)), environment }
  const version = executionVersion(row.check, state, run.browserEnvironment)
  if (row.kind !== 'development') return { ...state, version }
  row.publicCase = issuePublicCase(run, run.comparisons!.length + 1)
  const publicTrial = { candidate: 1, binding: publicTrialBinding(run, row, 'candidate', 1) }
  return { ...state, version, publicTrial }
}
