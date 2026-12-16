import type { Comparison, Run } from '../../../../../customization/contract';
import type { AcceptanceCondition, AcceptanceProof, AcceptanceSpace } from '../../../../../customization/src/acceptance-contract';

// The review can link a condition to the measured answer after the task was
// written. Use the coverage saved for this version, including those links.
export function evidenceScope(row: Comparison, number: number, coverage: Run['coverage'], requirement?: string) {
  if (row.kind === 'development') return 'public';
  if (row.source === 'history') return 'replay';
  if (row.kind !== 'validation') return 'other';
  if (row.review?.status === 'overlap') return 'replay';
  const independent = coverage?.some(r =>
    (requirement === undefined || r.requirement === requirement) && r.independent.includes(number));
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
