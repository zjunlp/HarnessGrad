import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { Run, Skill, Status, TaskService } from '../../../../../customization/contract';
import { thinkingIssue } from './modelThinking.ts';

const { initialInput, startRequest, changeTrial, checkIssue, inheritedExpectations, harnessOptions, baselines, requiredBy,
  unusedTools, updateTask } =
  await import(new URL('./customizationInput.ts', import.meta.url).href) as typeof import('./customizationInput');

const version = 'test-codex';
const en = (text: string) => text;
const parent: Run = {
  id: 'prior', title: 'Fixture', goal: 'Sort by code', stage: 'ready', mode: 'offline',
  createdAt: 1, updatedAt: 1, harnessVersion: version, planner: 'fake', actor: 'fake', activities: [],
  reference: 'A,1\nB,2', trial: 'B A', expected: 'A B', exact: true,
  validation: { prompt: 'held-out-42', expected: 'private-answer-23', exact: true },
};

test('ordinary refinements follow the project selection, while explicit and incompatible comparisons stay distinct', () => {
  const selected = { id: 'active', bare: false, harness: 'codex' as const, harnessVersion: version };
  const project = { ...parent, projectSelection: selected, baselineId: 'historical' };
  const edit = { parent: project };
  const input = initialInput(edit);
  assert.equal(startRequest(input, edit, version, '').baselineId, 'active');
  assert.equal(startRequest({ ...input, baselineId: '' }, edit, version, '').baselineId, null);
  assert.equal(initialInput({ ...edit, clarify: true }).baselineId, 'historical');
  assert.equal(initialInput({ parent: { ...project, harnessVersion: 'new' } }).baselineId, '');
  assert.equal(startRequest(initialInput({ parent: { ...project, harnessVersion: 'new' } }), { parent: { ...project, harnessVersion: 'new' } }, 'new', '').baselineId, undefined);
  assert.equal(startRequest({ ...initialInput({ parent: { ...project, harnessVersion: 'new' } }), explicitBare: true }, { parent: { ...project, harnessVersion: 'new' } }, 'new', '').baselineId, null);
  assert.equal(initialInput({ parent: { ...project, id: selected.id }, reuseSkill: true }).baselineId, '');
  assert.equal(initialInput({ parent: { ...project, projectSelection: { ...selected, bare: true } } }).baselineId, '');
  assert.equal(startRequest(initialInput({ parent: { ...project, projectSelection: { ...selected, bare: true } } }), { parent: { ...project, projectSelection: { ...selected, bare: true } } }, version, '').baselineId, null);
});

test('a run checks its actual harness and only component comparisons require the recorded thinking levels', () => {
  const config: Status = {
    harnesses: [], mode: 'live', available: true, example: { goal: '', trial: '' },
    actor: 'mimo-v2.6-flash', actorThinkingLevel: 'on', planner: 'gpt-6.2-sol', plannerThinkingLevel: 'max',
  };
  const replay: Run = { ...parent, actorThinkingLevel: 'on', plannerThinkingLevel: 'max' };
  assert.match(thinkingIssue(config, 'codex', en) ?? '', /Codex/);
  assert.equal(thinkingIssue(config, 'pi', en), undefined);
  assert.equal(thinkingIssue(config, 'opencode', en), undefined);
  assert.match(thinkingIssue({ ...config, actorThinkingLevel: 'xhigh' }, 'opencode', en) ?? '', /OpenCode/);
  assert.equal(thinkingIssue(config, 'pi', en, replay), undefined);
  assert.match(thinkingIssue({ ...config, actorThinkingLevel: 'off' }, 'pi', en, replay) ?? '', /answer model.*On/);
  assert.match(thinkingIssue({ ...config, plannerThinkingLevel: 'high' }, 'pi', en, replay) ?? '', /customization model.*Maximum/);
  assert.match(thinkingIssue({ ...config, actorThinkingLevel: 'default' }, 'pi', en, parent) ?? '', /not recorded/);
  assert.equal(thinkingIssue({ ...config, actorThinkingLevel: 'default' }, 'codex', en), undefined);
});

test('DeepSeek Harness uses the selected version and protocol, keeping component comparisons on their original protocol', () => {
  const id = 'deepseek-harness';
  const config: Status = {
    harnesses: [{ id, versions: ['v2', 'v1'], wireApis: ['openai-responses', 'openai-completions'] }],
    mode: 'live', available: true, example: { goal: '', trial: '' },
    actor: 'mimo-v2.6-flash', actorThinkingLevel: 'on', planner: 'planner', plannerThinkingLevel: 'default',
  };
  assert.match(thinkingIssue(config, id, en) ?? '', /DeepSeek Harness/);
  assert.equal(thinkingIssue(config, id, en, undefined, 'openai-completions'), undefined);
  const previous: Run = { ...parent, harness: id, harnessVersion: 'v1', actorWireApi: 'openai-completions',
    actorThinkingLevel: 'on', plannerThinkingLevel: 'default' };
  assert.equal(thinkingIssue(config, id, en, previous), undefined);
  assert.match(thinkingIssue(config, id, en, { ...previous, actorWireApi: undefined }) ?? '', /protocol was not recorded/);
  const edit = { parent: previous };
  const input = initialInput(edit);
  const changed = startRequest(input, edit, 'v2', '', id, 'openai-responses');
  assert.equal(changed.harnessVersion, 'v2');
  assert.equal(changed.actorWireApi, 'openai-responses');
  assert.equal(startRequest(input, edit, 'v2', '').actorWireApi, 'openai-completions');
  assert.equal(startRequest(input, edit, 'pi-version', '', 'pi').actorWireApi, undefined);
  const contrast = startRequest(input, { ...edit, reuseSkill: true, omitSkill: 'tool' }, 'v2', '', id, 'openai-responses');
  assert.equal(contrast.actorWireApi, 'openai-completions');
  assert.equal(contrast.harnessVersion, 'v1');
});

test('minimal request contains no implicit test, verdict, reference or private example', () => {
  const input = { ...initialInput({}), goal: parent.goal };
  assert.deepEqual(startRequest(input, {}, version, 'Answer'), {
    goal: input.goal,
    goalAllowOutboundSearch: false,
    harnessVersion: version,
    policy: 'independent',
  });
});

test('the private check never becomes development input or part of a clarification', () => {
  const edit = { parent: { ...parent, stage: 'waiting' as const, question: 'Sort in which order?' }, clarify: true };
  const draft = { ...initialInput(edit), reply: 'Ascending.' };
  const { validation, ...rest } = startRequest(draft, edit, version, 'Answer');
  assert.deepEqual(validation, parent.validation);
  assert.equal(rest.parentId, parent.id);
  assert.equal(rest.goal, 'Sort by code\n\nSort in which order?\n\nAnswer\nAscending.');
  assert.equal(rest.reference, parent.reference);
  assert.equal(rest.trial, parent.trial);
  assert.equal(rest.expected, parent.expected);
  assert.equal(rest.exact, true);
  assert.doesNotMatch(JSON.stringify(rest), /held-out-42|private-answer-23/);
});

