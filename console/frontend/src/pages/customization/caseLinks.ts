import type { Comparison, Run, Stage } from '../../../../../customization/contract';

export function startingVersionOnly(run: Run) {
  return run.stage === 'unchanged' && !run.stoppedWithoutTarget && run.versionKind !== 'bare';
}

// A paused or interrupted run can resume with the same private cases.
export function reviewComplete(stage: Stage, space?: Run['acceptance']) {
  return (stage === 'ready' || stage === 'unchanged') && (!space || space.status === 'completed');
}

export function visibleCases(stage: Stage, rows: Comparison[] = [], space?: Run['acceptance']) {
  return rows.flatMap((row, index) =>
    row.kind === 'validation' && !reviewComplete(stage, space) ? [] : [{ row, number: index + 1 }]);
}

export function unsealedCase(rows: Comparison[] | undefined, number?: number) {
  return number ? rows?.[number - 1] : undefined;
}

// Observation numbers are local to this display. Never use a trial number or
// a matching prompt to find a submission, including after a version change.
export function publicObservations(run: Run) {
  if (!run.publicObservations?.length) return [];
  const receipts = new Map(run.executionHistory?.filter(entry => entry.scope === 'development').map(entry => [entry.id, entry]));
  const diagnostics = new Map(reviewComplete(run.stage, run.acceptance)
    ? run.diagnosticObservations?.map(item => [item.executionId, item]) : []);
  return run.publicObservations.filter(row => row.kind === 'development' && row.observeOnly)
    .map((row, i) => {
      const side = row.candidateNo ? 'candidate' : 'original';
      const id = row.executionIds?.[side];
      const receipt = id ? receipts.get(id) : undefined;
      const entry = receipt?.side === side && receipt.revision === row.revision && !receipt.grading ? receipt : undefined;
      const item = entry && diagnostics.get(entry.id);
      const diagnostic = item?.side === side && item.candidate === row.candidateNo ? item : undefined;
      const submission = entry?.trialSubmission === 'verified' && (entry.status === 'completed' || entry.status === 'reused')
        ? row[side] : undefined;
      return { id: 'customization-observation-' + (i + 1), number: i + 1, row, side, entry, diagnostic, submission } as const;
    });
}

export function deliveryTrialId(attempt: number, sample: number) {
  return 'customization-installation-' + attempt + '-' + sample;
}

export function releasedFieldReport(run: Run) {
  if (!run.fieldReview || !reviewComplete(run.stage, run.acceptance)) return;
  return run.acceptance?.field?.report;
}

// A redacted report can still carry safe opinions and aggregate results.
// Only show the accompanying condition and proof text for a visible report.
export function releasedReviewEvidence(run: Run) {
  if (releasedFieldReport(run) && !run.acceptance?.field?.withheld) return run.acceptance;
}

// The independent reviewer compares only receipt-matched pairs. An
// ordinary scorecard can include other cases with two recorded answers.
export function pairedCases(run: Run) {
  if (!reviewComplete(run.stage, run.acceptance)) return;
  if (!run.fieldReview) return run.evidenceReport?.pairedCases;
  return releasedFieldReport(run)?.coverage.pairedCases ?? [];
}

export function caseId(number: number) {
  return 'customization-case-' + number;
}

export function answerId(id: string, side: 'candidate' | 'original', repeat?: number) {
  return id + '-' + side + (repeat == null ? '' : '-repeat-' + repeat);
}

export type CaseTarget = { id: string; answer?: string; tab?: 'delivery' };

export function showTarget(target: CaseTarget) {
  if (document.getElementById(target.id)) focusCase(target);
  else window.dispatchEvent(new CustomEvent<CaseTarget>('customization-go-case', { detail: target }));
}

export function showCase(id: string, answer?: string) {
  showTarget({ id, answer });
}

function reveal(target: HTMLElement) {
  for (let parent = target.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  if (target instanceof HTMLDetailsElement) target.open = true;
  const focus = target.querySelector<HTMLElement>(':scope > summary') ?? target;
  focus.focus({ preventScroll: true });
  focus.scrollIntoView({ block: target.tagName === 'ARTICLE' ? 'start' : 'nearest' });
}

export function focusCase({ id, answer }: CaseTarget) {
  const target = document.getElementById(id);
  if (!target) return;
  if (target instanceof HTMLButtonElement) target.click();
  if (!answer) return reveal(target);
  // Selecting the case mounts its answers and the lazy repeat disclosures.
  requestAnimationFrame(() => reveal(document.getElementById(answer) ?? target));
}
