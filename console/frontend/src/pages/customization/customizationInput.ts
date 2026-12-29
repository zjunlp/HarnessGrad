import type { SearchInput } from '../../../../../customization/src/material-groups';
import { inheritedRecommendation } from '../../../../../customization/src/review-policy.ts';
import { rootInputs, sameInput, searchInventory } from '../../../../../customization/src/search-inputs.ts';
import { removedComponents } from '../../../../../customization/src/component-selection.ts';
import { hasFileReference, isReplyCriterion, presenceOnlyIssue } from '../../../../../customization/src/file-contract.ts';
import { serviceInput, validateTaskService } from '../../../../../customization/src/service-contract.ts';
import type { EvaluationPolicy, FileTask, Harness, Run, RunSummary, Skill, StartRequest, Status } from '../../../../../customization/contract';
import { sameFileBytes } from './fileTransport.ts';
import { activeService, type ServiceDraft } from './taskServiceInput.ts';
import { scoringInput } from './scoringInput.ts';
import { actorWires, legacyHarness, type ActorWire } from './answerHarness.ts';

type FileEvaluator = NonNullable<FileTask['evaluators']>[string];
export type FileRow = { name: string; content: string; encoding?: 'base64'; evaluator?: FileEvaluator; noReference?: true; presenceOnly?: boolean };
export type FileDraft = {
  inputs: FileRow[]; outputs: FileRow[]; explicitPaths?: boolean; reply?: FileTask['reply'];
  service?: ServiceDraft; environment?: string; environmentRequirement?: FileTask['environmentRequirement'];
  actorView?: FileTask['actorView']; outputMode?: FileTask['outputMode']; priorPresenceOnly?: string[];
};

function editable(task?: FileTask): FileDraft | undefined {
  const rows = (files: Record<string, string>, paths = Object.keys(files)): FileRow[] => paths.map(name => ({
    name, ...(Object.hasOwn(files, name) ? { content: files[name] } : { content: '', noReference: true as const }),
    ...(task?.encodings && Object.hasOwn(task.encodings, name) && { encoding: task.encodings[name] }),
    ...(task?.evaluators && Object.hasOwn(task.evaluators, name) && { evaluator: task.evaluators[name] }),
    ...(task?.presenceOnly?.includes(name) && { presenceOnly: true }),
  }));
  return task && {
    inputs: rows(task.inputs), outputs: rows(task.outputs, task.deliverables),
    ...(task.environment && { environment: task.environment }),
    ...(task.environmentRequirement && { environmentRequirement: task.environmentRequirement }),
    ...(task.presenceOnly && { priorPresenceOnly: task.presenceOnly }),
    ...(task.actorView && { actorView: task.actorView }),
    ...(task.outputMode && { outputMode: task.outputMode }),
    ...(task.service && { service: structuredClone(task.service) }),
    ...(task.deliverables && { explicitPaths: true }), ...(task.reply && { reply: task.reply }),
  };
}

function fileTask(files: FileDraft, withText = false): FileTask {
  const record = (rows: FileRow[]) => Object.fromEntries(rows.map(row => [row.name, row.content]));
  const encodings = Object.fromEntries([...files.inputs, ...files.outputs]
    .filter(row => row.encoding).map(row => [row.name, row.encoding!]));
  const references = files.outputs.filter(row => !row.noReference);
  const evaluators = Object.fromEntries(files.outputs.filter(row => row.evaluator).map(row => [row.name, row.evaluator!]));
  const selected = new Set(files.outputs.filter(row => row.presenceOnly).map(row => row.name));
  // Exact reuse compares against the saved plan, including path order and an explicit [].
  const prior = files.priorPresenceOnly;
  const presenceOnly = prior && prior.length === selected.size && prior.every(path => selected.has(path))
    ? prior : selected.size ? [...selected] : undefined;
  return {
    inputs: record(files.inputs), outputs: record(references),
    ...(files.environment && { environment: files.environment }),
    ...(files.environment && files.environmentRequirement && { environmentRequirement: files.environmentRequirement }),
    ...(files.actorView && { actorView: files.actorView }),
    ...(files.outputMode && { outputMode: files.outputMode }),
    ...(files.service && { service: activeService(files.service) }),
    ...((files.explicitPaths || references.length !== files.outputs.length) && { deliverables: files.outputs.map(row => row.name) }),
    ...(presenceOnly && { presenceOnly }),
    ...((files.reply || withText) && { reply: files.reply ?? 'required' }),
    ...(Object.keys(encodings).length && { encodings }),
    ...(Object.keys(evaluators).length && { evaluators }),
  };
}