test('reusing a version keeps the reference and drops a stale answer when the task changes', () => {
  const edit = { parent, reuseSkill: true };
  const original = initialInput(edit);
  const next = { ...original, ...changeTrial(original, original, 'C B') };
  assert.deepEqual(startRequest(next, edit, version, 'Answer'), {
    parentId: parent.id, goal: parent.goal, trial: 'C B', reference: parent.reference,
    harnessVersion: version, reuseSkill: true, policy: 'independent',
  });
  const user = { ...next, expected: 'B C\n', exact: true };
  assert.equal(startRequest(user, edit, version, 'Answer').expected, 'B C\n');
});

test('single removal leaves the stored grading rules alone, including an omitted exact flag', () => {
  for (const exact of [true, false, undefined]) {
    const edit = { parent: { ...parent, exact }, reuseSkill: true, omitSkill: 'one' };
    const request = startRequest(initialInput(edit), edit, version, 'Answer');
    assert.deepEqual(request, {
      parentId: parent.id, goal: parent.goal, trial: parent.trial, harnessVersion: version, reuseSkill: true, omitSkill: 'one',
    });
  }
});

test('retrying a failed or cancelled comparison replays the original full set and the same changes', () => {
  for (const stage of ['failed', 'cancelled'] as const) {
    for (const changes of [
      { omitSkill: 'one', pruneUnusedTools: true },
      { variant: { remove: ['one'], replace: [{ name: 'two', catalogId: 'cat/two@1' }], pruneUnusedTools: true } },
    ]) {
      const interrupted: Run = {
        ...parent, ...changes, id: 'interrupted', parentId: 'full', stage, harness: 'pi', fileTask: trialFiles,
      };
      const edit = { parent: interrupted, reuseSkill: true };
      const draft = { ...initialInput(edit), trial: 'another trial', baselineId: 'other' };
      assert.deepEqual(startRequest(draft, edit, 'other-version', 'Answer', 'codex'), {
        ...changes, parentId: 'full', reuseSkill: true, goal: parent.goal, trial: parent.trial,
        harnessVersion: version, harness: 'pi', fileTask: trialFiles,
      });
      for (const followUp of [
        { parent: interrupted, reuseSkill: false },
        { parent: { ...interrupted, stage: 'ready' as const }, reuseSkill: true },
      ]) {
        const request = startRequest(draft, followUp, 'new-version', '');
        assert.equal(request.parentId, interrupted.id);
        assert.equal(request.trial, 'another trial');
        assert.ok(!request.variant && !request.omitSkill);
      }
    }
  }
});

test('multiple private checks retain independent matching rules and order on clarification only', () => {
  const additionalValidations = [
    { prompt: 'held-out-2', expected: 'accept either form', exact: false },
    { prompt: 'held-out-3', expected: '0003\n', exact: true },
  ];
  const prior = { ...parent, additionalValidations };
  const edit = { parent: prior, clarify: true };
  const draft = { ...initialInput(edit), reply: 'Use code order.' };
  assert.equal(checkIssue(draft), undefined);
  const { validation, additionalValidations: extra, ...rest } = startRequest(draft, edit, version, 'Answer');
  assert.deepEqual(validation, parent.validation);
  assert.deepEqual(extra, additionalValidations);
  assert.doesNotMatch(JSON.stringify(rest), /held-out|private-answer|accept either form|0003/);
  for (const action of [{ parent: prior }, { parent: prior, reuseSkill: true },
    { parent: prior, reuseSkill: true, omitSkill: 'one' }]) {
    const request = startRequest(initialInput(action), action, version, 'Answer');
    assert.ok(!('validation' in request || 'additionalValidations' in request));
  }
  const retained = { ...draft, checks: draft.checks.slice(1, 2) };
  const only = startRequest(retained, edit, version, 'Answer');
  assert.deepEqual(only.validation, additionalValidations[0]);
  assert.ok(!('additionalValidations' in only));
});

test('rejects empty private rows and exact repeats of the trial or another private row', () => {
  const draft = { ...initialInput({ parent, clarify: true }), validationPurpose: 'development' as const };
  const check = { ...draft.checks[0], purpose: 'development' as const };
  assert.equal(checkIssue({ ...draft, checks: [check, { ...check, prompt: 'other', expected: ' ' }] }), 'incomplete');
  assert.equal(checkIssue({ ...draft, checks: [{ ...check, prompt: ' \t\n ' }] }), 'incomplete');
  assert.equal(checkIssue({ ...draft, checks: [{ ...check, prompt: draft.trial }] }), 'duplicate');
  assert.equal(checkIssue({ ...draft, checks: [check, { ...check, expected: 'other', exact: false }] }), 'duplicate');
  // A user_only check may share the trial input (isolated from development), while still rejecting duplicate user_only rows.
  const userCheck = { ...draft.checks[0], purpose: 'user_only' as const, prompt: draft.trial };
  assert.equal(checkIssue({ ...draft, checks: [userCheck] }), undefined);
  assert.equal(checkIssue({ ...draft, checks: [userCheck, { ...userCheck, key: 99 }] }), 'duplicate');
});

test('the complete prompt stays byte-for-byte intact in trial and validation inputs', () => {
  const edit = { parent, clarify: true };
  const draft = initialInput(edit);
  const prompts = ['  held-out-42  ', 'Ｂ A', 'B  A', 'B\nA', 'B\r\nA', 'B\tA', 'B A.', 'B A。', 'B A ', ' B A',
    'b A', 'e\u0301', 'é', '{"a":1,"b":2}', '{"b":2,"a":1}'];
  const checks = [draft.checks[0], ...prompts.map((prompt, i) => ({ ...draft.checks[0], key: i + 1, prompt }))];
  assert.equal(checkIssue({ ...draft, checks }), undefined);
  const request = startRequest({ ...draft, checks }, edit, version, '');
  assert.equal(request.trial, draft.trial);
  assert.deepEqual(request.additionalValidations?.map(row => row.prompt), prompts);
});

const { canResume, finished, newest, elapsedTime, runClock } =
  await import(new URL('./customizationState.ts', import.meta.url).href) as typeof import('./customizationState');

