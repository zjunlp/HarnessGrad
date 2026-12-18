import type { AcceptanceCondition, AcceptanceProof, AcceptanceSpace } from '../../acceptance-contract.ts'

// Only the locked bundle can establish absence. Metadata from an unsuccessful
// inspection or a catalog original cannot contradict or confirm that absence.
export function artifactEvidence(space: AcceptanceSpace) {
  const locked = space.status !== 'preparing' && space.status !== 'prepared'
  const inspected = space.proofs.filter(p => p.kind === 'inspect_component' &&
    (p.status === 'uncertain' || p.status === 'pass') && (!p.authorActivity || p.comparedDelivery) && p.artifact)
  const inventories = new Set(inspected.filter(p => !p.authorActivity && p.artifact?.subject === 'inventory' &&
    Number.isSafeInteger(p.artifact.count) && p.artifact.count! >= 0))
  const knownChange = inspected.some(p => p.artifact?.changed)
  const knownPresent = knownChange || inspected.some(p => p.artifact?.subject === 'contents' || (p.artifact?.count ?? 0) > 0)
  const inconsistent = knownPresent && inspected.some(p => inventories.has(p) && p.artifact?.count === 0)
  function inventory(c: AcceptanceCondition, p: AcceptanceProof) {
    return locked && !inconsistent && inventories.has(p) && p.conditionIds.includes(c.id)
  }

  function missing(c: AcceptanceCondition, p: AcceptanceProof) {
    return c.kind === 'artifact' && c.artifactScope === 'required' && !knownPresent &&
      p.artifact?.count === 0 && inventory(c, p)
  }

  function inapplicable(c: AcceptanceCondition, proofs: AcceptanceProof[]) {
    if (c.kind !== 'artifact') return false
    if (c.artifactScope === 'new')
      return !knownChange && proofs.some(p => p.artifact?.changed === false && inventory(c, p))
    if (c.artifactScope === 'delivered')
      return !knownPresent && proofs.some(p => p.artifact?.count === 0 && inventory(c, p))
    return false
  }

  return { missing, inapplicable, inconsistent }
}
