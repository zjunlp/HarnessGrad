import type { EvaluationPolicy, FileTask, Harness, Run, RunSummary, Skill, StartRequest, Status } from '../../../../../customization/contract';

export type FileRow = { name: string; content: string };
export type FileDraft = { inputs: FileRow[]; outputs: FileRow[] };

function editable(task?: FileTask): FileDraft | undefined {
  const rows = (files: Record<string, string>) => Object.entries(files).map(([name, content]) => ({ name, content }));
  return task && { inputs: rows(task.inputs), outputs: rows(task.outputs) };
}

function fileTask(files: FileDraft) {
  const record = (rows: FileRow[]) => Object.fromEntries(rows.map(row => [row.name, row.content]));
  return { inputs: record(files.inputs), outputs: record(files.outputs) };
}

function fileIssue(files: FileDraft) {
  if (!files.outputs.length) return 'output';
  const names = new Set<string>();
  for (const { name, content } of [...files.inputs, ...files.outputs]) {
    if (name.split('/').some(part => !part.trim() || part.startsWith('.') || /[\\:\p{Cc}\p{Cf}]/u.test(part))) return 'path';
    const key = name.normalize().toLowerCase();
    if (names.has(key)) return 'collision';
    if (content.includes('\0')) return 'binary';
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
  const removed = new Set([omit]);
  // Only follow edges from the removed component. A standalone tool stays.
  for (const name of removed) {
    const deps = skills.find(skill => skill.name === name)?.requires ?? [];
    for (const dep of deps) {
      if (!skills.some(skill => skill.name === dep.name && (skill.kind === 'tool' || skill.kind === 'mcp'))) continue;
      if (!skills.some(skill => !removed.has(skill.name) && skill.requires?.some(row => row.name === dep.name))) {
        removed.add(dep.name);
      }
    }
  }
  return [...removed].slice(1);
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
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const identity = (prompt: string, files?: FileDraft) => JSON.stringify([normalize(prompt),
    (files?.inputs ?? []).map(({ name, content }) => [name, content])
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]);
  const seen = new Set([identity(trial, files)]);
  for (const check of checks) {
    const prompt = normalize(check.prompt);
    if (!prompt || (!check.expected.trim() && !check.files)) return 'incomplete';
    if (check.files) {
      const issue = fileIssue(check.files);
      if (issue) return issue;
    }
    const key = identity(prompt, check.files);
    if (seen.has(key)) return 'duplicate';
    seen.add(key);
  }
}

export function changeTrial(original: Draft, current: Draft, trial: string): Partial<Draft> {
  // Avoid grading a new task against a previous user-specified answer.
  const inherited = original.expected && current.trial === original.trial && current.expected === original.expected;
  return trial !== current.trial && inherited ? { trial, expected: '', exact: false } : { trial };
}

export function startRequest(input: Draft, { parent, reuseSkill, omitSkill, clarify }: Edit,
  harnessVersion: string, replyLabel: string, harness: Harness | undefined = parent?.harness): StartRequest {
  const { goal, reply, trial, expected, exact, reference, checks, files } = input;
  const [validation, ...additionalValidations] = omitSkill || input.policy === 'trial' ? []
    : checks.map(({ prompt, expected, exact, files }) => files
      ? { prompt, expected: '', fileTask: fileTask(files) } : { prompt, expected, exact });
  return {
    goal: clarify ? [goal, parent?.question, replyLabel + '\n' + reply.trim()].filter(Boolean).join('\n\n') : goal,
    ...(parent && { parentId: parent.id }),
    ...(reuseSkill && { reuseSkill: true }),
    ...(omitSkill && { omitSkill }),
    ...(omitSkill && input.pruneUnusedTools && { pruneUnusedTools: true }),
    ...(!omitSkill && { policy: input.policy }),
    ...(!omitSkill && parent && input.baselineId && { baselineId: input.baselineId }),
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