test('harness installations come from service status, with only installed versions selectable', () => {
  const status: Status = {
    harnesses: [], mode: 'offline', actor: '', planner: '', available: true, example: { goal: '', trial: '' },
  };
  const codex = { id: 'codex' as const, versions: [version] };
  assert.deepEqual(harnessOptions(status), []);
  const pi = { id: 'pi' as const, versions: ['1.0', '2.0'] };
  const opencode = { id: 'opencode' as const, versions: ['2.5.1', '2.5.0'] };
  assert.deepEqual(harnessOptions({ ...status, harnesses: [pi] }), [pi]);
  assert.deepEqual(harnessOptions({ ...status, harnesses: [codex, pi] }), [codex, pi]);
  assert.deepEqual(harnessOptions({ ...status, harnesses: [pi, opencode] }), [pi, opencode]);
  const edit = { parent: { ...parent, harness: pi.id } };
  const input = initialInput(edit);
  assert.equal(startRequest(input, edit, '2.0', '').harness, 'pi');
  assert.equal(startRequest(input, edit, version, '', 'codex').harness, 'codex');
  const next = startRequest(input, edit, '2.5.0', '', opencode.id);
  assert.equal(next.harness, 'opencode');
  assert.equal(next.harnessVersion, '2.5.0');
  assert.deepEqual(baselines([{ ...parent, harness: 'pi' }, { ...parent, harness: 'opencode' }],
    parent, 'opencode', version), [{ ...parent, harness: 'opencode' }]);
});

const trialFiles = {
  inputs: { 'data/events.csv': 'code,year\r\nA,2024\r\n', 'order.txt': 'asc' },
  outputs: { 'counts.json': '{"A":1}\n', 'codes.txt': 'A\n' },
};
const privateFiles = {
  inputs: { 'data/events.csv': 'code,year\r\nprivate,2025\r\n', 'order.txt': 'asc' },
  outputs: { 'counts.json': '{"private":1}\n', 'codes.txt': 'private\n' },
};

test('file tasks preserve names and line endings and isolate private files from the public task', () => {
  const prior = { ...parent, fileTask: trialFiles, validation: { prompt: parent.trial!, expected: '', fileTask: privateFiles } };
  const edit = { parent: prior, clarify: true };
  const input = initialInput(edit);
  assert.equal(checkIssue(input), undefined);
  const { validation, ...rest } = startRequest(input, edit, '1.0', 'Answer', 'pi');
  assert.deepEqual(validation, prior.validation);
  assert.deepEqual(rest.fileTask, { ...trialFiles, reply: 'required' });
  assert.equal(rest.harness, 'pi');
  assert.equal(rest.harnessVersion, '1.0');
  assert.equal(rest.expected, parent.expected);
  assert.equal(rest.exact, parent.exact);
  assert.doesNotMatch(JSON.stringify(rest), /private/);
  const omit = { parent: prior, omitSkill: 'sample', reuseSkill: true };
  const replay = startRequest(initialInput(omit), omit, version, '');
  assert.deepEqual(replay.fileTask, trialFiles);
  assert.ok(!('validation' in replay));
});

const draftService: TaskService = { initial: 'draft', routes: [
  { method: 'GET', path: '/draft', response: '会议\r\n', expect: 'required' },
  { method: 'POST', path: '/publish', response: '', from: 'draft', to: 'published', expect: 'forbidden' },
] };

test('service tasks preserve files, text, private cases and state transitions during editing and submission', () => {
  const fileTask = { inputs: {}, outputs: {}, service: draftService };
  const privateTask = { ...privateFiles, service: { routes: [{ ...draftService.routes[0], response: 'private reply' }] } };
  const validation = { prompt: 'Private prompt', expected: '', fileTask: privateTask };
  const other = { prompt: 'Other prompt', expected: '', fileTask };
  const edit = { parent: { ...parent, fileTask, validation, additionalValidations: [other] }, clarify: true };
  const draft = initialInput(edit);
  assert.equal(checkIssue(draft), undefined);
  const { validation: first, additionalValidations, ...submitted } = startRequest(draft, edit, version, '');
  assert.deepEqual(first, validation);
  assert.deepEqual(additionalValidations, [other]);
  assert.deepEqual(submitted.fileTask, { ...fileTask, reply: 'required' });
  assert.equal(submitted.expected, parent.expected);
  assert.doesNotMatch(JSON.stringify(submitted), /private/i);
  draft.checks[0].files!.service!.routes[0].path = '/report';
  assert.equal(startRequest(draft, edit, version, '').validation?.fileTask?.service?.routes[0].path, '/report');
  assert.equal(privateTask.service.routes[0].path, '/draft');
  assert.doesNotMatch(JSON.stringify(startRequest({ ...draft, policy: 'trial' }, edit, version, '')), /private|report/i);
});

test('operation checks alone support specified checks, and case identity ignores route order and grading rules', () => {
  const files = { inputs: [], outputs: [], service: draftService };
  const draft = { ...initialInput({}), trial: 'Read', policy: 'specified' as const, files };
  assert.equal(checkIssue(draft), undefined);
  const routes = draftService.routes.map(row => ({ ...row, expect: undefined })).reverse();
  const other = { ...files, service: { ...draftService, routes } };
  assert.equal(checkIssue({ ...draft, files: other }), 'specified');
  const check = { key: 1, prompt: draft.trial, files: other, expected: 'time', exact: false, scoring: '', reuseScoring: false, purpose: 'development' as const };
  assert.equal(checkIssue({ ...draft, checks: [check] }), 'duplicate');
  routes[0].response = 'changed';
  assert.equal(checkIssue({ ...draft, checks: [check] }), undefined);
  assert.equal(checkIssue({ ...draft, checks: [{ ...check, expected: '' }] }), 'incomplete');
  assert.equal(checkIssue({ ...draft, checks: [{ ...check, expected: '', files, prompt: 'Another task' }] }), undefined);
});

test('final-state checks alone are retained, count as grading and need review on changed inputs', () => {
  const service: TaskService = {
    routes: [{ method: 'POST', path: '/approve', response: 'ok', from: 'draft', to: 'approved' }],
    initial: 'draft', checks: [{ finalState: 'approved' }],
  };
  const files = { inputs: [], outputs: [], service };
  const draft = { ...initialInput({}), trial: 'Approve', policy: 'specified' as const, files };
  assert.equal(checkIssue(draft), undefined);
  assert.deepEqual(startRequest(draft, {}, version, '').fileTask?.service, service);
  assert.equal(inheritedExpectations(draft, { ...draft, trial: 'Other' })[0].service, true);
  assert.equal(inheritedExpectations(draft, { ...draft, trial: 'Other',
    files: { ...files, service: { ...service, checks: [{ finalState: 'draft' }] } } }).length, 0);
});

test('editing services validates partial paths and conflicting states without losing the retained checks', () => {
  const draft = { ...initialInput({}), trial: 'Read', files: { inputs: [], outputs: [], service: draftService } };
  const route = draftService.routes[1];
  for (const path of ['', '//host', '/a/../b', 'https://example.invalid', '/a?secret']) {
    const files = { ...draft.files, service: { routes: [{ ...route, path }] } };
    assert.equal(checkIssue({ ...draft, files }), 'service');
    assert.doesNotThrow(() => inheritedExpectations(draft, { ...draft, files }));
  }
  const files = { ...draft.files, service: { ...draftService, routes: [route, { ...route }] } };
  assert.equal(checkIssue({ ...draft, files }), 'service');
  files.service.routes[1].from = 'published';
  assert.equal(checkIssue({ ...draft, files }), undefined);
  assert.deepEqual(inheritedExpectations(draft, { ...draft, files }),
    [{ check: undefined, text: false, scoring: false, service: true, paths: [] }]);
});

