import { removedComponents } from '../../../../../customization/src/component-selection.ts';
import type { EvaluationPolicy, FileTask, Harness, Run, RunSummary, Skill, StartRequest, Status } from '../../../../../customization/contract';
import { sameFileBytes } from './fileTransport.ts';
import { scoringFields, scoringInput } from './scoringInput.ts';
import { needsCriteriaReview } from './customizationState.ts';
import { actorWires, legacyHarness, type ActorWire } from './answerHarness.ts';

type FileEvaluator = NonNullable<FileTask['evaluators']>[string];
export type FileRow = { name: string; content: string; encoding?: 'base64'; evaluator?: FileEvaluator; noReference?: true };
export type FileDraft = { inputs: FileRow[]; outputs: FileRow[]; reply?: FileTask['reply']; explicitPaths?: boolean };

function editable(task?: FileTask): FileDraft | undefined {
  const rows = (files: Record<string, string>, paths = Object.keys(files)): FileRow[] => paths.map(name => ({
    name, ...(Object.hasOwn(files, name) ? { content: files[name] } : { content: '', noReference: true as const }),
    ...(task?.encodings && Object.hasOwn(task.encodings, name) && { encoding: task.encodings[name] }),
    ...(task?.evaluators && Object.hasOwn(task.evaluators, name) && { evaluator: task.evaluators[name] }),
  }));
  return task && {
    inputs: rows(task.inputs), outputs: rows(task.outputs, task.deliverables),
    ...(task.deliverables && { explicitPaths: true }), ...(task.reply && { reply: task.reply }),
  };
}

function fileTask(files: FileDraft, withText: boolean): FileTask {
  const record = (rows: FileRow[]) => Object.fromEntries(rows.map(row => [row.name, row.content]));
  const encodings = Object.fromEntries([...files.inputs, ...files.outputs]
    .filter(row => row.encoding).map(row => [row.name, row.encoding!]));
  const references = files.outputs.filter(row => !row.noReference);
  const evaluators = Object.fromEntries(references.filter(row => row.evaluator).map(row => [row.name, row.evaluator!]));
  return {
    inputs: record(files.inputs), outputs: record(references),
    ...((files.explicitPaths || references.length !== files.outputs.length) && { deliverables: files.outputs.map(row => row.name) }),
    ...((files.reply || withText) && { reply: files.reply ?? 'required' }),
    ...(Object.keys(encodings).length && { encodings }),
    ...(Object.keys(evaluators).length && { evaluators }),
  };
}

export function hasReferences(files?: FileDraft) {
  return !!files?.outputs.some(row => !row.noReference);
}

function fileIssue(files: FileDraft, expected: string) {
  if (!files.outputs.length && !files.inputs.length) return 'output';
  if (files.reply === 'forbidden' && (expected.trim() || !files.outputs.length)) return 'reply';
  const names = new Set<string>();
  for (const { name, content, evaluator, encoding } of [...files.inputs, ...files.outputs]) {
    if (name.split('/').some(part => !part.trim() || part.startsWith('.') || /[\\:\p{Cc}\p{Cf}]/u.test(part))) return 'path';
    const key = name.normalize().toLowerCase();
    if (names.has(key)) return 'collision';
    if (content.includes('\0')) return 'binary';
    if (evaluator && (evaluator.kind === 'bytes') !== (encoding === 'base64')) return 'evaluator';
    if (evaluator?.kind === 'csv' || evaluator?.kind === 'json') {
      if (evaluator.key !== undefined && !evaluator.key.trim()) return 'evaluator';
      if ([evaluator.absoluteTolerance, evaluator.relativeTolerance].some(n => n !== undefined && (!Number.isFinite(n) || n < 0)))
        return 'evaluator';
    }
    names.add(key);
  }
}

export function harnessOptions(config?: Status) {
  return config?.harnesses ?? [];
}

export function baselines(rows: RunSummary[], parent: Run, harness: Harness, version: string) {
  const project = parent.projectId ?? parent.id;
  return rows.filter(row => row.stage === 'ready' && (row.projectId ?? row.id) === project
    && (row.harness ?? legacyHarness) === harness && row.harnessVersion === version)
    .sort((a, b) => Number(!!b.active) - Number(!!a.active));
}

export function requiredBy(skills: Skill[], name: string) {
  return skills.filter(skill => skill.requires?.some(dep => dep.name === name && !dep.optional)).map(skill => skill.name);
}

