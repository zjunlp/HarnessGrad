import type { Answer, Attempt, Comparison, Run, Skill, Verdict } from '../../../../../customization/contract';
import { comparisonOutcome } from '../../../../../customization/src/contrast-contract.ts';
import { comparableTrial, publicTrial } from './contrastView.ts';

export interface VersionResult {
  answer?: Answer;
  verdict?: Verdict;
  error?: string;
  disputed?: boolean;
}

export interface Version {
  revision: number;
  attempt?: Attempt;
  results: VersionResult[];
}

export interface Trial {
  number: number;
  example: number;
  row: Comparison;
}

function result(row: Comparison | undefined, side: 'original' | 'candidate'): VersionResult {
  if (!row) return {};
  return {
    answer: row[side],
    verdict: side === 'original' ? row.originalVerdict : row.candidateVerdict,
    error: row.error,
    disputed: (!!row.review && !['accept', 'overlap'].includes(row.review.status))
      || (!!row.grading && row.grading.status !== 'validated')
      || !!row.reassessment?.pendingGrade || !!row.reassessment?.pendingRuling
      || ['invalid', 'unresolved'].includes(row.reassessment?.outcome ?? '')
      || ['reviewing', 'approved', 'unresolved'].includes(row.revisions?.at(-1)?.status ?? ''),
  };
}

export function versionGrid(run: Pick<Run, 'attempts' | 'comparisons' | 'reuseSkill'>) {
  const attempts = run.attempts ?? [];
  // A direct replay stores its answers on the run, not in the single attempt.
  // Its first public trial may be labelled as an ablation.
  const replay = run.reuseSkill && attempts.length === 1;
  const indexed = (run.comparisons ?? []).flatMap((row, index) =>
    row.kind === 'development' || (replay && row.kind === 'ablation')
      ? [{ row, number: index + 1 }] : []);
  // The case number addresses the full run. Hypotheses and attempt records
  // address trial slots, which must not move when a slot is withheld.
  const roster = indexed.map(trial => trial.row);
  const trials: Trial[] = indexed.flatMap((trial, i) =>
    comparableTrial(trial.row) ? [{ ...trial, example: i + 1 }] : []);
  const versions: Version[] = [{ revision: 0, results: trials.map(({ row }) => result(row, 'original')) }];
  attempts.forEach((attempt, index) => {
    const results = trials.map(({ row, example }) => result(
      replay && !attempt.comparisons?.length ? row : publicTrial(attempt, roster, example - 1), 'candidate'));
    versions.push({ revision: index + 1, attempt, results });
  });
  return { trials, versions };
}

export function referenceRevision(run: Run, revision: number) {
  const reference = run.attempts?.[revision - 1]?.hypothesis?.candidate
    ?? run.attempts?.[revision - 1]?.lineage?.base
    ?? run.contrasts?.find(item => item.candidate === revision)?.report.control;
  return reference && reference !== revision && run.attempts?.[reference - 1] ? reference : 0;
}

export function versionPair(row: Comparison, left: VersionResult, right: VersionResult): Comparison {
  if (!comparableTrial(row)) return {
    kind: row.kind, source: row.source,
    check: { label: '', prompt: '', expected: '', purpose: '', match: row.check.match },
  };
  return {
    kind: row.kind, source: row.source, check: row.check, review: row.review,
    // A versioned verdict can only be interpreted against the matching grading plan.
    grading: row.grading,
    original: left.answer, originalVerdict: left.verdict,
    candidate: right.answer, candidateVerdict: right.verdict,
    error: left.error || right.error,
  };
}

export function cellStatus(row: Comparison, reference: VersionResult, value: VersionResult) {
  if (value.error) return 'error';
  if (!value.answer) return 'missing';
  if (value.disputed || (row.review && !['accept', 'overlap'].includes(row.review.status))
    || !value.verdict || value.verdict.status === 'uncertain') return 'unresolved';
  if (reference === value || !reference.answer || reference.disputed || reference.error) return value.verdict.status;
  const outcome = comparisonOutcome(versionPair(row, reference, value));
  if (outcome === 'gain' || outcome === 'loss' || outcome === 'conflict') return outcome;
  return value.verdict.status;
}

export type CellStatus = ReturnType<typeof cellStatus>;

type ExecutionCounts = Record<NonNullable<Answer['executions']>[number]['status'], number>;

export function versionUsage(version: Version) {
  const entries = (version.attempt?.skills ?? []).map(skill => ({
    skill, reads: 0, executions: {} as Partial<Record<'mcp' | 'script', ExecutionCounts>>,
  }));
  const byName = new Map(entries.map(entry => [entry.skill.name, entry]));
  let answered = 0;
  for (const { answer } of version.results) {
    if (!answer) continue;
    answered++;
    // A successful MCP call can also appear in skillReads. It isn't a file read.
    for (const name of new Set(answer.skillReads)) {
      const item = byName.get(name);
      if (item && item.skill.kind !== 'mcp') item.reads++;
    }
    for (const { kind, component, status } of answer.executions ?? []) {
      const item = byName.get(component);
      if (!item) continue;
      // Running a service script directly is not a native MCP call.
      const counts = item.executions[kind === 'mcp' ? 'mcp' : 'script'] ??= { succeeded: 0, failed: 0, unknown: 0 };
      counts[status]++;
    }
  }
  return { entries, answered };
}

function componentFiles(skills: Skill[]) {
  const result = new Map<string, string>();
  for (const skill of skills) {
    result.set(skill.name + '/SKILL.md', skill.markdown);
    for (const [path, content] of Object.entries(skill.files ?? {})) result.set(skill.name + '/' + path, content);
  }
  return result;
}

export function changedFiles(run: Run, from: Version, to: Version) {
  // A previously delivered package can be the baseline. Its contents do not
  // belong to this snapshot, so we cannot treat it as an empty installation.
  if (!from.revision && (run.baselineId || run.omitSkill || run.variant)) return;
  const before = componentFiles(from.attempt?.skills ?? []);
  const after = componentFiles(to.attempt?.skills ?? []);
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap(path => {
    const left = before.get(path);
    const right = after.get(path);
    return left === right ? [] : [{ path, left, right }];
  });
}

export function evidenceOutcome(row: Comparison, left: VersionResult, right: VersionResult) {
  if (left.disputed || right.disputed) return 'unresolved';
  return comparisonOutcome(versionPair(row, left, right));
}

function actionCounts(answer: Answer) {
  const counts = new Map<string, number>();
  const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const name of new Set(answer.skillReads)) add('read ' + name);
  for (const call of answer.executions ?? []) add(call.component + ' / ' + call.kind + ' / ' + call.status);
  for (const call of answer.service?.calls ?? []) add(call.method + ' ' + call.path + ' / ' + call.status);
  for (const component of answer.environment?.components ?? []) {
    for (const { tool, facts, ok } of component.calls) {
      const status = [facts?.path, facts?.httpStatus, facts?.effect, facts?.reason].filter(Boolean);
      add([component.id + '.' + tool, ok ? 'ok' : 'error', ...status].join(' / '));
    }
  }
  return counts;
}

export function behaviorDiff(left: VersionResult, right: VersionResult) {
  if (!left.answer || !right.answer || left.error || right.error) return;
  const from = actionCounts(left.answer), to = actionCounts(right.answer);
  return [...new Set([...from.keys(), ...to.keys()])].flatMap(key => {
    const before = from.get(key) ?? 0, after = to.get(key) ?? 0;
    return before === after ? [] : [{ key, before, after }];
  });
}