test('an environment alone provides a check, preserves the environment ID and can be cleared', () => {
  const files = updateTask(undefined, { environment: 'workspace' })!;
  const draft = { ...initialInput({}), policy: 'specified' as const, trial: 'Inspect', files };
  const environments = [{ id: 'workspace', title: 'Workspace', description: 'Internal setup', components: [{ id: 'repo', type: 'git' }] }];
  assert.equal(checkIssue(draft, undefined, environments), undefined);
  const request = startRequest(draft, {}, version, '');
  assert.deepEqual(request.fileTask, { environment: 'workspace', inputs: {}, outputs: {} });
  assert.equal(checkIssue({ ...draft, trial: '' }), 'trial');
  assert.equal(checkIssue({ ...draft, files: { ...files, reply: 'forbidden' } }), 'reply');
  assert.equal(checkIssue(draft, undefined, []), 'environment');
  const edit = { parent: { ...parent, fileTask: request.fileTask } };
  const prior = initialInput(edit);
  assert.deepEqual(prior.files, files);
  assert.equal(inheritedExpectations(prior, { ...prior, files: { ...files, environment: 'backup' } })[0].text, true);
  assert.equal(updateTask(files, { environment: undefined }), undefined);
});

test('private checks distinguish environments, keep their own ID and stay out of trial-only submissions', () => {
  const fileTask = { environment: 'public-env', inputs: {}, outputs: {} };
  const validation = { prompt: parent.trial!, expected: '', fileTask: { ...fileTask, environment: 'held-out-env' } };
  const edit = { parent: { ...parent, validation, fileTask }, clarify: true };
  const draft = initialInput(edit);
  assert.equal(checkIssue(draft), undefined);
  const environments = [{ id: 'public-env', title: 'Public', description: '', components: [] }];
  assert.equal(checkIssue(draft, undefined, environments), 'environment');
  assert.deepEqual(startRequest(draft, edit, version, '').validation, validation);
  draft.policy = 'trial';
  assert.equal(checkIssue(draft, undefined, environments), undefined);
  assert.doesNotMatch(JSON.stringify(startRequest(draft, edit, version, '')), /held-out-env/);
  draft.checks[0].files!.environment = fileTask.environment;
  draft.checks[0].purpose = 'development';
  assert.equal(checkIssue({ ...draft, policy: 'specified' }), 'duplicate');
});

test('file, service and environment controls preserve each other when combined or removed', () => {
  const fileTask = { ...trialFiles, service: draftService, environment: 'workspace', reply: 'optional' as const };
  const draft = initialInput({ parent: { ...parent, fileTask } });
  assert.deepEqual(startRequest(draft, {}, version, '').fileTask, fileTask);
  const files = updateTask(draft.files, { inputs: [], outputs: [] });
  assert.deepEqual(startRequest({ ...draft, files }, {}, version, '').fileTask, { ...fileTask, inputs: {}, outputs: {} });
  const alone = updateTask(files, { service: undefined });
  assert.equal(alone?.environment, 'workspace');
  assert.equal(alone?.reply, 'optional');
  const remaining = updateTask(draft.files, { environment: undefined });
  assert.equal(remaining?.environment, undefined);
  assert.deepEqual(remaining?.service, draftService);
  assert.deepEqual(remaining?.outputs, draft.files!.outputs);
});

test('duplicate detection ignores output changes and input order but allows different file contents', () => {
  const prior = { ...parent, validationPurpose: 'development' as const, fileTask: trialFiles, validation: { prompt: parent.trial!, expected: '', fileTask: privateFiles } };
  const draft = initialInput({ parent: prior, clarify: true });
  assert.equal(checkIssue(draft), undefined);
  draft.checks[0].files!.inputs = draft.files!.inputs.slice().reverse();
  assert.equal(checkIssue(draft), 'duplicate');
  draft.checks[0].prompt = ' Ｂ  A ';
  assert.equal(checkIssue(draft), undefined);
});

test('input attachments, blank reference files and paths without reference files are distinct', () => {
  const fileTask = { inputs: trialFiles.inputs, outputs: {} };
  const edit = { parent: { ...parent, fileTask } };
  const input = initialInput(edit);
  assert.equal(checkIssue(input), undefined);
  assert.deepEqual(startRequest(input, edit, version, '').fileTask, { ...fileTask, reply: 'required' });
  const paths = { ...fileTask, deliverables: ['empty.txt', 'result.pdf'], reply: 'forbidden' as const,
    outputs: { 'empty.txt': '' }, encodings: { 'result.pdf': 'base64' as const } };
  const request = { parent: { ...parent, fileTask: paths, expected: undefined, exact: undefined, policy: 'specified' as const } };
  const draft = initialInput(request);
  assert.equal(draft.files?.outputs[0].noReference, undefined);
  assert.equal(draft.files?.outputs[1].noReference, true);
  assert.equal(checkIssue(draft), undefined);
  assert.deepEqual(startRequest(draft, request, version, '').fileTask, paths);
  assert.equal(checkIssue({ ...draft, expected: 'text' }), 'reply');
  draft.files!.outputs[0].noReference = true;
  assert.equal(checkIssue(draft), 'specified');
  assert.equal(checkIssue({ ...draft, policy: 'trial' }), undefined);
  const privateInput = { ...draft, policy: 'independent' as const, checks: [{
    key: 0, prompt: 'another', files: draft.files, scoring: '', reuseScoring: false, expected: '', exact: false,
  }] };
  assert.equal(checkIssue(privateInput), 'incomplete');
  privateInput.checks[0].files = { ...draft.files!, reply: 'required' };
  privateInput.checks[0].expected = 'answer';
  assert.equal(checkIssue(privateInput), undefined);
  assert.equal(startRequest(privateInput, request, version, '').validation?.expected, 'answer');
});