export function unusedTools(skills: Skill[], omit: string) {
  return [...removedComponents(skills, [omit], true)].slice(1);
}

export type Edit = {
  parent?: Run;
  reuseSkill?: boolean;
  omitSkill?: string;
  clarify?: boolean;
};

export function initialInput({ parent, omitSkill, reuseSkill, clarify }: Edit) {
  // An unfinished clarification resumes the same check. A new iteration starts with a fresh holdout.
  const checks = clarify && !omitSkill && !reuseSkill && parent?.validation
    ? [parent.validation, ...(parent.additionalValidations ?? [])] : [];
  const policy: EvaluationPolicy = parent?.policy ?? 'independent';
  return {
    policy,
    baselineId: clarify ? parent?.baselineId ?? '' : '',
    pruneUnusedTools: false,
    goal: parent?.goal ?? '',
    reply: '',
    trial: parent?.trial ?? '',
    files: editable(parent?.fileTask),
    expected: parent?.expected ?? '',
    // Only reuse the saved method by reference. Never copy stored programs
    // or control samples back into a user-editable text field.
    scoring: '',
    reuseScoring: !!(parent?.hasScoring || parent?.scoring),
    exact: Boolean(parent?.exact),
    reference: parent?.reference ?? '',
    checks: checks.map(({ prompt, expected = '', exact, fileTask, scoring, hasScoring }, key) => ({
      key, prompt, expected, exact: !!exact, files: editable(fileTask),
      scoring: '',
      reuseScoring: !!(hasScoring || scoring),
    })),
  };
}

export type Draft = ReturnType<typeof initialInput>;

// Match the service's caseKey. Expected outputs and grading rules aren't inputs.
function sameInputs(left: FileRow[], right: FileRow[]) {
  if (left.length !== right.length) return false;
  const files = new Map(left.map(row => [row.name, row]));
  return right.every(row => {
    const prior = files.get(row.name);
    return prior && sameFileBytes(prior, row);
  });
}

export function checkIssue({ checks, trial, files, policy, expected, scoring, reuseScoring }: Draft) {
  if (scoring.trim()) {
    if (!trial.trim()) return 'scoringTrial';
    if (scoringInput(scoring, files?.outputs.map(row => row.name)).issue) return 'scoring';
  }
  if (files) {
    if (!trial.trim()) return 'trial';
    const issue = fileIssue(files, expected);
    if (issue) return issue;
  }
  if (policy === 'trial') return;
  if (policy === 'repair' && !trial.trim()) return 'repair';
  if (!checks.length) {
    if (policy === 'specified' && !(trial.trim() && (expected.trim() || reuseScoring || scoring.trim() || hasReferences(files)))) return 'specified';
    return;
  }
  const seen = new Map<string, FileRow[][]>([[trial, [files?.inputs ?? []]]]);
  for (const check of checks) {
    if (check.scoring.trim() && scoringInput(check.scoring, check.files?.outputs.map(row => row.name)).issue) return 'scoring';
    if (!check.prompt.trim() || (!check.expected.trim() && !hasReferences(check.files) && !check.scoring.trim() && !check.reuseScoring))
      return 'incomplete';
    if (check.files) {
      const issue = fileIssue(check.files, check.expected);
      if (issue) return issue;
    }
    const prior = seen.get(check.prompt) ?? [];
    const inputs = check.files?.inputs ?? [];
    if (prior.some(rows => sameInputs(rows, inputs))) return 'duplicate';
    prior.push(inputs);
    seen.set(check.prompt, prior);
  }
}

export function changeTrial(original: Draft, current: Draft, trial: string): Partial<Draft> {
  // Avoid grading a new task against a previous user-specified answer.
  if (trial === current.trial || current.trial !== original.trial) return { trial };
  return {
    trial,
    ...(original.expected && current.expected === original.expected && { expected: '', exact: false }),
    ...(current.reuseScoring && { reuseScoring: false }),
  };
}

