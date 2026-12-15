import type { Comparison } from '../contract.ts'

export interface Variant {
  remove?: string[]
  replace?: { name: string; catalogId: string }[]
  pruneUnusedTools?: boolean
}

// The Console and both kinds of comparison must interpret the same pair alike.
export function comparisonOutcome(
  row: Comparison,
): 'gain' | 'loss' | 'bothPass' | 'bothFail' | 'unresolved' | 'conflict' {
  const a = row.originalVerdict?.status
  const b = row.candidateVerdict?.status
  if (row.error || !row.original || !row.candidate || !a || !b || a === 'uncertain' || b === 'uncertain')
    return 'unresolved'
  if (a === b) return a === 'pass' ? 'bothPass' : 'bothFail'
  if (!row.check.fileTask && row.original.output === row.candidate.output) return 'conflict'
  return b === 'pass' ? 'gain' : 'loss'
}

export interface ComponentObservation {
  name: string
  access?: 'loaded' | 'read'
  calls?: Partial<Record<'succeeded' | 'failed' | 'unknown', number>>
}

export interface ContrastReport {
  // 0 compares against the current starting combination.
  control: number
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
    beforeMs?: number
    afterMs?: number
  }[]
}
