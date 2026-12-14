export interface Variant {
  remove?: string[]
  replace?: { name: string; catalogId: string }[]
  pruneUnusedTools?: boolean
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
    beforeMs?: number
    afterMs?: number
  }[]
}
