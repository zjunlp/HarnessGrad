import type { Comparison, Run, Stage } from '../../../../../customization/contract';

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
  return run.publicObservations.filter(row => row.kind === 'development' && row.observeOnly)
    .map((row, i) => {
      const side = row.candidateNo ? 'candidate' : 'original';
      const id = row.executionIds?.[side];
      const receipt = id ? receipts.get(id) : undefined;
      const entry = receipt?.side === side && receipt.revision === row.revision && !receipt.grading ? receipt : undefined;
      return { id: 'customization-observation-' + (i + 1), number: i + 1, row, side, entry } as const;
    });
}

export function releasedFieldReport(run: Run, round?: number) {
  if (!run.fieldReview || !reviewComplete(run.stage, run.acceptance)) return;
  const review = round ? run.rounds?.[round - 1] : run;
  const space = review?.acceptance;
  return space?.status === 'completed' ? space.field?.report : undefined;
}

// The independent reviewer compares only receipt-matched pairs. An
// ordinary scorecard can include other cases with two recorded answers.
export function pairedCases(run: Run, round?: number) {
  if (!reviewComplete(run.stage, run.acceptance)) return;
  if (!run.fieldReview) return round ? undefined : run.evidenceReport?.pairedCases;
  return releasedFieldReport(run, round)?.coverage.pairedCases ?? [];
}

export function caseId(number: number, round?: number) {
  return (round ? 'customization-round-' + round + '-case-' : 'customization-case-') + number;
}

export function answerId(id: string, side: 'candidate' | 'original', repeat?: number) {
  return id + '-' + side + (repeat == null ? '' : '-repeat-' + repeat);
}

export type CaseTarget = { id: string; answer?: string };

export function showCase(id: string, answer?: string) {
  if (document.getElementById(id)) focusCase({ id, answer });
  else window.dispatchEvent(new CustomEvent<CaseTarget>('customization-go-case', { detail: { id, answer } }));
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
