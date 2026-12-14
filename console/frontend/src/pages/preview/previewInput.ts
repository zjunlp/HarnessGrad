import type { FileTask, Harness, Run, StartRequest, Status } from '../../../../../customization/contract';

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
  if (config?.harnesses?.length) return config.harnesses;
  const versions = config?.codexVersions?.length ? config.codexVersions : config?.codexVersion ? [config.codexVersion] : [];
  return [{ id: 'codex' as const, versions }];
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
  return {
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

export function checkIssue({ checks, trial, files }: Draft) {
  if (files) {
    if (!trial.trim()) return 'trial';
    const issue = fileIssue(files);
    if (issue) return issue;
  }
  if (!checks.length) return;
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
  codexVersion: string, replyLabel: string, harness: Harness | undefined = parent?.harness): StartRequest {
  const { goal, reply, trial, expected, exact, reference, checks, files } = input;
  const [validation, ...additionalValidations] = omitSkill ? []
    : checks.map(({ prompt, expected, exact, files }) => files
      ? { prompt, expected: '', fileTask: fileTask(files) } : { prompt, expected, exact });
  return {
    goal: clarify ? [goal, parent?.question, replyLabel + '\n' + reply.trim()].filter(Boolean).join('\n\n') : goal,
    ...(parent && { parentId: parent.id }),
    ...(reuseSkill && { reuseSkill: true }),
    ...(omitSkill && { omitSkill }),
    ...(codexVersion && { codexVersion }),
    ...(harness && { harness }),
    ...(trial.trim() && { trial }),
    ...(files && { fileTask: fileTask(files) }),
    ...(!files && expected.trim() && { expected, exact }),
    ...(reference.trim() && { reference }),
    ...(validation && { validation }),
    ...(additionalValidations.length > 0 && { additionalValidations }),
  };
}