test('changing requirements, materials, clarifications or task inputs requires reviewing retained expectations', () => {
  const edit = { parent: { ...parent, fileTask: trialFiles, hasScoring: true as const }, clarify: true };
  const draft = initialInput(edit);
  assert.deepEqual(inheritedExpectations(draft, draft), []);
  const affected = [
    { check: undefined, text: true, scoring: true, paths: ['counts.json', 'codes.txt'] },
    { check: 1, text: true, scoring: false, paths: [] },
  ];
  for (const change of [{ goal: 'Descending' }, { reference: '' }, { reply: 'New rule' }])
    assert.deepEqual(inheritedExpectations(draft, { ...draft, ...change }), affected);
  assert.deepEqual(inheritedExpectations(draft, { ...draft, goal: 'Descending', policy: 'trial' }), affected.slice(0, 1));
  const files = { ...draft.files!, inputs: [{ name: 'data/events.csv', content: 'new' }] };
  assert.deepEqual(inheritedExpectations(draft, { ...draft, files }), affected.slice(0, 1));
  const trial = { ...draft, ...changeTrial(draft, draft, 'new task') };
  assert.deepEqual(inheritedExpectations(draft, trial), [{ ...affected[0], text: false, scoring: false }]);
  const changed = { ...draft.checks[0], prompt: 'updated' };
  assert.deepEqual(inheritedExpectations(draft, { ...draft, checks: [changed] }), affected.slice(1));
  assert.deepEqual(inheritedExpectations(draft, { ...draft, checks: [{ ...changed, expected: 'changed' }] }), []);
});

test('a pending criteria review rechecks retained answers without appending the service question to the goal', () => {
  const edit = { parent: { ...parent, stage: 'waiting' as const, replyMode: 'revision' as Run['replyMode'], question: 'Check saved answers',
    conversation: { revision: 2, messages: [{
      id: '1', runId: 'old', text: 'Descending', createdAt: 0, state: 'applied' as const, revision: 2, checkCriteria: true,
    }] } }, clarify: true };
  const draft = initialInput(edit);
  assert.equal(inheritedExpectations(draft, draft, true).length, 2);
  assert.equal(startRequest(draft, edit, version, 'Reply').goal, parent.goal);
  edit.parent.replyMode = 'message';
  assert.match(startRequest({ ...draft, reply: 'Answer' }, edit, version, 'Reply').goal, /Check saved answers\n\nReply\nAnswer/);
});

test('file identity uses exact paths and original bytes, including across text and binary modes', () => {
  const inputs = { 'data/events.json': '{"a":1,"b":2}', 'order.txt': '\uFEFF升序\r\n' };
  const task = { ...trialFiles, inputs };
  const prior = { ...parent, validationPurpose: 'development' as const, fileTask: task, validation: { prompt: parent.trial!, expected: '', fileTask: task } };
  const draft = initialInput({ parent: prior, clarify: true });
  const [json, text] = draft.files!.inputs;
  const binary = { ...text, content: Buffer.from(text.content).toString('base64'), encoding: 'base64' as const };
  const files = draft.checks[0].files!;
  files.inputs = [binary, json];
  assert.equal(checkIssue(draft), 'duplicate');
  for (const changed of [
    [binary, { ...json, content: '{"b":2,"a":1}' }],
    [binary, { ...json, content: '{"a": 1,"b":2}' }],
    [text, { ...json, name: 'data/Events.json' }],
    [json, { ...text, content: '\uFEFF升序\n' }],
    [json, { ...text, content: '升序\r\n' }],
    [json, { ...binary, content: 'AA==' }],
    [json],
  ]) {
    files.inputs = changed;
    assert.equal(checkIssue(draft), undefined);
    assert.equal(checkIssue({ ...draft, checks: [...draft.checks, { ...draft.checks[0], key: 2 }] }), 'duplicate');
  }
  files.inputs = [json, text];
  draft.files!.inputs = [binary, json];
  assert.equal(checkIssue(draft), 'duplicate');
  assert.equal(startRequest(draft, {}, version, '').fileTask?.inputs['order.txt'], binary.content);
});

test('file tasks require a prompt and unique output paths, with optional inputs', () => {
  const draft = initialInput({ parent: { ...parent, fileTask: trialFiles } });
  const empty = { inputs: [], outputs: [] };
  assert.equal(checkIssue({ ...draft, trial: '' }), 'trial');
  assert.equal(checkIssue({ ...draft, files: empty }), 'output');
  const row = { name: 'result.txt', content: '' };
  assert.equal(checkIssue({ ...draft, files: { ...empty, outputs: [row] } }), undefined);
  assert.equal(checkIssue({ ...draft, files: { inputs: [row], outputs: [{ ...row, name: 'Result.TXT' }] } }), 'collision');
  assert.equal(checkIssue({ ...draft, files: { ...empty, outputs: [{ ...row, name: '../result.txt' }] } }), 'path');
  assert.equal(checkIssue({ ...draft, files: { ...empty, outputs: [{ ...row, content: '\0' }] } }), 'binary');
});

test('a resumed run supersedes a delayed pause without counting time spent paused', () => {
  const paused: Run = { ...parent, stage: 'paused', updatedAt: 30, elapsedMs: 20, resumable: true };
  const resumed: Run = { ...paused, stage: 'queued', resumedAt: 100, updatedAt: 100 };
  const pausing: Run = { ...resumed, stage: 'pausing' };
  assert.equal(finished(paused.stage), true);
  assert.equal(finished(pausing.stage), false);
  assert.equal(canResume(paused), true);
  assert.equal(canResume(resumed), false);
  assert.equal(canResume({ ...paused, stage: 'failed' }), true);
  assert.equal(canResume({ ...paused, resumable: false }), false);
  assert.equal(newest(paused, resumed), resumed);
  assert.equal(newest(resumed, paused), resumed);
  assert.equal(newest(pausing, resumed), pausing);
  assert.equal(newest(resumed, pausing), pausing);
  assert.equal(elapsedTime(paused, 150), 20);
  assert.equal(elapsedTime(resumed, 150), 70);
  const sameTick = { ...resumed, updatedAt: paused.updatedAt, activities: [{ at: 30, role: 'service' as const, text: 'Resumed' }] };
  assert.equal(newest(paused, sameTick), sameTick);
  assert.equal(newest(sameTick, paused), sameTick);
  assert.equal(elapsedTime({ ...parent, createdAt: 4, updatedAt: 13 }, 20), 9);
});

test('evaluation policies withhold private checks in trial mode and validate the requested evidence', () => {
  const draft = initialInput({ parent, clarify: true });
  draft.policy = 'trial';
  const request = startRequest(draft, { parent }, version, 'Answer');
  assert.equal(request.policy, 'trial');
  assert.ok(!request.validation && !request.additionalValidations);
  assert.doesNotMatch(JSON.stringify(request), /held-out|private-answer/);
  assert.equal(checkIssue({ ...draft, checks: [{ ...draft.checks[0], expected: '' }] }), undefined);
  draft.policy = 'specified';
  assert.equal(checkIssue({ ...draft, checks: [], expected: '' }), 'specified');
  assert.equal(checkIssue({ ...draft, checks: [] }), undefined);
  assert.equal(checkIssue({ ...draft, expected: '' }), undefined);
  assert.deepEqual(startRequest(draft, { parent }, version, 'Answer').validation, parent.validation);
  draft.policy = 'repair';
  assert.equal(checkIssue({ ...draft, trial: '' }), 'repair');
  assert.equal(checkIssue(draft), undefined);
  assert.equal(startRequest(draft, { parent }, version, 'Answer').policy, 'repair');
});