// Removing one part of a case must retain its other inputs and reply mode.
export function updateTask(files: FileDraft | undefined, patch: Partial<FileDraft>): FileDraft | undefined {
  const next = { inputs: [], outputs: [], ...files, ...patch };
  return next.environment || next.service || next.inputs.length || next.outputs.length || next.outputMode === 'open' ? next : undefined;
}

export function serviceIssue(service: ServiceDraft | undefined, t?: (en: string, zh: string) => string) {
  if (!service) return;
  try { validateTaskService(activeService(service), t); }
  catch (error) { return error instanceof Error ? error.message : 'Invalid service'; }
}

function fileIssue(files: FileDraft, withText: boolean, environments?: Status['environments']) {
  if (files.environment && environments && !environments.some(item => item.id === files.environment)) return 'environment';
  if (serviceIssue(files.service)) return 'service';
  if (!files.outputs.length && !files.inputs.length && !files.service && !files.environment && files.outputMode !== 'open') return 'output';
  if (files.reply === 'forbidden' && (withText || (!files.outputs.length && files.outputMode !== 'open'))) return 'reply';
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
  reuseDraft?: boolean;
  omitSkill?: string;
  clarify?: boolean;
  redeliver?: string;
};

export type DraftCheck = {
  key: number;
  installationSamples?: number;
  id?: string;
  prompt: string;
  expected: string;
  exact: boolean;
  files: FileDraft | undefined;
  scoring: string;
  reuseScoring: boolean;
  groupId?: string;
  groupLabel?: string;
  resubmit?: boolean;
  mandatory?: boolean;
  caseMandatory?: boolean;
  mode?: Run['trialMode'];
  side?: Run['trialSide'];
  repeats?: number;
};

