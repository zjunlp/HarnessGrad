import { removedComponents } from '../../../../../customization/src/component-selection.ts';
import type { EvaluationPolicy, FileTask, Harness, Run, RunSummary, Skill, StartRequest, Status } from '../../../../../customization/contract';
import { sameFileBytes } from './fileTransport.ts';

type FileEvaluator = NonNullable<FileTask['evaluators']>[string];
export type FileRow = { name: string; content: string; encoding?: 'base64'; evaluator?: FileEvaluator };
export type FileDraft = { inputs: FileRow[]; outputs: FileRow[] };

function editable(task?: FileTask): FileDraft | undefined {
  const rows = (files: Record<string, string>) => Object.entries(files).map(([name, content]) => ({
    name, content,
    ...(task?.encodings && Object.hasOwn(task.encodings, name) && { encoding: task.encodings[name] }),
    ...(task?.evaluators && Object.hasOwn(task.evaluators, name) && { evaluator: task.evaluators[name] }),
  }));
  return task && { inputs: rows(task.inputs), outputs: rows(task.outputs) };
}

function fileTask(files: FileDraft): FileTask {
  const record = (rows: FileRow[]) => Object.fromEntries(rows.map(row => [row.name, row.content]));
  const encodings = Object.fromEntries([...files.inputs, ...files.outputs]
    .filter(row => row.encoding).map(row => [row.name, row.encoding!]));
  const evaluators = Object.fromEntries(files.outputs.filter(row => row.evaluator).map(row => [row.name, row.evaluator!]));
  return {
    inputs: record(files.inputs), outputs: record(files.outputs),
    ...(Object.keys(encodings).length && { encodings }),
    ...(Object.keys(evaluators).length && { evaluators }),
  };
}

function fileIssue(files: FileDraft) {
  if (!files.outputs.length) return 'output';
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
    && (row.harness ?? 'codex') === harness && row.harnessVersion === version)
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
    exact: Boolean(parent?.exact),
    reference: parent?.reference ?? '',
    checks: checks.map(({ prompt, expected = '', exact, fileTask }, key) => ({
      key, prompt, expected, exact: !!exact, files: editable(fileTask),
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

export function checkIssue({ checks, trial, files, policy, expected }: Draft) {
  if (files) {
    if (!trial.trim()) return 'trial';
    const issue = fileIssue(files);
    if (issue) return issue;
  }
  if (policy === 'trial') return;
  if (policy === 'repair' && !trial.trim()) return 'repair';
  if (!checks.length) {
    if (policy === 'specified' && !(trial.trim() && (expected.trim() || files))) return 'specified';
    return;
  }
  const seen = new Map<string, FileRow[][]>([[trial, [files?.inputs ?? []]]]);
  for (const check of checks) {
    if (!check.prompt.trim() || (!check.expected.trim() && !check.files)) return 'incomplete';
    if (check.files) {
      const issue = fileIssue(check.files);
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
  const inherited = original.expected && current.trial === original.trial && current.expected === original.expected;
  return trial !== current.trial && inherited ? { trial, expected: '', exact: false } : { trial };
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
    ...(parent.fileTask && { fileTask: parent.fileTask }),
    ...(remove ? { omitSkill: remove, ...(prune && { pruneUnusedTools: true }) } : { variant: parent.variant }),
  };
}

export function startRequest(input: Draft, edit: Edit,
  harnessVersion: string, replyLabel: string, harness: Harness | undefined = edit.parent?.harness): StartRequest {
  const contrast = componentRequest(edit, input.pruneUnusedTools);
  if (contrast) return contrast;
  const { parent, reuseSkill, clarify } = edit;
  const { goal, reply, trial, expected, exact, reference, checks, files } = input;
  const [validation, ...additionalValidations] = input.policy === 'trial' ? []
    : checks.map(({ prompt, expected, exact, files }) => files
      ? { prompt, expected: '', fileTask: fileTask(files) } : { prompt, expected, exact });
  return {
    goal: clarify ? [goal, parent?.question, replyLabel + '\n' + reply.trim()].filter(Boolean).join('\n\n') : goal,
    ...(parent && { parentId: parent.id }),
    ...(reuseSkill && { reuseSkill: true }),
    policy: input.policy,
    ...(parent && input.baselineId && { baselineId: input.baselineId }),
    ...(harnessVersion && { harnessVersion }),
    ...(harness && { harness }),
    ...(trial.trim() && { trial }),
    ...(files && { fileTask: fileTask(files) }),
    ...(!files && expected.trim() && { expected, exact }),
    ...(reference.trim() && { reference }),
    ...(validation && { validation }),
    ...(additionalValidations.length > 0 && { additionalValidations }),
  };
}
