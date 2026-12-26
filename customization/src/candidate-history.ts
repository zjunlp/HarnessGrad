import type { Attempt, Comparison, Skill } from '../contract.ts'
import { componentDigest } from './components.ts'
import { comparisonOutcome, contrastScope, sameDeployment } from './contrast-contract.ts'
import { componentChanges } from './contrast.ts'
import { invalidFor, unavailable } from './assessment-score.ts'
import { digest } from './execution.ts'
import { publicResult } from './trial-files.ts'
import { CheckIssue } from './trials.ts'

export function branchSource(attempts: Attempt[], baseline: Skill[], parent: unknown, take: unknown = []) {
  function version(id: unknown) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 || id > attempts.length)
      throw new CheckIssue('请选择已保存的候选编号，0 表示起始版。')
    return id
  }
  const base = version(parent)
  const skills = (id: number) => id === 0 ? baseline : attempts[id - 1].skills
  const previous = new Map(skills(base).map(skill => [skill.name, skill]))
  const donors = new Map<string, number>()
  if (!Array.isArray(take)) throw new CheckIssue('take 请按组件列出来源。')
  for (const entry of take) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).some(k => !['candidate', 'name'].includes(k)))
      throw new CheckIssue('每个来源需要 candidate 和 name。')
    const id = version(entry.candidate)
    const skill = skills(id).find(s => s.name === entry.name)
    if (!skill || donors.has(skill.name)) throw new CheckIssue('来源组件不存在或同名冲突，请用 list_candidates 核对。')
    donors.set(skill.name, id)
    previous.set(skill.name, skill)
  }
  return {
    base, changeBase: skills(base), previous: [...previous.values()], donors,
    lineage(result: Skill[]): NonNullable<Attempt['lineage']> {
      return {
        base,
        components: result.map(skill => {
          const prior = previous.get(skill.name)
          return { name: skill.name, digest: componentDigest(skill),
            ...(prior && { from: donors.get(skill.name) ?? base, sourceDigest: componentDigest(prior) }) }
        }),
        removed: skills(base).filter(s => !result.some(r => r.name === s.name)).map(s => s.name),
      }
    },
  }
}

// A single candidate can participate in multiple distinct experiments.
// Prose predictions cannot be proved or disproved by a score transition alone.
export function observations(
  attempts: Attempt[], rows: Comparison[], attempt: Attempt, control: number, baseline: Skill[],
) {
  const priorSkills = control ? attempts[control - 1]?.skills : baseline
  const repeat = !priorSkills || sameDeployment(contrastScope(componentChanges(priorSkills, attempt.skills)))
  return rows.filter(base => base.kind === 'development' && base.publicCase).map(base => {
    const after = publicResult(attempt, base)
    const before = control && attempts[control - 1] ? publicResult(attempts[control - 1], base) : undefined
    const prior = control ? before?.candidate : base.original
    const verdict = control ? before?.candidateVerdict : base.originalVerdict
    const left = prior && (control ? before?.executionIds?.candidate : base.executionIds?.original)
    const right = after?.candidate && after.executionIds?.candidate
    // The selected public row may have been reviewed after these branch
    // snapshots were stored. Its ruling still applies to this check.
    const disputed = invalidFor(base) || unavailable(base) ||
      (before && (invalidFor(before) || unavailable(before) ||
        (before.review && !['accept', 'overlap'].includes(before.review.status))))
    const outcome = left && right && after && !disputed && !repeat
      ? comparisonOutcome({ ...after, original: prior, originalVerdict: verdict }) : 'unresolved'
    return { example: base.publicCase!.example, control, outcome, before: left, after: right,
      checkDigest: digest([base.check, base.grading?.version]) }
  })
}
