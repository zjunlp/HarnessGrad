import type { Comparison, Run, Stage } from '../../../../../customization/contract';

// A paused or interrupted run can resume with the same private cases.
export function reviewComplete(stage: Stage, space?: Run['acceptance']) {
  return (stage === 'ready' || stage === 'unchanged') && (!space || space.status === 'completed');
}

export function visibleCases(stage: Stage, rows: Comparison[] = [], space?: Run['acceptance']) {
  // Check numbers refer to the original list. An answer that remains sealed
  // has no visible case even when the rest of the review has been released.
  return rows.flatMap((row, index) =>
    row.sealed || (row.kind === 'validation' && !reviewComplete(stage, space)) ? [] : [{ row, number: index + 1 }]);
}

export function unsealedCase(rows: Comparison[] | undefined, number?: number) {
  const row = number ? rows?.[number - 1] : undefined;
  return row?.sealed ? undefined : row;
}

export function caseId(number: number, round?: number) {
  return (round ? 'customization-round-' + round + '-case-' : 'customization-case-') + number;
}

export function showCase(id: string) {
  if (document.getElementById(id)) focusCase(id);
  else window.dispatchEvent(new CustomEvent('customization-go-case', { detail: id }));
}

export function focusCase(id: string) {
  const target = document.getElementById(id);
  for (let parent = target?.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  if (target instanceof HTMLButtonElement) target.click();
  else if (target instanceof HTMLDetailsElement) target.open = true;
  else return;
  const focus = target.querySelector('summary') ?? target;
  focus.focus({ preventScroll: true });
  focus.scrollIntoView({ block: 'nearest' });
}
