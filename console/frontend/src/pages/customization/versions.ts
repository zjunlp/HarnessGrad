import { attachmentPreview } from './fileTransport.ts';
import type { Answer, Attempt, Comparison, Run, Skill, Verdict } from '../../../../../customization/contract';
import { comparisonOutcome, sameDeployment } from '../../../../../customization/src/contrast-contract.ts';
import { reusedExecution } from '../../../../../customization/src/assessment-score.ts';
import { pairedCases } from './caseLinks.ts';
import { comparableTrial, contrastCases, publicTrial } from './contrastView.ts';

export interface VersionResult {
  answer?: Answer;
  verdict?: Verdict;
  error?: string;
  disputed?: boolean;
  executionId?: string;
  reused?: boolean;
  reuse?: NonNullable<Comparison['reusedExecutions']>['candidate'];
  pairedWith?: Set<VersionResult>;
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

function result(row: Comparison | undefined, side: 'original' | 'candidate',
  executions: Map<string, NonNullable<Run['executionHistory']>[number]>): VersionResult {
  if (!row) return {};
  const verdict = side === 'original' ? row.originalVerdict : row.candidateVerdict;
  const executionId = row.executionIds?.[side] ?? verdict?.binding?.executionId;
  return {
    answer: row[side], verdict, executionId, reuse: row.reusedExecutions?.[side],
    reused: reusedExecution(row, side, executionId ? executions.get(executionId) : undefined),
    error: row.error,
    disputed: !!verdict?.disputed || (!!row.review && !['accept', 'overlap'].includes(row.review.status))
      || (!!row.grading && row.grading.status !== 'validated'),
  };
}

export function versionGrid(run: Run) {
  const attempts = run.attempts ?? [];
  const executions = new Map(run.executionHistory?.map(item => [item.id, item]));
  const paired = pairedCases(run);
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
  const versions: Version[] = [{ revision: 0, results: trials.map(({ row }) => result(row, 'original', executions)) }];
  function link(left: VersionResult, right: VersionResult) {
    if (left.disputed || right.disputed || left.reused || right.reused ||
        (left.executionId && left.executionId === right.executionId)) return;
    (left.pairedWith ??= new Set()).add(right);
    (right.pairedWith ??= new Set()).add(left);
  }
  attempts.forEach((attempt, index) => {
    const results = trials.map(({ row, example, number }, i) => {
      const record = replay && !attempt.comparisons?.length ? row : publicTrial(attempt, roster, example - 1);
      const value = result(record, 'candidate', executions);
      // The released pair covers only the execution evaluated on this run.
      if ((record === row || value.executionId && value.executionId === row.executionIds?.candidate) &&
          paired?.includes(number) && run.assessment?.comparison !== 'repeat' && !sameDeployment(run.assessment?.scope))
        link(versions[0].results[i], value);
      return value;
    });
    versions.push({ revision: index + 1, attempt, results });
  });
  // A separate comparison between revisions needs its own recorded outcome.
  for (const contrast of run.contrasts ?? []) {
    const { control } = contrast.report;
    if (!control || !versions[control] || !versions[contrast.candidate]) continue;
    for (const item of contrastCases(run, contrast)) {
      const i = trials.findIndex(trial => trial.example === item.example);
      if (i >= 0 && item.outcome !== 'unresolved')
        link(versions[control].results[i], versions[contrast.candidate].results[i]);
    }
  }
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
    executionIds: { original: left.executionId, candidate: right.executionId },
    reusedExecutions: { original: left.reuse, candidate: right.reuse },
    error: left.error || right.error,
  };
}

export function cellStatus(row: Comparison, reference: VersionResult, value: VersionResult) {
  if (value.error) return 'error';
  if (!value.answer) return 'missing';
  if (value.disputed || value.verdict?.disputed || (row.review && !['accept', 'overlap'].includes(row.review.status))
    || !value.verdict || value.verdict.status === 'uncertain') return 'unresolved';
  if (value.reused) return 'reused';
  if (reference === value || !reference.answer || reference.disputed || reference.error) return value.verdict.status;
  const outcome = evidenceOutcome(row, reference, value);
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
    for (const name of new Set(answer.skillReads)) {
      const item = byName.get(name);
      if (item) item.reads++;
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
  const result = new Map<string, { content: string; encoding?: 'base64' }>();
  for (const skill of skills) {
    result.set(skill.name + '/SKILL.md', { content: skill.markdown });
    for (const [path, content] of Object.entries(skill.files ?? {}))
      result.set(skill.name + '/' + path, { content, encoding: skill.fileEncodings?.[path] });
  }
  return result;
}

export function changedFiles(run: Run, from: Version, to: Version) {
  // A previously delivered package can be the baseline. Its contents do not
  // belong to this snapshot, so we cannot treat it as an empty installation.
  if (!from.revision && (run.baselineId || run.variant)) return;
  const before = componentFiles(from.attempt?.skills ?? []);
  const after = componentFiles(to.attempt?.skills ?? []);
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap(path => {
    const left = before.get(path);
    const right = after.get(path);
    if (left?.content === right?.content && left?.encoding === right?.encoding) return [];
    return [{
      path,
      left: left && attachmentPreview(left.content, left.encoding),
      right: right && attachmentPreview(right.content, right.encoding),
    }];
  });
}

export function evidenceOutcome(row: Comparison, left: VersionResult, right: VersionResult) {
  if (left.disputed || right.disputed || left.verdict?.disputed || right.verdict?.disputed || left.reused || right.reused)
    return 'unresolved';
  const outcome = comparisonOutcome(versionPair(row, left, right));
  return outcome === 'conflict' || left.pairedWith?.has(right) ? outcome : 'unresolved';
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