export function initialInput({ parent, omitSkill, reuseSkill, reuseDraft, clarify, redeliver }: Edit) {
  const archived = parent?.restoreContinuity?.archived || parent?.restoreContinuity?.mode === 'snapshot';
  if (archived) parent = undefined;
  const root = parent?.materialGroups?.find(group => group.id === 'development-inputs');
  const development = root?.revokedAt === undefined ? parent : undefined;
  const keepExamples = clarify || reuseDraft;
  const installations = clarify ? parent?.installationTrials : undefined;
  const installationCount = (id?: string) => installations?.find(item => item.caseId === id)?.samples ?? 0;
  const checks: DraftCheck[] = [];
  const optionalGroups = [];
  const groups = componentRequest({ parent, omitSkill, reuseSkill }) ? [] : parent?.materialGroups ?? [];
  for (const group of groups) {
    if (group.revokedAt !== undefined || !group.caseCount) continue;
    const members = (parent?.developmentCases ?? []).filter(item => item.groupId === group.id);
    // A partial view is insufficient to replace (or clear) a group.
    const count = group.caseCount - (group === root && parent?.trialId ? 1 : 0);
    if (!members.length || members.length !== count || members.some(item => !item.case)) continue;
    const rows = members.map(({ id, case: item }, index): DraftCheck => ({
      key: checks.length + index, id, groupId: group.id, groupLabel: group.label,
      ...(installationCount(id) && { installationSamples: installationCount(id) }),
      mandatory: group.mandatory, caseMandatory: item.mandatory,
      mode: item.mode, side: item.side, repeats: item.repeats,
      prompt: item.prompt, expected: item.expected ?? '', exact: !!item.exact,
      files: editable(item.fileTask), scoring: '', reuseScoring: !!(item.hasScoring || item.scoring),
    }));
    if (keepExamples || group.mandatory || rows.some(row => row.caseMandatory)) checks.push(...rows);
    else optionalGroups.push({ id: group.id, label: group.label, rows });
  }
  const policy: EvaluationPolicy = parent?.policy ?? 'independent';
  // Generated examples are execution history, not part of the user's trial.
  const primary = {
    trial: development?.trial ?? '', trialId: development?.trialId, trialMandatory: development?.trialMandatory,
    trialMode: development?.trialMode, trialSide: development?.trialSide, trialRepeats: development?.trialRepeats,
    files: editable(development?.fileTask), expected: development?.expected ?? '',
    reuseScoring: !!(development?.hasScoring || development?.scoring), exact: Boolean(development?.exact),
  };
  const optionalTrial = primary.trialId && !keepExamples && primary.trialMandatory === false
    ? primary : undefined;
  const trial = primary.trialId && !optionalTrial ? primary : undefined;
  return {
    policy, recommendationRequest: inheritedRecommendation(parent?.recommendationRequest, reuseSkill),
    repairTargetCaseId: parent?.repairTargetCaseId,
    deliveryReview: clarify ? Boolean(parent?.deliveryReview) : false,
    fixedInstallationScope: installations !== undefined,
    installationSamples: installationCount(trial?.trialId),
    trialOnly: Boolean(parent?.trialOnly),
    research: undefined as ResearchChoices | undefined,
    noNetwork: false,
    baselineId: (redeliver ? parent?.id : undefined) as string | null | undefined,
    pruneUnusedTools: false,
    goal: (parent?.goal ?? '') + (redeliver && parent ? '\n' + redeliver : ''),
    reply: '',
    dailyRequest: development?.dailyRequest ?? '',
    optionalTrial, resubmitTrial: false,
    trial: trial?.trial ?? '',
    trialId: trial?.trialId,
    trialMandatory: trial?.trialMandatory,
    trialMode: trial?.trialMode, trialSide: trial?.trialSide, trialRepeats: trial?.trialRepeats,
    files: trial?.files,
    expected: trial?.expected ?? '',
    // Never copy stored programs or control samples into editable text.
    scoring: '',
    reuseScoring: !!trial?.reuseScoring,
    exact: Boolean(trial?.exact),
    reference: development?.reference ?? '',
    checks, optionalGroups, retainGroups: [] as string[],
  };
}

export type Draft = ReturnType<typeof initialInput>;

// Match the service's caseKey. Expected outputs and grading rules aren't inputs.
function sameInputs(a?: FileDraft, b?: FileDraft) {
  const left = a?.inputs ?? [], right = b?.inputs ?? [];
  if (a?.environment !== b?.environment || left.length !== right.length) return false;
  if (a?.service !== b?.service) {
    if (!a?.service || !b?.service) return false;
    try {
      if (JSON.stringify(serviceInput(activeService(a.service))) !== JSON.stringify(serviceInput(activeService(b.service)))) return false;
    } catch {
      // A partially typed path is not a valid service input yet.
      return false;
    }
  }
  const files = new Map(left.map(row => [row.name, row]));
  return right.every(row => {
    const prior = files.get(row.name);
    return prior && sameFileBytes(prior, row);
  });
}

type GradingDraft = Pick<DraftCheck, 'expected' | 'exact' | 'scoring' | 'reuseScoring' | 'files'>;