// A changed rule can invalidate an answer even if the prompt did not
// change. Preserve inherited material for review, including empty files.
export function inheritedExpectations(original: Draft, current: Draft, review = false) {
  type Case = Pick<Draft, 'files' | 'expected' | 'reuseScoring'>;
  const affected: { check?: number; text: boolean; scoring: boolean; paths: string[] }[] = [];
  const revised = review || original.goal !== current.goal || original.reference !== current.reference || !!current.reply.trim();
  function compare(before: Case, after: Case, changed: boolean, check?: number) {
    if (!revised && !changed && sameInputs(before.files?.inputs ?? [], after.files?.inputs ?? [])) return;
    const text = !!before.expected.trim() && before.expected === after.expected;
    const scoring = before.reuseScoring && after.reuseScoring;
    const paths = after.files?.outputs.filter(row => !row.noReference && before.files?.outputs.some(previous =>
      !previous.noReference && previous.name === row.name && sameFileBytes(previous, row))).map(row => row.name) ?? [];
    if (text || scoring || paths.length) affected.push({ check, text, scoring, paths });
  }
  compare(original, current, original.trial !== current.trial);
  if (current.policy !== 'trial') current.checks.forEach((item, index) => {
    const prior = original.checks.find(row => row.key === item.key);
    if (prior) compare(prior, item, prior.prompt !== item.prompt, index + 1);
  });
  return affected;
}

// A failed comparison already contains the modified components. Its parent
// owns the full combination, the original cases and their exact grading rules.
export function componentRequest({ parent, reuseSkill, omitSkill }: Edit, pruneUnusedTools = false): StartRequest | undefined {
  if (!parent || !reuseSkill) return;
  const retry = !omitSkill && (parent.stage === 'failed' || parent.stage === 'cancelled') &&
    (parent.variant || parent.omitSkill);
  if (!omitSkill && !retry) return;
  const remove = omitSkill ?? parent.omitSkill;
  const prune = omitSkill ? pruneUnusedTools : parent.pruneUnusedTools;
  return {
    reuseSkill: true, parentId: retry ? parent.parentId : parent.id,
    goal: parent.goal, trial: parent.trial, harnessVersion: parent.harnessVersion,
    ...(parent.harness && { harness: parent.harness }),
    ...(parent.actorWireApi && { actorWireApi: parent.actorWireApi }),
    ...(parent.fileTask && { fileTask: parent.fileTask }),
    ...(remove ? { omitSkill: remove, ...(prune && { pruneUnusedTools: true }) } : { variant: parent.variant }),
  };
}

export function startRequest(input: Draft, edit: Edit,
  harnessVersion: string, replyLabel: string, harness: Harness | undefined = edit.parent?.harness,
  actorWireApi: ActorWire | undefined = harness === edit.parent?.harness ? edit.parent?.actorWireApi : undefined): StartRequest {
  const contrast = componentRequest(edit, input.pruneUnusedTools);
  if (contrast) return contrast;
  const { parent, reuseSkill, clarify } = edit;
  const { goal, reply, trial, expected, exact, reference, checks, files, scoring, reuseScoring } = input;
  const [validation, ...additionalValidations] = input.policy === 'trial' ? []
    : checks.map(({ prompt, expected, exact, files, scoring, reuseScoring }) => ({
      prompt, expected,
      ...(files && { fileTask: fileTask(files, !!expected.trim() && !scoring.trim() && !reuseScoring) }),
      ...(!scoring.trim() && !reuseScoring && (!files || expected.trim()) && { exact }),
      ...scoringFields(scoring, reuseScoring, files?.outputs.map(row => row.name)),
    }));
  return {
    goal: clarify && !needsCriteriaReview(parent)
      ? [goal, parent?.question, replyLabel + '\n' + reply.trim()].filter(Boolean).join('\n\n') : goal,
    ...(parent && { parentId: parent.id }),
    ...(reuseSkill && { reuseSkill: true }),
    policy: input.policy,
    ...(parent && input.baselineId && { baselineId: input.baselineId }),
    ...(harnessVersion && { harnessVersion }),
    ...(harness && { harness }),
    ...(harness && actorWires(harness).length > 1 && actorWireApi && { actorWireApi }),
    ...(trial.trim() && { trial }),
    ...(files && { fileTask: fileTask(files, !!expected.trim() && !scoring.trim() && !reuseScoring) }),
    ...(expected.trim() && { expected, ...(!scoring.trim() && !reuseScoring && { exact }) }),
    ...scoringFields(scoring, reuseScoring, files?.outputs.map(row => row.name)),
    ...(reference.trim() && { reference }),
    ...(validation && { validation }),
    ...(additionalValidations.length > 0 && { additionalValidations }),
  };
}
