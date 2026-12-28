import type { Comparison, ResearchFinding } from '../contract.ts'

// Resolve links only inside the caller's authorized workspace. Corrections
// may change both the wording of a claim and the document it cites.
export function findingHistory(entries: ResearchFinding[], readable: (item: ResearchFinding) => boolean) {
  const visible = entries.filter(readable)
  const ids = new Set(visible.map(f => f.id))
  const replacements = new Map(visible.filter(f => f.supersedes).map(f => [f.supersedes!, f.id]))
  return visible.map(({ supersedes, ...item }) => {
    const replacedBy = replacements.get(item.id)
    return {
      ...item,
      ...(supersedes && ids.has(supersedes) && { supersedes }),
      ...(replacedBy && { replacedBy }),
    }
  })
}

export function linkedFindings<T extends ResearchFinding>(
  history: T[], evidenceIds: Iterable<string>, claims: string[] = [], findingIds: string[] = [],
) {
  const ids = new Set(evidenceIds)
  const matching = new Set(findingIds)
  const byClaim = Map.groupBy(history, entry => entry.claim)
  const byId = new Map(history.map(entry => [entry.id, entry]))
  const corrections = Map.groupBy(history, entry => entry.supersedes)
  const pending = history.filter(entry => matching.has(entry.id) || (entry.evidenceId && ids.has(entry.evidenceId)))
  for (const claim of claims) pending.push(...byClaim.get(claim) ?? [])
  const seen = new Set<string>()
  for (const item of pending) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    const prior = item.supersedes && byId.get(item.supersedes)
    if (prior) pending.push(prior)
    pending.push(...corrections.get(item.id) ?? [], ...byClaim.get(item.claim) ?? [])
    byClaim.delete(item.claim)
  }
  return history.filter(item => seen.has(item.id))
}

export function caseEvidenceIds(row: Pick<Comparison, 'check' | 'review'>) {
  const materials = row.check.trialMaterials
  return [...new Set([
    ...materials?.evidenceIds ?? [],
    ...materials?.criterionEvidence?.flatMap(item => item.evidenceIds) ?? [],
    ...materials?.files?.flatMap(file => file.evidenceId ? [file.evidenceId] : []) ?? [],
    ...row.review?.sourceEvidenceIds ?? [],
  ])]
}