test('baseline is limited to compatible project deliveries and excluded for removal tests', () => {
  const selected = { ...parent, id: 'current', active: true, projectId: parent.id };
  const choices = baselines([parent, selected, { ...selected, projectId: 'elsewhere' },
    { ...selected, harness: 'pi' }, { ...selected, harnessVersion: 'other' },
    { ...selected, stage: 'unchanged' }], parent, 'codex', version);
  assert.deepEqual(choices.map(row => row.id), ['current', parent.id]);
  const draft = { ...initialInput({ parent }), baselineId: selected.id, pruneUnusedTools: true };
  const request = startRequest(draft, { parent }, version, '');
  assert.equal(request.baselineId, selected.id);
  assert.equal(request.pruneUnusedTools, undefined);
  const omit = startRequest(draft, { parent, reuseSkill: true, omitSkill: 'item' }, version, '');
  assert.equal(omit.baselineId, undefined);
  assert.equal(omit.pruneUnusedTools, true);
});

test('removal respects required dependencies and prunes only newly orphaned tools', () => {
  const tools: Skill[] = ['shared', 'leaf', 'standalone', 'stem'].map(name => ({ name, kind: 'tool', summary: '', markdown: '' }));
  tools[3].requires = [{ name: 'leaf' }];
  const skills: Skill[] = [...tools, { name: 'a', summary: '', markdown: '', requires: [{ name: 'shared' }, { name: 'stem' }] },
    { name: 'b', summary: '', markdown: '', requires: [{ name: 'shared', optional: true }] }];
  assert.deepEqual(requiredBy(skills, 'shared'), ['a']);
  assert.deepEqual(unusedTools(skills, 'a'), ['stem', 'leaf']);
  assert.deepEqual(unusedTools(skills, 'b'), []);
});

const { beginSubmission, completeSubmission, receipts, beginRegrade, pendingRegrades, completeRegrade } =
  await import(new URL('./customizationOperations.ts', import.meta.url).href) as typeof import('./customizationOperations');

function tab() {
  const values = new Map<string, string>();
  return {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => { values.set(name, value); },
    removeItem: (name: string) => { values.delete(name); },
    contents: () => JSON.stringify([...values]),
  };
}

test('HTTP clients need only getRandomValues to match a server SHA-256 and issue a UUIDv4', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  const random = crypto.getRandomValues.bind(crypto);
  try {
    Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: random }, configurable: true });
    const body = { trial: '文档🧾', goal: '字段排序' };
    const first = beginSubmission(body, tab());
    assert.match(first.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    const canonical = JSON.stringify({ goal: body.goal, trial: body.trial });
    assert.equal(first.digest, createHash('sha256').update(canonical).digest('hex'));
  } finally {
    Object.defineProperty(globalThis, 'crypto', previous);
  }
});

test('retry receipts survive reload without persisting prompts, private answers or uploaded text', () => {
  const store = tab();
  const input = { goal: parent.goal, validation: parent.validation, parentId: parent.id,
    fileTask: { inputs: { 'a.csv': 'private-file', 'b.csv': 'second' }, outputs: { 'c.csv': 'result' } } };
  const first = beginSubmission(input, store);
  assert.equal(store.getItem('hg.customization.submissions.v1'), JSON.stringify([first]));
  assert.doesNotMatch(store.contents(), /Sort by code|private|held-out|csv|second|result/);
  const reordered = { ...input, fileTask: { ...input.fileTask, inputs: { 'b.csv': 'second', 'a.csv': 'private-file' } } };
  assert.deepEqual(beginSubmission(reordered, { ...store }), first);
  assert.equal(receipts(store).length, 1);
  assert.equal(receipts(tab()).length, 0);
});

