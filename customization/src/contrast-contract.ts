import type { Answer, Comparison } from '../contract.ts'

export interface Variant {
  remove?: string[]
  replace?: { name: string; catalogId: string }[]
  pruneUnusedTools?: boolean
}

// A file task is graded on the submission, even if both chat replies are
// "done". An old result without an artifact record cannot prove identity.
export function sameFiles(a: Answer, b: Answer) {
  const left = a.artifacts
  const right = b.artifacts
  if (!left || !right || (a.extraArtifactCount ?? 0) !== (b.extraArtifactCount ?? 0)) return false
  const names = Object.keys(left)
  return (
    names.length === Object.keys(right).length &&
    names.every(
      (name) =>
        typeof left[name] === 'string' &&
        Object.hasOwn(right, name) &&
        left[name] === right[name] &&
        a.artifactEncodings?.[name] === b.artifactEncodings?.[name],
    )
  )
}

// The Console and both kinds of comparison must interpret the same pair alike.
export function comparisonOutcome(
  row: Comparison,
): 'gain' | 'loss' | 'bothPass' | 'bothFail' | 'unresolved' | 'conflict' {
  const a = row.originalVerdict?.status
  const b = row.candidateVerdict?.status
  if (
    row.error ||
    !row.original ||
    !row.candidate ||
    (a !== 'pass' && a !== 'fail') ||
    (b !== 'pass' && b !== 'fail')
  )
    return 'unresolved'
  if (a === b) return a === 'pass' ? 'bothPass' : 'bothFail'
  if (
    row.check.fileTask ? sameFiles(row.original, row.candidate) : row.original.output === row.candidate.output
  )
    return 'conflict'
  return b === 'pass' ? 'gain' : 'loss'
}

export interface ComponentObservation {
  name: string
  access?: 'loaded' | 'read'
  calls?: Partial<Record<'succeeded' | 'failed' | 'unknown', number>>
}

// Counts include the current pair. Each run contributes once for this case.
export interface RepeatSummary {
  gain: number
  loss: number
  bothPass: number
  bothFail: number
  unresolved: number
  scoringConflict: boolean
  varied: boolean
}

export interface ContrastReport {
  // 0 compares against the current starting combination.
  control: number
  scope?: 'single' | 'joint' | 'sourceOnly' | 'unchanged'
  changes: {
    name: string
    action: 'add' | 'remove' | 'edit' | 'replace'
    parts: string[]
    before?: string
    after?: string
  }[]
  checks: {
    example: number
    outcome: 'gain' | 'loss' | 'bothPass' | 'bothFail' | 'unresolved'
    before: string[]
    after: string[]
    observations?: { before: ComponentObservation[]; after: ComponentObservation[] }
    scoringConflict?: boolean
    repeats?: RepeatSummary
    beforeMs?: number
    afterMs?: number
  }[]
}

export function contrastScope(changes: ContrastReport['changes']): NonNullable<ContrastReport['scope']> {
  if (!changes.length) return 'unchanged'
  if (changes.every((c) => c.parts.length === 1 && c.parts[0] === 'source')) return 'sourceOnly'
  return changes.length === 1 ? 'single' : 'joint'
}