// Only a written-reply criterion implies the form's displayed default. Scripts
// without a path can check a relationship or a service without reading a reply.
export function gradingInput({ expected, exact, scoring, reuseScoring, files }: GradingDraft) {
  const plan = scoring.trim() ? scoringInput(scoring, files?.outputs.map(row => row.name)).plan : undefined;
  const withText = !!expected.trim() || !!plan?.criteria.some(isReplyCriterion);
  const task = files && fileTask(files, withText);
  const hasBasis = !!expected.trim() || reuseScoring || !!plan || hasFileReference(task);
  const conflict = expected.trim() && (scoring.trim() || reuseScoring) ? 'expectedScoring'
    : exact && !expected.trim() ? 'exact'
    : scoring.trim() && !plan ? 'scoring'
    : task && presenceOnlyIssue(task, plan?.criteria) ? 'presenceOnly' : undefined;
  return { plan, task, withText, hasBasis, conflict } as const;
}

function gradingFields(draft: GradingDraft): Pick<StartRequest, 'fileTask' | 'scoring' | 'reuseScoring' | 'expected' | 'exact'> {
  const { task, plan, conflict } = gradingInput(draft);
  if (conflict) throw new Error(conflict);
  return {
    ...(task && { fileTask: task }),
    ...(draft.expected.trim() && { expected: draft.expected, exact: draft.exact }),
    ...(plan ? { scoring: plan } : draft.reuseScoring && { reuseScoring: true }),
  };
}

export function canDelegateGrading(policy: Draft['policy'], task?: FileTask) {
  return policy !== 'specified' && !Object.keys(task?.encodings ?? {}).length;
}

export function repairTarget(draft: Draft, check?: DraftCheck) {
  return draft.repairTargetCaseId ? draft.repairTargetCaseId === (check ? check.id : draft.trialId)
    : !check && draft.policy === 'repair';
}

function newCaseId() {
  return 'dev-' + crypto.getRandomValues(new Uint32Array(4)).join('-');
}

// Keep the editable scope of each task intact when switching the reported failure.
export function selectFailure(draft: Draft, check?: DraftCheck): Partial<Draft> {
  const id = (check ? check.id : draft.trialId) ?? newCaseId();
  if (!check) return { trialId: id, repairTargetCaseId: id };
  return { repairTargetCaseId: id,
    ...(!check.id && { checks: draft.checks.map(row => row === check ? { ...row, id } : row) }) };
}

export function referenceOnly(draft: Draft, check?: DraftCheck) {
  if (repairTarget(draft, check)) return false;
  return check ? !(check.caseMandatory ?? check.mandatory ?? draft.policy === 'specified') : draft.trialMandatory === false;
}

// Fixed components only need an automatic baseline when the user actually
// requested the starting version. Optional reference examples have no vote.
export function fixedTrialOnly(draft: Draft) {
  const required = draft.checks.filter(item => !referenceOnly(draft, item));
  const sides = required.map(item => repairTarget(draft, item) ? 'both' : item.side);
  if (draft.trial.trim() && !referenceOnly(draft)) sides.push(repairTarget(draft) ? 'both' : draft.trialSide);
  return sides.length > 0 && !sides.some(side => side === 'both' || side === 'original');
}

export function observation(draft: Draft, check: DraftCheck | undefined, hasBasis: boolean) {
  if (repairTarget(draft, check)) return false;
  const mode = check ? check.mode : draft.trialMode;
  return mode ? mode === 'observe' : draft.policy === 'trial' && !hasBasis;
}