test('manual regrade receipts survive reload, stay per run and case and use a new UUID on an explicit repeat', () => {
  const store = tab();
  const plan = { criteria: [{ kind: 'text' as const, id: 'secret', requirement: 'hidden', expected: 'criterion' }] };
  const first = beginRegrade('old', 3, ' Fix spacing ', plan, false, store);
  assert.equal(beginRegrade('old', 3, 'Fix spacing', plan, false, { ...store }), first);
  assert.match(first, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.doesNotMatch(store.contents(), /spacing|criterion|secret|hidden/);
  assert.deepEqual(pendingRegrades('new', 3, store), []);
  assert.deepEqual(pendingRegrades('old', 2, store), []);
  const repeat = beginRegrade('old', 3, 'Fix spacing', plan, true, store);
  assert.notEqual(repeat, first);
  assert.deepEqual(pendingRegrades('old', 3, store), [repeat, first]);
  completeRegrade('old', 3, first, store);
  assert.deepEqual(pendingRegrades('old', 3, store), [repeat]);
  completeRegrade('old', 3, repeat, store);
  assert.deepEqual(pendingRegrades('old', 3, store), []);
});

test('each changed request has its own ID, and explicit new work releases only the matching receipt', () => {
  const store = tab();
  const input = { goal: parent.goal, validation: parent.validation!, fileTask: trialFiles };
  const first = beginSubmission(input, store);
  const ids = new Set([first.id]);
  for (const change of [
    { goal: input.goal + ' ' },
    { validation: { ...input.validation, expected: 'changed answer' } },
    { fileTask: { ...trialFiles, inputs: { 'in.csv': 'changed' } } },
    { parentId: parent.id }, { harnessVersion: version },
  ]) ids.add(beginSubmission({ ...input, ...change }, store).id);
  assert.equal(ids.size, 6);
  assert.equal(beginSubmission(input, store).id, first.id);
  completeSubmission(first.id, store);
  assert.equal(receipts(store).length, 5);
  assert.equal(ids.has(beginSubmission(input, store).id), false);
  assert.throws(() => beginSubmission(input, { ...store, setItem() { throw new Error('quota'); } }), /quota/);
});

test('delayed reads and unrelated SSE snapshots cannot replace a newer result', () => {
  const progress: Run = { ...parent, stage: 'validating', updatedAt: 3 };
  const stale: Run = { ...parent, stage: 'planning', updatedAt: 2 };
  const done: Run = { ...progress, stage: 'ready' };
  assert.equal(newest(progress, stale), progress);
  assert.equal(newest(progress, { ...done, id: 'different', updatedAt: 7 }), progress);
  assert.equal(newest(progress, done), done);
  assert.equal(newest(done, progress), done);
});

test('same-tick SSE snapshots cannot roll back message progress or lose a follow-up link', () => {
  const message = { id: '1', runId: parent.id, text: 'why?', createdAt: 1, state: 'received' as const };
  const conversation = { revision: 1, messages: [message] };
  const first = { ...parent, conversation };
  const read = { ...parent, conversation: { revision: 1, messages: [{ ...message, state: 'read' as const }] } };
  const next = { ...first, conversation: { ...read.conversation, nextRunId: 'new' } };
  assert.equal(newest(first, parent), first);
  assert.equal(newest(first, read), read);
  assert.equal(newest(read, first), read);
  assert.equal(newest(next, read), next);
});

test('the queue clock excludes waiting time for new and resumed jobs', () => {
  const queued: Run = { ...parent, stage: 'queued' };
  assert.equal(elapsedTime(queued, 120000), 0);
  assert.equal(elapsedTime({ ...queued, elapsedMs: 2400 }, 120000), 2400);
  assert.equal(elapsedTime({ ...queued, elapsedMs: 2400, resumedAt: 119000 }, 120000), 3400);
});

test('queue time, total runtime and an optional deadline are separate after resume', () => {
  const waiting = { ...parent, stage: 'queued' as const, updatedAt: 1000, elapsedMs: 61000 };
  assert.deepEqual(runClock(waiting, 11000), { elapsed: 61, waiting: 10, remaining: undefined });
  const active = { ...waiting, stage: 'planning' as const, updatedAt: 11000, resumedAt: 11000 };
  assert.equal(runClock(active, 11500).remaining, undefined);
  const limited = { ...active, deadlineAt: 16000 };
  assert.deepEqual(runClock(limited, 12100), { elapsed: 62, waiting: undefined, remaining: 4 });
  assert.equal(runClock(limited, 17000).remaining, 0);
  assert.equal(runClock({ ...limited, stage: 'paused' }, 13000).remaining, undefined);
});

const { componentLabel, componentUsage, usageLabel, requiredHarness, harnessLimit, incompatibleWith, matchesComponent, deliveryConfigs } =
  await import(new URL('./componentTypes.ts', import.meta.url).href) as typeof import('./componentTypes');
const zh = (_en: string, text: string) => text;

test('catalog and registry distinguish six component types from import sources and handle older Skills', () => {
  const entry = { id: 'doc@1', name: 'doc', version: '1', description: 'Example', source: 'sample-repo', kind: 'github' };
  assert.equal(matchesComponent(entry, 'skill', '', zh), true);
  assert.equal(matchesComponent(entry, 'instruction', '', zh), false);
  const kinds = ['skill', 'instruction', 'reference', 'template', 'tool', 'mcp'] as const;
  assert.equal(new Set(kinds.map(kind => componentLabel(kind, zh))).size, kinds.length);
  for (const kind of kinds) {
    const row = { ...entry, component: { kind } };
    assert.equal(matchesComponent(row, kind, componentLabel(kind, zh), zh), true);
    assert.equal(matchesComponent(row, kind, kind.toUpperCase(), en), true);
    assert.equal(matchesComponent(row, '', 'sample-repo', en), true);
    assert.equal(matchesComponent(row, 'github', '', en), false);
  }
  const entryFile = { ...entry, component: { kind: 'template' as const, entry: 'assets/table.csv' } };
  assert.equal(matchesComponent(entryFile, 'template', 'table.csv', zh), true);
  assert.equal(matchesComponent(entryFile, 'reference', 'table.csv', zh), false);
});

test('portable MCP services support all targets and explicit runtime restrictions remain binding', () => {
  const service: Skill = { name: 'local', kind: 'mcp', entry: 'scripts/local.py', summary: '', markdown: '' };
  assert.equal(requiredHarness(service), undefined);
  assert.equal(harnessLimit(service, zh), undefined);
  const targets = [['codex', 'Codex'], ['pi', 'Pi'], ['opencode', 'OpenCode'], ['deepseek-harness', 'DeepSeek Harness']] as const;
  for (const [target, label] of targets) {
    assert.equal(incompatibleWith([service], target), undefined);
    const pinned = { ...service, runtime: { harness: target } };
    assert.equal(requiredHarness(pinned), target);
    assert.equal(harnessLimit(pinned, en), label + ' only');
    for (const [harness] of targets)
      assert.equal(incompatibleWith([service, pinned], harness), harness === target ? undefined : pinned);
  }
});

test('pruning follows only newly orphaned services and tools', () => {
  const service: Skill = { name: 'local', kind: 'mcp', entry: 'scripts/local.py', summary: '', markdown: '' };
  const source: Skill = { name: 'data', kind: 'reference', entry: 'references/a.csv', summary: '', markdown: '' };
  const consumer: Skill = { name: 'report', summary: '', markdown: '', requires: [{ name: 'local' }, { name: 'data' }] };
  const skills = [consumer, source, service];
  assert.deepEqual(unusedTools(skills, consumer.name), ['local']);
  assert.deepEqual(unusedTools([...skills, { ...consumer, name: 'other' }], consumer.name), []);
  assert.deepEqual(requiredBy(skills, service.name), [consumer.name]);
});

test('component evidence distinguishes loads, reads and calls and describes configs only for actual deliveries', () => {
  const mk = (kind: Skill['kind']): Skill => ({ name: kind ?? 'legacy', kind, markdown: '', summary: '' });
  assert.match(usageLabel(mk('instruction'), en), /loaded/);
  assert.match(usageLabel(mk('template'), en), /Template read/);
  assert.match(usageLabel(mk('reference'), en), /Reference read/);
  assert.match(usageLabel(mk('tool'), en), /instructions read/);
  assert.match(usageLabel(mk('mcp'), en), /MCP called/);
  assert.equal(usageLabel(undefined, en), 'Component used');
  assert.match(componentUsage('mcp', zh), /标准输入输出.*Bubblewrap.*Python 3/);
  assert.match(componentUsage('mcp', en), /stdio.*Bubblewrap.*Python 3/);
  for (const t of [zh, en]) assert.doesNotMatch(componentUsage('mcp', t), /仅支持|only|codex-mcp/);
  const delivery = { ...parent, skills: [mk('instruction'), mk('instruction'), mk('mcp')], downloadUrl: '/download' };
  assert.deepEqual(deliveryConfigs(delivery), ['AGENTS.md', 'codex-mcp.toml']);
  assert.deepEqual(deliveryConfigs({ ...delivery, harness: 'codex' }), ['AGENTS.md', 'codex-mcp.toml']);
  assert.deepEqual(deliveryConfigs({ ...delivery, harness: 'pi' }), ['AGENTS.md', 'pi-mcp.json']);
  assert.deepEqual(deliveryConfigs({ ...delivery, harness: 'opencode' }), ['AGENTS.md', 'opencode-mcp.json']);
  assert.deepEqual(deliveryConfigs({ ...delivery, harness: 'deepseek-harness' }), ['AGENTS.md', 'deepseek-mcp.yml']);
  assert.deepEqual(deliveryConfigs({ ...delivery, stage: 'unchanged' }), []);
  assert.deepEqual(deliveryConfigs({ ...delivery, downloadUrl: undefined }), []);
  assert.deepEqual(deliveryConfigs({ ...parent, skill: mk(undefined), downloadUrl: '/download' }), []);
});

test('everyday wording stays separate from trial, expected text and private checks, including revisions', () => {
  const dailyRequest = 'Prepare the report.\nUse the usual template.';
  const edit = { parent: { ...parent, dailyRequest }, clarify: true };
  const draft = initialInput(edit);
  assert.equal(draft.dailyRequest, dailyRequest);
  const request = startRequest(draft, edit, version, 'Answer');
  assert.equal(request.dailyRequest, dailyRequest);
  assert.equal(request.trial, parent.trial);
  assert.equal(request.expected, parent.expected);
  assert.deepEqual(request.validation, parent.validation);
  assert.ok(!Object.hasOwn(startRequest({ ...draft, dailyRequest: '  ' }, edit, version, 'Answer'), 'dailyRequest'));
  assert.ok(inheritedExpectations(draft, { ...draft, dailyRequest: 'changed' }).length);
  const trial = startRequest({ ...draft, dailyRequest: 'changed' }, { parent: edit.parent, reuseSkill: true }, version, 'Answer');
  assert.equal(trial.dailyRequest, dailyRequest);
  const contrast = startRequest({ ...draft, dailyRequest: 'changed' },
    { parent: edit.parent, reuseSkill: true, omitSkill: 'one' }, version, 'Answer');
  assert.equal(contrast.dailyRequest, dailyRequest);
});

test('delivery hints round-trip per task and do not turn identical material into an independent check', () => {
  const fileTask = { inputs: { 'parts.json': '[]' }, outputs: { 'result.json': '[]' }, actorView: 'daily' as const };
  const edit = { clarify: true, parent: { ...parent, validationPurpose: 'development' as const, fileTask,
    validation: { ...parent.validation!, fileTask: { ...fileTask, actorView: 'instructed' as const } } } };
  const draft = initialInput(edit);
  const request = startRequest(draft, edit, version, 'Reply');
  assert.equal(request.fileTask?.actorView, 'daily');
  assert.equal(request.validation?.fileTask?.actorView, 'instructed');
  assert.equal(checkIssue({ ...draft, checks: [{ ...draft.checks[0], prompt: draft.trial }] }), 'duplicate');
  const automatic = { ...draft, files: { ...draft.files!, actorView: undefined } };
  assert.ok(!Object.hasOwn(startRequest(automatic, edit, version, 'Reply').fileTask!, 'actorView'));
  assert.deepEqual(inheritedExpectations(draft, automatic).map(row => row.paths), [['result.json']]);
});

test('only an independent field review accepts a declared private deliverable without a reference', () => {
  const files = { inputs: [{ name: 'in.txt', content: 'hold-out' }],
    outputs: [{ name: 'report.txt', content: '', noReference: true as const }] };
  const check = { key: 0, prompt: 'prepare', files, expected: '', scoring: '', exact: false, reuseScoring: false };
  const draft = { ...initialInput({}), policy: 'independent' as const, trial: 'public', checks: [check] };
  assert.equal(checkIssue(draft), 'incomplete');
  assert.equal(checkIssue(draft, undefined, undefined, true), undefined);
  assert.equal(checkIssue({ ...draft, policy: 'specified' }, undefined, undefined, true), 'incomplete');
  assert.equal(checkIssue({ ...draft, checks: [{ ...check, files: { ...files, outputs: [] } }] }, undefined, undefined, true), 'incomplete');
  const request = startRequest(draft, {}, version, '');
  assert.deepEqual(request.validation?.fileTask, { inputs: { 'in.txt': 'hold-out' }, outputs: {}, deliverables: ['report.txt'] });
});

test('retained checks default to user_only purpose and transmit explicit development selection and deliveryReview', () => {
  const edit = { parent, clarify: true };
  const draft = initialInput(edit);
  assert.equal(draft.validationPurpose, 'user_only');
  assert.equal(startRequest(draft, edit, version, 'Reply').validationPurpose, 'user_only');
  assert.equal(
    startRequest({
      ...draft,
      validationPurpose: 'development',
      checks: draft.checks.map(c => ({ ...c, purpose: 'development' as const })),
      deliveryReview: true,
    }, edit, version, 'Reply').deliveryReview,
    true,
  );
  assert.equal(
    startRequest({
      ...draft,
      validationPurpose: 'development',
      checks: draft.checks.map(c => ({ ...c, purpose: 'development' as const })),
    }, edit, version, 'Reply').validationPurpose,
    'development',
  );
});

test('mixed check purposes emit materialGroups and allow user_only checks to repeat the trial input', () => {
  const draft = {
    ...initialInput({}),
    goal: 'Handle orders',
    trial: 'Order 001',
    expected: 'OK',
    checks: [
      { key: 0, prompt: 'Order 002', expected: 'DEV', exact: true, files: undefined, scoring: '', reuseScoring: false, purpose: 'development' as const },
      { key: 1, prompt: 'Order 001', expected: 'USER', exact: true, files: undefined, scoring: '', reuseScoring: false, purpose: 'user_only' as const },
    ],
  };
  assert.equal(checkIssue(draft), undefined);
  const req = startRequest(draft, {}, version, '');
  assert.equal(req.validation, undefined);
  assert.equal(req.additionalValidations, undefined);
  assert.equal(req.materialGroups?.length, 2);
  assert.deepEqual(req.materialGroups?.map(g => [g.purpose, g.cases?.map(c => c.prompt)]), [
    ['development', ['Order 002']],
    ['user_only', ['Order 001']],
  ]);
  // Two identical user_only checks are still rejected as duplicates within the user_only group.
  assert.equal(checkIssue({
    ...draft,
    checks: [...draft.checks, { ...draft.checks[1], key: 2 }],
  }), 'duplicate');
  // A development check repeating the trial is rejected as duplicate.
  assert.equal(checkIssue({
    ...draft,
    checks: [{ ...draft.checks[0], prompt: draft.trial }],
  }), 'duplicate');
});

test('goalAllowOutboundSearch defaults to false, honors explicit opt-in, and carries forward on continuation', () => {
  const fresh = { ...initialInput({}), goal: 'Search plugins for lint', goalAllowOutboundSearch: true };
  assert.equal(startRequest(fresh, {}, version, 'Reply').goalAllowOutboundSearch, true);
  const continued = initialInput({ parent: { ...parent, goalAllowOutboundSearch: true } });
  assert.equal(continued.goalAllowOutboundSearch, true);
  assert.equal(startRequest(continued, { parent: { ...parent, goalAllowOutboundSearch: true } }, version, 'Reply').goalAllowOutboundSearch, true);
  assert.equal(
    startRequest({ ...continued, goalAllowOutboundSearch: false }, { parent: { ...parent, goalAllowOutboundSearch: true } }, version, 'Reply').goalAllowOutboundSearch,
    false,
  );
});
