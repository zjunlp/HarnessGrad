import type { Run, StartRequest } from '../../../../../customization/contract';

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
    expected: parent?.expected ?? '',
    exact: Boolean(parent?.exact),
    reference: parent?.reference ?? '',
    checks: checks.map(({ prompt, expected, exact }, key) => ({ key, prompt, expected, exact: !!exact })),
  };
}

export type Draft = ReturnType<typeof initialInput>;

export function checkIssue({ checks, trial }: Draft) {
  if (!checks.length) return;
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const seen = new Set([normalize(trial)]);
  for (const check of checks) {
    const prompt = normalize(check.prompt);
    if (!prompt || !check.expected.trim()) return 'incomplete';
    if (seen.has(prompt)) return 'duplicate';
    seen.add(prompt);
  }
}

export function changeTrial(original: Draft, current: Draft, trial: string): Partial<Draft> {
  // Avoid grading a new task against a previous user-specified answer.
  const inherited = original.expected && current.trial === original.trial && current.expected === original.expected;
  return trial !== current.trial && inherited ? { trial, expected: '', exact: false } : { trial };
}

export function startRequest(input: Draft, { parent, reuseSkill, omitSkill, clarify }: Edit,
  codexVersion: string, replyLabel: string): StartRequest {
  const { goal, reply, trial, expected, exact, reference, checks } = input;
  const [validation, ...additionalValidations] = omitSkill ? []
    : checks.map(({ prompt, expected, exact }) => ({ prompt, expected, exact }));
  return {
    goal: clarify ? [goal, parent?.question, replyLabel + '\n' + reply.trim()].filter(Boolean).join('\n\n') : goal,
    ...(parent && { parentId: parent.id }),
    ...(reuseSkill && { reuseSkill: true }),
    ...(omitSkill && { omitSkill }),
    ...(codexVersion && { codexVersion }),
    ...(trial.trim() && { trial }),
    ...(expected.trim() && { expected, exact }),
    ...(reference.trim() && { reference }),
    ...(validation && { validation }),
    ...(additionalValidations.length > 0 && { additionalValidations }),
  };
}
