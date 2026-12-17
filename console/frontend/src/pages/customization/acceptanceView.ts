import type { Comparison, Run } from '../../../../../customization/contract';
import type { AcceptanceCondition, AcceptanceProof, AcceptanceSpace } from '../../../../../customization/src/acceptance-contract';
import { invalidFor } from '../../../../../customization/src/assessment-score.ts';

// The same words may appear in both the goal and a reference, or under
// different revisions. A check for one must not certify the other.
function requirementKey(item: AcceptanceCondition | NonNullable<Run['coverage']>[number]) {
  const authority = item.source === 'reference' ? item.authorityQuote?.trim() : undefined;
  return JSON.stringify([item.source ?? 'goal', item.requirement, item.requirementId, item.requirementVersion, authority || null]);
}

// The review can link a condition to the measured answer after the task was
// written. Use the coverage saved for this version, including those links.
export function evidenceScope(row: Comparison, number: number, coverage: Run['coverage'],
  requirement?: string | AcceptanceCondition, title?: string) {
  if (row.kind === 'development') return 'public';
  if (row.source === 'history' || row.usedInReview?.length) return 'replay';
  if (row.kind !== 'validation') return 'other';
  if (row.review?.status === 'overlap') return 'replay';
  if (row.review && row.review.status !== 'accept') return 'other';
  if (invalidFor(row, title)) return 'other';
  // Several conditions can share one requirement. A case may be independent
  // for only one of them, even when the requirement links to this case.
  if (row.review?.independentCoverage && !row.review.independentCoverage.some(item =>
    (!title || item === title) && !invalidFor(row, item))) return 'other';
  const independent = coverage?.some(r => {
    if (!r.independent.includes(number)) return false;
    if (requirement === undefined) return true;
    if (typeof requirement === 'string') return r.requirement === requirement;
    return requirementKey(r) === requirementKey(requirement);
  });
  return independent ? 'independent' : 'other';
}

export function caseGroup(row: Comparison, number: number, policy: Run['policy'], coverage: Run['coverage']) {
  if (row.kind !== 'validation') return row.kind;
  const scope = evidenceScope(row, number, coverage);
  if (scope === 'replay') return 'replay';
  if (policy === 'specified') return 'specified';
  return scope === 'independent' ? 'independent' : 'validation';
}

type Finding = { condition: AcceptanceCondition; proofs: AcceptanceProof[] };

// Each decision belongs to a condition. Proofs can support several conditions,
// and an inspection can leave a useful record without settling any of them.
export function groupEvidence(space: Pick<AcceptanceSpace, 'conditions' | 'proofs'>) {
  const requirements = new Map<string, Finding[]>();
  const bySource = space.conditions.some(c => c.source === 'reference' || c.requirementId || c.requirementVersion);
  const used = new Set<AcceptanceProof>();
  let passed = 0;
  let failed = 0;
  for (const condition of space.conditions) {
    const matches = space.proofs.filter(proof =>
      condition.proofIds?.includes(proof.id) || proof.conditionIds.includes(condition.id));
    for (const proof of matches) used.add(proof);
    const key = bySource ? requirementKey(condition) : condition.requirement;
    const group = requirements.get(key) ?? [];
    group.push({ condition, proofs: matches });
    requirements.set(key, group);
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