export function checkIssue(draft: Draft, browser?: Status['browser'], environments?: Status['environments']) {
  const { trial, files, policy, scoring, reuseScoring, checks } = draft;
  if (browser?.available === false) {
    const needsBrowser = (item?: FileDraft) => item?.service?.browser && !item.service.apiOnly;
    if (!referenceOnly(draft) && needsBrowser(files) ||
        checks.some(check => !referenceOnly(draft, check) && needsBrowser(check.files))) return 'browser';
  }
  function validate(check?: DraftCheck) {
    const item = check ?? draft;
    const reference = referenceOnly(draft, check);
    const repeats = (check ? check.repeats : draft.trialRepeats) ?? 0;
    if (repeats < 0 || !Number.isSafeInteger(repeats + 1)) return 'repeats';
    const { conflict, task, withText, hasBasis } = gradingInput(item);
    const issue = conflict ?? (item.files && fileIssue(item.files, withText, reference ? undefined : environments));
    if (issue || hasBasis || reference || observation(draft, check, hasBasis) || canDelegateGrading(policy, task)) return issue;
    if (policy === 'specified') return check ? 'incomplete' : 'specified';
    return 'binaryBasis';
  }
  if (!trial.trim() && (scoring.trim() || reuseScoring)) return 'scoringTrial';
  if (!trial.trim() && files) return 'trial';
  const issue = trial.trim() ? validate() : gradingInput(draft).conflict;
  if (issue) return issue;
  if (repairTarget(draft) && !trial.trim()) return 'repair';
  const seen = new Map<string, (FileDraft | undefined)[]>();
  if (trial && !referenceOnly(draft)) seen.set(trial, [files]);
  for (const check of checks) {
    const issue = validate(check);
    if (issue) return issue;
    if (!check.prompt.trim()) return 'incomplete';
    if (referenceOnly(draft, check)) continue;
    const prior = seen.get(check.prompt) ?? [];
    if (prior.some(existing => sameInputs(existing, check.files))) return 'duplicate';
    prior.push(check.files);
    seen.set(check.prompt, prior);
  }
}

