import type { Comparison } from '../../../../../customization/contract';
import { conditionTitle, type AcceptanceCondition, type AcceptanceProof, type AcceptanceSpace } from '../../../../../customization/src/acceptance-contract.ts';

export function evidenceScope(row: Comparison, condition: AcceptanceCondition | undefined, independent: boolean) {
  if (row.source === 'history') return 'replay';
  if (row.kind === 'development') return 'public';
  if (row.kind !== 'validation' || condition?.kind !== 'behavior') return 'other';
  const title = conditionTitle(condition);
  const review = row.review;
  if (!review?.covers?.includes(title)) return 'other';
  if (review.independentCoverage && !review.independentCoverage.includes(title)) return 'replay';
  return independent ? 'independent' : 'other';
}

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
