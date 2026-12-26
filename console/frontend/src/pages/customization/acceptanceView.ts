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
  if (row.source === 'history') return 'replay';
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

// Preserve the server's grouped verdict. A plan slot, a grader probe and
// a business condition are different observations even on the same input.
export function groupDecision(coverage: Run['coverage'], condition: AcceptanceCondition) {
  return coverage?.find(item => requirementKey(item) === requirementKey(condition))?.status;
}

export function missingGroups(space: AcceptanceSpace, condition: AcceptanceCondition) {
  return space.casePlan?.progress?.items?.filter(item => item.missingConditionIds?.includes(condition.id))
    .map(item => item.id) ?? [];
}

// The reviewer may have judged a condition before the latest evidence was
// reconciled. Historical rounds retain their own observations.
export function assessedConditions(conditions: AcceptanceCondition[], report?: Run['evidenceReport']) {
  if (!report) return conditions;
  const statuses = new Map(report.claims.map(claim => [claim.conditionId, claim.status]));
  const paired = new Set(report.pairedCases);
  return conditions.map(condition => {
    const status = statuses.get(condition.id);
    const current = status && status !== condition.status ? { ...condition, status, reason: undefined } : condition;
    const changes = condition.comparison;
    if (!changes) return current;
    const retained = (number: number) => paired.has(number);
    return { ...current, comparison: {
      fixed: changes.fixed.filter(retained), regressed: changes.regressed.filter(retained),
      unchanged: changes.unchanged.filter(retained), unknown: changes.unknown.filter(retained),
    } };
  });
}

export function needsReview(condition: AcceptanceCondition) {
  return condition.status !== 'not_applicable' &&
    (condition.status !== 'passed' || !!condition.comparison?.regressed.length);
}

// Conditions that apply only to new deliverables may be out of scope
// when retaining a baseline. Only the service can make that determination.
export function conditionCounts(conditions: Pick<AcceptanceCondition, 'status'>[]) {
  const passed = conditions.filter(c => c.status === 'passed').length;
  const failed = conditions.filter(c => c.status === 'failed').length;
  const excluded = conditions.filter(c => c.status === 'not_applicable').length;
  const applicable = conditions.length - excluded;
  return { applicable, excluded, passed, failed, unresolved: applicable - passed - failed };
}

type Finding = { condition: AcceptanceCondition; proofs: AcceptanceProof[] };

// Each decision belongs to a condition. Proofs can support several conditions,
// and an inspection can leave a useful record without settling any of them.
export function groupEvidence(space: Pick<AcceptanceSpace, 'conditions' | 'proofs'>) {
  const requirements = new Map<string, Finding[]>();
  const bySource = space.conditions.some(c => c.source === 'reference' || c.requirementId || c.requirementVersion);
  const used = new Set<AcceptanceProof>();
  for (const condition of space.conditions) {
    const matches = space.proofs.filter(proof =>
      condition.proofIds?.includes(proof.id) || proof.conditionIds.includes(condition.id));
    for (const proof of matches) used.add(proof);
    const key = bySource ? requirementKey(condition) : condition.requirement;
    const group = requirements.get(key) ?? [];
    group.push({ condition, proofs: matches });
    requirements.set(key, group);
  }
  return {
    requirements,
    ...conditionCounts(space.conditions),
    other: space.proofs.filter(proof => !used.has(proof)),
  };
}