export function changeTrial(original: Draft, current: Draft, trial: string): Partial<Draft> {
  // A replacement may become the new fault. Allocate its ID once while editing.
  if (original.repairTargetCaseId && !current.trialId && trial.trim()) return { trial, trialId: newCaseId() };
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
  const affected: { check?: number; text: boolean; scoring: boolean; paths: string[]; service?: boolean }[] = [];
  const revised = review || original.goal !== current.goal || original.dailyRequest !== current.dailyRequest ||
    original.reference !== current.reference || !!current.reply.trim();
  function compare(before: Case, after: Case, changed: boolean, check?: number) {
    if (!revised && !changed && before.files?.actorView === after.files?.actorView &&
        sameInputs(before.files, after.files)) return;
    const text = !!before.expected.trim() && before.expected === after.expected;
    const scoring = before.reuseScoring && after.reuseScoring;
    const paths = after.files?.outputs.filter(row => !row.noReference && before.files?.outputs.some(previous =>
      !previous.noReference && previous.name === row.name && sameFileBytes(previous, row))).map(row => row.name) ?? [];
    const service = after.files?.service?.routes.some(row => row.expect && before.files?.service?.routes.some(previous =>
      previous.method === row.method && previous.path === row.path && previous.expect === row.expect)) ||
      after.files?.service?.checks?.some(rule => before.files?.service?.checks?.some(previous =>
        'finalState' in rule ? 'finalState' in previous && previous.finalState === rule.finalState :
          'count' in rule && 'method' in rule && 'count' in previous && 'method' in previous &&
          previous.method === rule.method && previous.path === rule.path &&
          previous.from === rule.from && previous.to === rule.to && previous.count === rule.count));
    if (text || scoring || paths.length || service) affected.push({ check, text, scoring, paths, ...(service && { service }) });
  }
  compare(original, current, original.trial !== current.trial);
  current.checks.forEach((item, index) => {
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
    parent.variant;
  if (!omitSkill && !retry) return;
  return {
    reuseSkill: true, parentId: retry ? parent.parentId : parent.id,
    variant: omitSkill ? { remove: [omitSkill], ...(pruneUnusedTools && { pruneUnusedTools }) } : parent.variant,
  };
}

function materialChanges(input: Draft, original: Draft): NonNullable<StartRequest['materialGroups']> {
  const changes: NonNullable<StartRequest['materialGroups']> = [];
  const serialize = (row: DraftCheck) => ({
    ...(row.id && { id: row.id }), prompt: row.prompt, ...gradingFields(row),
    ...(row.repeats !== undefined && { repeats: row.repeats }),
    ...(repairTarget(input, row) ? { mode: 'grade' as const, side: 'both' as const, mandatory: true } : {
      ...(row.mode && { mode: row.mode }), ...(row.side && { side: row.side }),
      ...(row.caseMandatory !== undefined && { mandatory: row.caseMandatory }),
    }),
  });
  // An untouched group keeps its source. Match by stable IDs even if the
  // editor reordered the rows. An empty list explicitly retires that group.
  const retained = original.optionalGroups.filter(group => input.retainGroups.includes(group.id));
  const previous = [...original.checks, ...retained.flatMap(group => group.rows)]
    .map(row => input.policy === original.policy ? row : { ...row, mode: undefined, side: undefined });
  for (const id of new Set(previous.map(row => row.groupId!))) {
    const before = previous.filter(row => row.groupId === id);
    const after = input.checks.filter(row => row.groupId === id);
    const changed = before.length !== after.length || after.some(row => {
      const prior = before.find(item => item.id === row.id);
      return row.resubmit || !prior || prior.mode !== row.mode || prior.side !== row.side ||
        prior.repeats !== row.repeats || prior.caseMandatory !== row.caseMandatory || prior.prompt !== row.prompt || prior.expected !== row.expected ||
        prior.exact !== row.exact || prior.scoring !== row.scoring || prior.reuseScoring !== row.reuseScoring ||
        JSON.stringify(prior.files) !== JSON.stringify(row.files);
    });
    const mandatory = after[0]?.mandatory;
    const changedScope = mandatory !== undefined && mandatory !== before[0].mandatory;
    const selected = input.retainGroups.includes(id);
    if (changed || changedScope || selected) changes.push({
      id, purpose: 'development', ...(changedScope && { mandatory }),
      ...(changed && (!selected || after.length > 0) && { cases: after.map(serialize) }),
    });
  }
  // A newly added row is a new group. Explicitly selected installation
  // samples already carry their own IDs in the submitted case.
  for (const row of input.checks) {
    if (row.groupId) continue;
    changes.push({
      purpose: 'development',
      ...(row.mandatory !== undefined && { mandatory: row.mandatory }), cases: [serialize(row)],
    });
  }
  return changes;
}

export function startRequest(input: Draft, edit: Edit,
  harnessVersion: string, harness: Harness | undefined = edit.parent?.harness,
  actorWireApi: ActorWire | undefined = harness === edit.parent?.harness ? edit.parent?.actorWireApi : undefined): StartRequest {
  const contrast = componentRequest(edit, input.pruneUnusedTools);
  if (contrast) return contrast;
  const { parent, reuseSkill, clarify } = edit;
  const initial = initialInput(edit);
  const retained = input.trialId && initial.optionalTrial?.trialId === input.trialId;
  const original = retained ? { ...initial, ...initial.optionalTrial } : initial;
  const materialGroups = materialChanges(input, original);
  const selection = applyResearch(input, materialGroups, parent);
  const trialChanged = input.resubmitTrial || original.trial !== input.trial ||
    (!!input.trial && original.trialId !== input.trialId) || JSON.stringify(original.files) !== JSON.stringify(input.files);
  const policyChanged = !parent || original.policy !== input.policy;
  const reset = trialChanged || policyChanged;
  const primaryFailure = repairTarget(input);
  const repairTargetCaseId = input.repairTargetCaseId ?? (primaryFailure ? input.trialId : undefined);
  const resubmittedFailure = materialGroups.some(group => group.cases?.some(row => row.id === repairTargetCaseId));
  const gradingChanged = original.expected !== input.expected || original.exact !== input.exact ||
    original.reuseScoring !== input.reuseScoring || original.scoring !== input.scoring;
  const grading = gradingChanged || trialChanged ? gradingFields(input) : undefined;
  const harnessChanged = !parent || (harness ?? legacyHarness) !== (parent.harness ?? legacyHarness);
  const installationTrials = input.fixedInstallationScope ? [
    ...(input.trial && input.installationSamples ? [{ samples: input.installationSamples }] : []),
    ...input.checks.flatMap(row => row.installationSamples && row.id ? [{ caseId: row.id, samples: row.installationSamples }] : []),
  ] : undefined;
  return {
    ...(parent && { parentId: parent.id }),
    ...((!parent || edit.redeliver || original.goal !== input.goal) && { goal: input.goal }),
    ...(clarify && input.reply.trim() && { answer: input.reply }),
    ...(reuseSkill && { reuseSkill: true }),
    ...(edit.reuseDraft && { reuseDraft: true }),
    ...(policyChanged && { policy: input.policy }),
    ...(input.recommendationRequest && (policyChanged || original.recommendationRequest !== input.recommendationRequest)
      && { recommendationRequest: input.recommendationRequest }),
    ...(repairTargetCaseId && (reset || resubmittedFailure || original.repairTargetCaseId !== repairTargetCaseId)
      && { repairTargetCaseId }),
    ...(input.trial && !primaryFailure && input.trialMode && (reset || input.trialMode !== original.trialMode) && { trialMode: input.trialMode }),
    ...(input.trial && !primaryFailure && input.trialSide && (reset || input.trialSide !== original.trialSide) && { trialSide: input.trialSide }),
    ...(input.trial && input.trialRepeats !== undefined && (reset || input.trialRepeats !== original.trialRepeats)
      && { trialRepeats: input.trialRepeats }),
    ...(original.deliveryReview !== input.deliveryReview && { deliveryReview: input.deliveryReview }),
    ...(installationTrials && { installationTrials }),
    ...(input.trialOnly && !original.trialOnly && { trialOnly: true }),
    ...selection,
    ...(input.noNetwork && { outboundPolicy: { remoteModel: false, toolNetwork: false, hostedSearch: false } }),
    ...(parent && input.baselineId !== undefined && { baselineId: input.baselineId }),
    ...(harnessVersion && (harnessChanged || parent?.harnessVersion !== harnessVersion) && { harnessVersion }),
    ...(harness && harnessChanged && { harness }),
    ...(harness && actorWires(harness).length > 1 && actorWireApi &&
      (harnessChanged || actorWireApi !== parent?.actorWireApi) && { actorWireApi }),
    ...(original.dailyRequest !== input.dailyRequest && { dailyRequest: input.dailyRequest }),
    ...((trialChanged || retained) && input.trial && input.trialId && { trialId: input.trialId }),
    ...(trialChanged ? { trial: input.trial, ...grading } : grading && {
      ...(grading.fileTask?.reply !== gradingInput(original).task?.reply && { fileTask: grading.fileTask }),
      ...(grading.scoring ? { scoring: grading.scoring } :
        grading.expected !== undefined ? { expected: grading.expected, exact: grading.exact } : { expected: '' }),
    }),
    ...(input.trial && !primaryFailure && input.trialMandatory !== undefined && (trialChanged || input.trialMandatory !== original.trialMandatory)
      && { trialMandatory: input.trialMandatory }),
    ...(original.reference !== input.reference && { reference: input.reference }),
    ...(materialGroups.length > 0 && { materialGroups }),
  };
}

type Mode = NonNullable<StartRequest['research']>;
type Picks = Record<string, true | NonNullable<SearchInput['range']>>;
export type ResearchChoices = { mode: Mode; picks: Picks };
type Source = { key: string; groupId?: string; row?: DraftCheck; ref: SearchInput; value: unknown; text?: string };

export function researchSources(input: Draft) {
  const sources: Source[] = [];
  function add(row?: DraftCheck) {
    const groupId = row ? row.groupId : rootInputs;
    const item = row ?? input;
    const { task } = gradingInput(item);
    const primary = {
      ...(!row && { dailyRequest: input.dailyRequest, reference: input.reference }),
      trial: row ? row.prompt : input.trial, fileTask: task, expected: item.expected,
      ...(item.expected.trim() && { exact: item.exact }),
      ...((item.scoring || item.reuseScoring) && { hasScoring: true as const }),
    };
    for (const { ref, value } of searchInventory(primary, [])) {
      const key = JSON.stringify([groupId, row?.id ?? row?.key, ref.field, ref.file]);
      const file = ref.file ? (ref.field === 'input' ? item.files?.inputs : item.files?.outputs)?.find(f => f.name === ref.file) : undefined;
      const content = value();
      sources.push({ key, row, groupId, ref: { ...ref, ...(row?.id && { caseId: row.id }) },
        text: typeof content === 'string' && !file?.encoding ? content : undefined,
        value: file ?? (ref.field === 'scoring' ? JSON.stringify([content, item.scoring, item.reuseScoring])
          : ref.field === 'service' ? JSON.stringify(content) : content) });
    }
  }
  add();
  for (const row of input.checks) add(row);
  return sources;
}

export function currentResearch(input: Draft, parent?: Run): ResearchChoices {
  if (input.research) return input.research;
  const picks: Picks = {};
  if (!parent) return { mode: 'selected', picks };
  if (parent.goalAllowOutboundSearch && input.goal === parent.goal) picks.goal = true;
  for (const { key, groupId, ref } of researchSources(input)) {
    const group = parent.materialGroups?.find(g => g.id === groupId && g.revokedAt === undefined);
    const item = group?.searchInputs?.find(entry => sameInput(entry, ref));
    if (group?.allowOutboundSearch || item) picks[key] = item?.range ?? true;
  }
  return { mode: parent.outboundPolicy?.research === false ? 'off' : 'selected', picks };
}

// "All" selects exactly what is on screen now. An edit keeps independent
// originals selected and never expands consent to future inputs.
export function updateResearch(input: Draft, patch: Partial<Draft>, parent?: Run): Draft {
  const next = { ...input, ...patch };
  if ((!input.research && !parent) || patch.research || !['goal', 'dailyRequest', 'reference', 'trial', 'expected', 'scoring', 'reuseScoring',
    'exact', 'checks', 'files'].some(key => key in patch)) return next;
  const current = currentResearch(input, parent);
  if (current.mode === 'off') return next;
  const prior = new Map(researchSources(input).map(source => [source.key, source.value]));
  const picks: Picks = {};
  if (next.goal === input.goal && current.picks.goal) picks.goal = true;
  for (const { key, value } of researchSources(next)) {
    if (prior.has(key) && value === prior.get(key) && current.picks[key]) picks[key] = current.picks[key];
  }
  return { ...next, research: { mode: 'selected', picks } };
}

function applyResearch(input: Draft, groups: NonNullable<StartRequest['materialGroups']>, parent?: Run) {
  if (!input.research) return parent?.goal === input.goal ? {} : { goalAllowOutboundSearch: false };
  const { mode, picks } = input.research;
  // Continuing a commission can retain cases outside the editor. Authorize
  // only displayed selections, including when the user chose all rows.
  if (mode === 'off' || (mode === 'all' && !parent)) return { research: mode, goalAllowOutboundSearch: mode === 'all' };
  const fresh = input.checks.filter(row => !row.groupId);
  const added = groups.filter(group => !group.id);
  for (const { key, ref, row, groupId } of researchSources(input)) {
    const selected = picks[key];
    if (!selected) continue;
    let group = groupId ? groups.find(g => g.id === groupId) : added[fresh.indexOf(row!)];
    if (!group && groupId) groups.push(group = { id: groupId, purpose: 'development' });
    if (!group) throw new Error('Cannot identify the selected development original.');
    (group.searchInputs ??= []).push({
      ...ref, ...(row && !row.id && { caseIndex: 0 }), ...(selected !== true && { range: selected }),
    });
  }
  return { research: 'selected' as const, goalAllowOutboundSearch: !!picks.goal };
}
