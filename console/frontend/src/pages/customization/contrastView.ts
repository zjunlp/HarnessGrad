import type { Attempt, Comparison, Run } from '../../../../../customization/contract';
import { comparisonOutcome, metricPairs, type ContrastReport } from '../../../../../customization/src/contrast-contract.ts';
import { invalidFor, score } from '../../../../../customization/src/assessment-score.ts';
import { reviewComplete, unsealedCase } from './caseLinks.ts';

export type Contrast = NonNullable<Run['contrasts']>[number];
export const outcomes = ['gain', 'loss', 'bothPass', 'bothFail', 'unresolved'] as const;
export type Outcome = typeof outcomes[number];

// Includes the rubric, file inputs, expected artifacts and file evaluators.
// Object key order can change when a run is serialized.
function equalValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) &&
    equalValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

export function comparableTrial(row: Comparison) {
  return !row.observeOnly;
}

// Executable scoring plans are omitted from Console snapshots. Their
// recorded versions must still agree before pairing two saved answers.
export function sameTrial(item: Comparison | undefined, trial: Comparison) {
  return item?.kind === 'development' && equalValue(item.check, trial.check)
    && item.grading?.version === trial.grading?.version;
}

export function publicTrial(attempt: Attempt | undefined, trials: Comparison[], index: number) {
  const records = attempt?.comparisons;
  if (!records || !trials[index] || !comparableTrial(trials[index])) return;
  const matches = (item?: Comparison) => sameTrial(item, trials[index]);
  if (matches(records[index])) return comparableTrial(records[index]) ? records[index] : undefined;
  // Older runs may have extra, withheld cases. Never guess between duplicate matches.
  const matching = records.filter(matches);
  if (matching.length === 1 && comparableTrial(matching[0]) &&
      !trials.some((row, i) => i !== index && matches(row))) return matching[0];
}

export type ContrastCase = ContrastReport['checks'][number] & { comparison: Comparison };

export function contrastCases(run: Run, { candidate, report }: Contrast): ContrastCase[] {
  const released = reviewComplete(run.stage, run.acceptance);
  const current = run.comparisons ?? [];
  const trials = report.control ? current.filter(row => row.kind === 'development') : current;
  return report.checks.flatMap<ContrastCase>(item => {
    const index = item.example - 1;
    const trial = unsealedCase(trials, item.example);
    if (!trial || !released && trial.kind === 'validation') return [];
    if (!report.control) return [{ ...item, comparison: trial }];

    // Each stored trial compares its own candidate to the baseline. Here both
    // sides are candidates. Neither baseline answer belongs in the pair.
    const left = publicTrial(run.attempts?.[report.control - 1], trials, index);
    const right = publicTrial(run.attempts?.[candidate - 1], trials, index);
    const comparison: Comparison = {
      kind: trial.kind, source: trial.source, check: trial.check, review: trial.review,
      grading: right?.grading,
      reassessment: right?.reassessment && { ...right.reassessment, original: left?.reassessment?.candidate },
      original: left?.candidate, originalVerdict: left?.candidateVerdict,
      candidate: right?.candidate, candidateVerdict: right?.candidateVerdict,
      error: left?.error ?? right?.error,
    };
    const verified = comparisonOutcome(comparison);
    const scoringConflict = item.scoringConflict || verified === 'conflict';
    return [{
      ...item, comparison, scoringConflict,
      metrics: metricPairs(comparison),
      outcome: !scoringConflict && verified === item.outcome ? item.outcome : 'unresolved',
      before: comparison.original ? item.before : [], after: comparison.candidate ? item.after : [],
      beforeMs: comparison.original?.durationMs, afterMs: comparison.candidate?.durationMs,
      observations: item.observations && {
        before: comparison.original ? item.observations.before : [],
        after: comparison.candidate ? item.observations.after : [],
      },
    }];
  });
}

export function repeatCount(values: Record<Outcome, number>) {
  return outcomes.reduce((sum, outcome) => sum + values[outcome], 0);
}

export function trialScores(rows: (Comparison | undefined)[], side: 'original' | 'candidate' = 'candidate') {
  let passed = 0, failed = 0, unresolved = 0, missing = 0, excluded = 0;
  for (const row of rows) {
    const status = row && score(row, side === 'original' ? row.originalVerdict : row.candidateVerdict);
    if (row?.error || row?.review && !['accept', 'overlap'].includes(row.review.status)) unresolved++;
    else if (!row?.[side]) missing++;
    else if (invalidFor(row)) excluded++;
    else if (row.reassessment?.outcome === 'unresolved' || comparisonOutcome(row) === 'conflict') unresolved++;
    else if (status === 'pass') passed++;
    else if (status === 'fail') failed++;
    else unresolved++;
  }
  return { passed, failed, unresolved, missing, excluded };
}

export function revisionScores(run: Run, attempt: Attempt) {
  const trials = run.comparisons?.filter(row => row.kind === 'development') ?? [];
  return trialScores(trials.flatMap((row, index) => comparableTrial(row) ? [publicTrial(attempt, trials, index)] : []));
}
