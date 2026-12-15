import type { AcceptanceCondition, AcceptanceProof, AcceptanceSpace } from '../../../../../customization/src/acceptance-contract';

type Finding = { condition: AcceptanceCondition; proofs: AcceptanceProof[] };

// Each decision belongs to a condition. Proofs can support several conditions,
// and an inspection can leave a useful record without settling any of them.
export function groupEvidence(space: Pick<AcceptanceSpace, 'conditions' | 'proofs'>) {
  const requirements = new Map<string, Finding[]>();
  const used = new Set<AcceptanceProof>();
  let passed = 0;
  let failed = 0;
  for (const condition of space.conditions) {
    const matches = space.proofs.filter(proof =>
      condition.proofIds?.includes(proof.id) || proof.conditionIds.includes(condition.id));
    for (const proof of matches) used.add(proof);
    const group = requirements.get(condition.requirement) ?? [];
    group.push({ condition, proofs: matches });
    requirements.set(condition.requirement, group);
    if (condition.status === 'passed') passed++;
    if (condition.status === 'failed') failed++;
  }
  return {
    requirements,
    passed, failed,
    unresolved: space.conditions.length - passed - failed,
    other: space.proofs.filter(proof => !used.has(proof)),
  };
}
