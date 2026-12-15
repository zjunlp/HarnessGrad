import type { Run } from '../contract.ts'

// Each candidate cites a different download from one publisher.
export function citedDocuments(
  ...versions: string[]
): Required<Pick<Run, 'selectedAttempt' | 'attempts' | 'sources' | 'evidence'>> {
  const sources = versions.map((sha256, i) => ({
    id: 'source-' + i,
    url: 'https://example.invalid/policy',
    title: 'PRIVATE title',
    excerpt: 'PRIVATE policy',
    sha256,
    textSha256: 'text-' + sha256,
    accessedAt: i,
  }))
  const evidence = sources.map((source, i) => ({
    ...source,
    id: 'evidence-' + i,
    kind: 'document' as const,
    sourceId: source.id,
    at: i,
  }))
  return {
    sources,
    evidence,
    selectedAttempt: 1,
    attempts: evidence.map(({ id }) => ({
      reason: 'PRIVATE reason',
      changes: [],
      skills: [{ name: 'format', summary: 'PRIVATE summary', markdown: 'PRIVATE body' }],
      citations: [{ component: 'format', evidenceId: id, claim: 'PRIVATE rule' }],
    })),
  }
}
