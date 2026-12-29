import { editCases } from './commission.fixture.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { Run, Skill, Status, TaskService } from '../../../../../customization/contract';
import { thinkingIssue } from './modelThinking.ts';

const { initialInput, selectFailure, startRequest, fixedTrialOnly, changeTrial, checkIssue, inheritedExpectations, harnessOptions, baselines, requiredBy,
  unusedTools, updateTask } =
  await import(new URL('./customizationInput.ts', import.meta.url).href) as typeof import('./customizationInput');

const version = 'test-codex';
const en = (text: string) => text;
const parent: Run = {
  id: 'prior', title: 'Fixture', goal: 'Sort by code', stage: 'ready', mode: 'offline',
  createdAt: 1, updatedAt: 1, harnessVersion: version, planner: 'fake', actor: 'fake', activities: [],
  reference: 'A,1\nB,2', trialId: 'input-9', trial: 'B A', expected: 'A B', exact: true,
};
const extra = { prompt: 'sample-42', expected: 'expected-23', exact: true };

test('installed samples follow public IDs across reordering and are not recommissioned on a continuation', () => {
  const edit = editCases({ ...parent, installationTrials: [
    { caseId: parent.trialId, samples: 2 }, { caseId: 'supplement', samples: 3 },
  ] }, [{ id: 'other', prompt: 'one' }, { id: 'supplement', prompt: 'two' }]);
  const draft = initialInput(edit);
  draft.checks.reverse();
  assert.deepEqual(startRequest(draft, edit, version).installationTrials, [{ samples: 2 }, { caseId: 'supplement', samples: 3 }]);
  const continuation = { ...edit, clarify: false };
  assert.equal(startRequest(initialInput(continuation), continuation, version).installationTrials, undefined);
});

test('a failed delivery seeds an editable draft with its optional examples and an independent baseline choice', () => {
  const { parent: failed } = editCases({
    ...parent, stage: 'failed', phase: 'packaging', delivery: { status: 'failed' },
    skills: [{ name: 'sort', summary: 'Sort input', markdown: 'Sort.' }],
    trialMandatory: false, deliveryReview: true, installationTrials: [{ caseId: parent.trialId, samples: 2 }],
  }, [extra]);
  failed.materialGroups![0].mandatory = false;
  const edit = { parent: failed, reuseDraft: true };
  const draft = initialInput(edit);
  assert.equal(draft.trial, parent.trial);
  assert.equal(draft.trialMandatory, false);
  assert.equal(draft.checks[0].prompt, extra.prompt);
  assert.equal(draft.checks[0].mandatory, false);
  assert.equal(draft.goal, parent.goal);
  assert.equal(draft.deliveryReview, false);
  assert.equal(draft.fixedInstallationScope, false);
  assert.deepEqual(startRequest(draft, edit, version), { parentId: failed.id, reuseDraft: true });
  assert.deepEqual(startRequest({ ...draft, goal: 'Keep duplicates', baselineId: null, checks: [] }, edit, version), {
    parentId: failed.id, reuseDraft: true, goal: 'Keep duplicates', goalAllowOutboundSearch: false, baselineId: null,
    materialGroups: [{ id: failed.materialGroups![0].id, purpose: 'development', cases: [] }],
  });
  assert.deepEqual(baselines([failed], failed, 'codex', version), []);
});

test('internal trial scope requires a separate choice and cannot be widened by a continuation', () => {
  const input = { ...initialInput({}), goal: 'Analyze the task', policy: 'trial' as const };
  assert.equal(input.trialOnly, false);
  assert.equal(startRequest(input, {}, version).trialOnly, undefined);
  assert.equal(startRequest({ ...input, trialOnly: true, policy: 'independent' }, {}, version).trialOnly, true);
  const edit = { parent: { ...parent, trialOnly: true } };
  const next = initialInput(edit);
  assert.equal(next.trialOnly, true);
  assert.deepEqual(startRequest({ ...next, trialOnly: false }, edit, version), { parentId: parent.id });
});

test('automatic, bare and pinned baselines stay distinct for both continuation and confirmation', () => {
  const selected = { id: 'active', bare: false, harness: 'codex' as const, harnessVersion: version };
  for (const clarify of [true, false]) for (const bare of [true, false]) {
    const edit = { parent: { ...parent, projectSelection: { ...selected, bare }, baselineId: 'historical' }, clarify };
    const input = initialInput(edit);
    assert.deepEqual(startRequest(input, edit, version), { parentId: parent.id });
    for (const baselineId of ['historical', selected.id, null])
      assert.deepEqual(startRequest({ ...input, baselineId }, edit, version), { parentId: parent.id, baselineId });
    assert.equal(Object.hasOwn(startRequest(input, edit, 'different'), 'baselineId'), false);
  }
});

test('a run checks its actual harness and only component comparisons require the recorded thinking levels', () => {
  const config: Status = {
    harnesses: [], mode: 'live', available: true, example: { goal: '', trial: '' },
    actor: 'mimo-v2.6-flash', actorThinkingLevel: 'on', planner: 'gpt-6.2-sol', plannerThinkingLevel: 'max',
  };
  const replay: Run = { ...parent, planner: config.planner, actor: config.actor, actorThinkingLevel: 'on', plannerThinkingLevel: 'max' };
  assert.match(thinkingIssue(config, 'codex', en) ?? '', /Codex/);
  assert.equal(thinkingIssue(config, 'pi', en), undefined);
  assert.equal(thinkingIssue(config, 'opencode', en), undefined);
  const dedicated = { ...config, grader: 'examiner', graderThinkingLevel: 'medium' as const };
  const scored = { ...replay, grader: 'examiner', graderThinkingLevel: 'medium' as const };
  assert.equal(thinkingIssue(dedicated, 'pi', en, scored), undefined);
  assert.match(thinkingIssue(dedicated, 'pi', en, replay) ?? '', /customization model for grading/);
  assert.match(thinkingIssue(config, 'pi', en, scored) ?? '', /separate grading model examiner/);
  assert.match(thinkingIssue({ ...dedicated, graderThinkingLevel: 'high' }, 'pi', en, scored) ?? '', /grading model.*Medium/);
  assert.match(thinkingIssue({ ...config, actorThinkingLevel: 'xhigh' }, 'opencode', en) ?? '', /OpenCode/);
  assert.equal(thinkingIssue(config, 'pi', en, replay), undefined);
  assert.match(thinkingIssue({ ...config, planner: 'new-planner' }, 'pi', en, replay) ?? '', /original customization model/);
  assert.match(thinkingIssue({ ...config, actorThinkingLevel: 'off' }, 'pi', en, replay) ?? '', /answer model.*On/);
  assert.match(thinkingIssue({ ...config, plannerThinkingLevel: 'high' }, 'pi', en, replay) ?? '', /customization model.*Maximum/);
  assert.match(thinkingIssue(config, 'pi', en, { ...replay, actorThinkingLevel: undefined }) ?? '', /not recorded/);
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
  const previous: Run = { ...parent, planner: config.planner, actor: config.actor, harness: id, harnessVersion: 'v1', actorWireApi: 'openai-completions',
    actorThinkingLevel: 'on', plannerThinkingLevel: 'default' };
  assert.equal(thinkingIssue(config, id, en, previous), undefined);
  assert.match(thinkingIssue(config, id, en, { ...previous, actorWireApi: undefined }) ?? '', /protocol was not recorded/);
  const edit = { parent: previous };
  const input = initialInput(edit);
  const changed = startRequest(input, edit, 'v2', id, 'openai-responses');
  assert.equal(changed.harnessVersion, 'v2');
  assert.equal(changed.actorWireApi, 'openai-responses');
  assert.equal(startRequest(input, edit, 'v2').actorWireApi, undefined);
  assert.equal(startRequest(input, edit, 'pi-version', 'pi').actorWireApi, undefined);
  const contrast = startRequest(input, { ...edit, reuseSkill: true, omitSkill: 'tool' }, 'v2', id, 'openai-responses');
  assert.deepEqual(contrast, { parentId: previous.id, reuseSkill: true, variant: { remove: ['tool'] } });
});

test('minimal request contains no implicit test, verdict, reference or additional case', () => {
  const input = { ...initialInput({}), goal: parent.goal };
  assert.deepEqual(startRequest(input, {}, version), {
    goal: input.goal,
    goalAllowOutboundSearch: false,
    harnessVersion: version,
    policy: 'independent',
  });
});

test('clarification sends the original answer as a message, without copying questions or re-authorizing materials', () => {
  const edit = editCases({ ...parent, stage: 'waiting', question: 'Sort in which order?' }, [extra]);
  const reply = ' Ascending.\n\nMy answer\nAscending. ';
  const draft = { ...initialInput(edit), reply };
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id, answer: reply });
  assert.deepEqual(startRequest({ ...draft, reference: '', deliveryReview: true }, edit, version), {
    parentId: parent.id, answer: reply, reference: '', deliveryReview: true,
  });
});

test('reusing a version keeps the reference and drops a stale answer when the task changes', () => {
  const edit = { parent, reuseSkill: true };
  const original = initialInput(edit);
  const next = { ...original, ...changeTrial(original, original, 'C B') };
  assert.deepEqual(startRequest(next, edit, version), {
    parentId: parent.id, trialId: parent.trialId, trial: 'C B', reuseSkill: true,
  });
  const user = { ...next, expected: 'B C\n', exact: true };
  assert.equal(startRequest(user, edit, version).expected, 'B C\n');
});

test('single removal leaves the stored grading rules alone, including an omitted exact flag', () => {
  for (const exact of [true, false, undefined]) {
    const edit = { parent: { ...parent, exact }, reuseSkill: true, omitSkill: 'one' };
    const request = startRequest(initialInput(edit), edit, version);
    assert.deepEqual(request, {
      parentId: parent.id, reuseSkill: true, variant: { remove: ['one'] },
    });
  }
});

test('retrying a failed or cancelled comparison replays the original full set and the same changes', () => {
  for (const stage of ['failed', 'cancelled'] as const) {
    for (const changes of [
      { variant: { remove: ['one'], pruneUnusedTools: true } },
      { variant: { remove: ['one'], replace: [{ name: 'two', catalogId: 'cat/two@1' }], pruneUnusedTools: true } },
    ]) {
      const interrupted: Run = {
        ...parent, ...changes, id: 'interrupted', parentId: 'full', stage, harness: 'pi', fileTask: trialFiles,
      };
      const edit = { parent: interrupted, reuseSkill: true };
      const draft = { ...initialInput(edit), trial: 'another trial', baselineId: 'other' };
      assert.deepEqual(startRequest(draft, edit, 'other-version', 'codex'), {
        ...changes, parentId: 'full', reuseSkill: true,
      });
      for (const followUp of [
        { parent: interrupted, reuseSkill: false },
        { parent: { ...interrupted, stage: 'ready' as const }, reuseSkill: true },
      ]) {
        const request = startRequest(draft, followUp, 'new-version');
        assert.equal(request.parentId, interrupted.id);
        assert.equal(request.trial, 'another trial');
        assert.ok(!request.variant && !request.omitSkill);
      }
    }
  }
});

test('group edits preserve case IDs after reorder, explicit resubmission and removal', () => {
  const edit = editCases(parent, [
    { id: 'id/2', prompt: 'sample-2', expected: 'Either form', exact: false },
    { id: 'id/3', prompt: 'sample-3', expected: '0003\n', exact: true },
  ]);
  const draft = initialInput(edit);
  draft.checks.reverse();
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id });
  draft.checks[0].resubmit = true;
  const resubmitted = startRequest(draft, edit, version).materialGroups![0];
  assert.deepEqual(resubmitted.cases?.map(item => item.id), ['id/3', 'id/2']);
  draft.checks.pop();
  assert.deepEqual(startRequest(draft, edit, version).materialGroups, [{
    id: 'cases/原组', purpose: 'development', cases: [{ id: 'id/3', prompt: 'sample-3', expected: '0003\n', exact: true }],
  }]);
  draft.checks = [];
  assert.deepEqual(startRequest(draft, edit, version).materialGroups, [{ id: 'cases/原组', purpose: 'development', cases: [] }]);
});

test('rejects empty rows and exact repeats of the trial or another required case', () => {
  const draft = initialInput(editCases(parent, [extra]));
  const check = draft.checks[0];
  assert.equal(checkIssue({ ...draft, policy: 'specified', checks: [check, { ...check, prompt: 'other', expected: ' ', exact: false }] }), 'incomplete');
  assert.equal(checkIssue({ ...draft, checks: [{ ...check, prompt: ' \t\n ' }] }), 'incomplete');
  assert.equal(checkIssue({ ...draft, checks: [{ ...check, prompt: draft.trial }] }), 'duplicate');
  assert.equal(checkIssue({ ...draft, checks: [check, { ...check, expected: 'other', exact: false }] }), 'duplicate');
});

test('the complete prompt stays byte-for-byte intact in trial and validation inputs', () => {
  const edit = editCases(parent, [extra]);
  const draft = initialInput(edit);
  const prompts = ['  sample-42  ', 'Ｂ A', 'B  A', 'B\nA', 'B\r\nA', 'B\tA', 'B A.', 'B A。', 'B A ', ' B A',
    'b A', 'e\u0301', 'é', '{"a":1,"b":2}', '{"b":2,"a":1}'];
  const checks = [draft.checks[0], ...prompts.map((prompt, i) => ({ ...draft.checks[0], key: i + 1, id: undefined, groupId: undefined, prompt }))];
  assert.equal(checkIssue({ ...draft, checks }), undefined);
  const request = startRequest({ ...draft, checks }, edit, version);
  assert.equal(request.trial, undefined);
  assert.deepEqual(request.materialGroups?.map(group => group.cases![0].prompt), prompts);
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
  assert.equal(startRequest(input, edit, '2.0').harness, undefined);
  assert.equal(startRequest(input, edit, version, 'codex').harness, 'codex');
  const next = startRequest(input, edit, '2.5.0', opencode.id);
  assert.equal(next.harness, 'opencode');
  assert.equal(next.harnessVersion, '2.5.0');
  assert.deepEqual(baselines([{ ...parent, harness: 'pi' }, { ...parent, harness: 'opencode' }],
    parent, 'opencode', version), [{ ...parent, harness: 'opencode' }]);
});

const trialFiles = {
  inputs: { 'data/events.csv': 'code,year\r\nA,2024\r\n', 'order.txt': 'asc' },
  outputs: { 'counts.json': '{"A":1}\n', 'codes.txt': 'A\n' },
};
const extraFiles = {
  inputs: { 'data/events.csv': 'code,year\r\nprivate,2025\r\n', 'order.txt': 'asc' },
  outputs: { 'counts.json': '{"private":1}\n', 'codes.txt': 'private\n' },
};

test('editing preserves open collection without a filename and explicitly fixed daily tasks', () => {
  for (const fileTask of [
    { inputs: {}, outputs: {}, outputMode: 'open' as const },
    { ...trialFiles, actorView: 'daily' as const, outputMode: 'fixed' as const },
  ]) {
    const edit = editCases({ ...parent, fileTask }, [extra]);
    const input = initialInput(edit);
    assert.equal(checkIssue(input), undefined);
    const files = updateTask(input.files, {});
    assert.equal(files?.outputMode, fileTask.outputMode);
    const submitted = startRequest({ ...input, files, resubmitTrial: true }, edit, version);
    assert.deepEqual(submitted.fileTask, { ...fileTask, reply: 'required' });
  }
});

test('file tasks preserve names and line endings and keep extra case files separate from the main task', () => {
  const prior = { ...parent, fileTask: trialFiles };
  const edit = editCases(prior, [{ prompt: parent.trial!, expected: '', fileTask: extraFiles }]);
  const input = initialInput(edit);
  assert.equal(checkIssue(input), undefined);
  const { materialGroups, ...rest } = startRequest({
    ...input, resubmitTrial: true, exact: false, checks: input.checks.map(row => ({ ...row, resubmit: true })),
  }, edit, '1.0', 'pi');
  assert.deepEqual(materialGroups![0].cases![0].fileTask, extraFiles);
  assert.deepEqual(rest.fileTask, { ...trialFiles, reply: 'required' });
  assert.equal(rest.harness, 'pi');
  assert.equal(rest.harnessVersion, '1.0');
  assert.equal(rest.expected, parent.expected);
  assert.equal(rest.exact, false);
  assert.doesNotMatch(JSON.stringify(rest), /private/);
  const omit = { parent: prior, omitSkill: 'sample', reuseSkill: true };
  const replay = startRequest(initialInput(omit), omit, version);
  assert.equal(replay.fileTask, undefined);
  assert.ok(!('materialGroups' in replay));
});

const draftService: TaskService = { initial: 'draft', routes: [
  { method: 'GET', path: '/draft', response: '会议\r\n', expect: 'required' },
  { method: 'POST', path: '/publish', response: '', from: 'draft', to: 'published', expect: 'forbidden' },
] };

test('service tasks preserve files, text, extra cases and state transitions during editing and submission', () => {
  const fileTask = { inputs: {}, outputs: {}, service: draftService };
  const extraTask = { ...extraFiles, service: { routes: [{ ...draftService.routes[0], response: 'private reply' }] } };
  const validation = { prompt: 'Private prompt', expected: '', fileTask: extraTask };
  const other = { prompt: 'Other prompt', expected: '', fileTask };
  const edit = editCases({ ...parent, fileTask }, [validation, other]);
  const draft = initialInput(edit);
  assert.equal(checkIssue(draft), undefined);
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id });
  draft.checks[0].files!.service!.routes[0].path = '/report';
  const { materialGroups, ...submitted } = startRequest(draft, edit, version);
  assert.equal(materialGroups![0].cases![0].fileTask?.service?.routes[0].path, '/report');
  assert.deepEqual(materialGroups![0].cases![1].fileTask, fileTask);
  assert.doesNotMatch(JSON.stringify(submitted), /private/i);
  assert.equal(extraTask.service.routes[0].path, '/draft');
  assert.deepEqual(startRequest({ ...draft, policy: 'trial' }, edit, version).materialGroups, materialGroups);
});

test('operation checks alone support specified checks, and case identity ignores route order and grading rules', () => {
  const files = { inputs: [], outputs: [], service: draftService };
  const draft = { ...initialInput({}), trial: 'Read', policy: 'specified' as const, files };
  assert.equal(checkIssue(draft), undefined);
  const routes = draftService.routes.map(row => ({ ...row, expect: undefined })).reverse();
  const other = { ...files, service: { ...draftService, routes } };
  assert.equal(checkIssue({ ...draft, files: other }), 'specified');
  const check = { key: 1, prompt: draft.trial, files: other, expected: 'time', exact: false, scoring: '', reuseScoring: false };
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
  assert.deepEqual(startRequest(draft, {}, version).fileTask?.service, service);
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
  const request = startRequest(draft, {}, version);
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

test('required cases distinguish environments and check availability even for trial-only requests', () => {
  const fileTask = { environment: 'public-env', inputs: {}, outputs: {} };
  const validation = { prompt: parent.trial!, expected: '', fileTask: { ...fileTask, environment: 'sample-env' } };
  const edit = editCases({ ...parent, fileTask }, [validation]);
  const draft = initialInput(edit);
  assert.equal(checkIssue(draft), undefined);
  const environments = [{ id: 'public-env', title: 'Public', description: '', components: [] }];
  assert.equal(checkIssue(draft, undefined, environments), 'environment');
  assert.equal(startRequest(draft, edit, version).materialGroups, undefined);
  draft.policy = 'trial';
  assert.equal(checkIssue(draft, undefined, environments), 'environment');
  draft.checks[0].files!.environment = fileTask.environment;
  draft.checks[0].expected = 'ok';
  assert.equal(checkIssue({ ...draft, policy: 'specified' }), 'duplicate');
});

test('file, service and environment controls preserve each other when combined or removed', () => {
  const fileTask = { ...trialFiles, service: draftService, environment: 'workspace', reply: 'optional' as const };
  const draft = initialInput({ parent: { ...parent, fileTask } });
  assert.deepEqual(startRequest(draft, {}, version).fileTask, fileTask);
  const files = updateTask(draft.files, { inputs: [], outputs: [] });
  assert.deepEqual(startRequest({ ...draft, files }, {}, version).fileTask, { ...fileTask, inputs: {}, outputs: {} });
  const alone = updateTask(files, { service: undefined });
  assert.equal(alone?.environment, 'workspace');
  assert.equal(alone?.reply, 'optional');
  const remaining = updateTask(draft.files, { environment: undefined });
  assert.equal(remaining?.environment, undefined);
  assert.deepEqual(remaining?.service, draftService);
  assert.deepEqual(remaining?.outputs, draft.files!.outputs);
});

test('duplicate detection ignores output changes and input order but allows different file contents', () => {
  const draft = initialInput(editCases({ ...parent, fileTask: trialFiles }, [{ prompt: parent.trial!, expected: '', fileTask: extraFiles }]));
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
  assert.deepEqual(startRequest({ ...input, exact: false }, edit, version), { parentId: parent.id, expected: parent.expected, exact: false });
  assert.deepEqual(startRequest({ ...input, expected: '', exact: false }, edit, version), { parentId: parent.id, expected: '', fileTask });
  const paths = { ...fileTask, deliverables: ['empty.txt', 'result.pdf'], reply: 'forbidden' as const,
    outputs: { 'empty.txt': '' }, encodings: { 'result.pdf': 'base64' as const } };
  const request = { parent: { ...parent, fileTask: paths, expected: undefined, exact: undefined, policy: 'specified' as const } };
  const draft = initialInput(request);
  assert.equal(draft.files?.outputs[0].noReference, undefined);
  assert.equal(draft.files?.outputs[1].noReference, true);
  assert.equal(checkIssue(draft), undefined);
  assert.deepEqual(startRequest(draft, {}, version).fileTask, paths);
  assert.equal(checkIssue({ ...draft, expected: 'text' }), 'reply');
  draft.files!.outputs[0].noReference = true;
  assert.equal(checkIssue(draft), 'specified');
  assert.equal(checkIssue({ ...draft, policy: 'trial' }), undefined);
  assert.equal(checkIssue({ ...draft, policy: 'independent' }), 'binaryBasis');
  const extraInput = { ...draft, files: undefined, policy: 'independent' as const, checks: [{
    key: 0, mandatory: true, prompt: 'another', files: draft.files, scoring: '', reuseScoring: false, expected: '', exact: false,
  }] };
  assert.equal(checkIssue(extraInput), 'binaryBasis');
  extraInput.checks[0].files = { ...draft.files!, reply: 'required' };
  extraInput.checks[0].expected = 'answer';
  assert.equal(checkIssue(extraInput), undefined);
  assert.equal(startRequest(extraInput, request, version).materialGroups?.[0].cases?.[0].expected, 'answer');
});

test('changing requirements, materials, clarifications or task inputs requires reviewing retained expectations', () => {
  const edit = editCases({ ...parent, fileTask: trialFiles, hasScoring: true }, [extra]);
  const draft = initialInput(edit);
  assert.deepEqual(inheritedExpectations(draft, draft), []);
  const affected = [
    { check: undefined, text: true, scoring: true, paths: ['counts.json', 'codes.txt'] },
    { check: 1, text: true, scoring: false, paths: [] },
  ];
  for (const change of [{ goal: 'Descending' }, { reference: '' }, { reply: 'New rule' }])
    assert.deepEqual(inheritedExpectations(draft, { ...draft, ...change }), affected);
  assert.deepEqual(inheritedExpectations(draft, { ...draft, goal: 'Descending', policy: 'trial' }), affected);
  const files = { ...draft.files!, inputs: [{ name: 'data/events.csv', content: 'new' }] };
  assert.deepEqual(inheritedExpectations(draft, { ...draft, files }), affected.slice(0, 1));
  const trial = { ...draft, ...changeTrial(draft, draft, 'new task') };
  assert.deepEqual(inheritedExpectations(draft, trial), [{ ...affected[0], text: false, scoring: false }]);
  const changed = { ...draft.checks[0], prompt: 'updated' };
  assert.deepEqual(inheritedExpectations(draft, { ...draft, checks: [changed] }), affected.slice(1));
  assert.deepEqual(inheritedExpectations(draft, { ...draft, checks: [{ ...changed, expected: 'changed' }] }), []);
});

test('a pending criteria review rechecks retained answers without appending the service question to the goal', () => {
  const edit = editCases({ ...parent, stage: 'waiting', replyMode: 'revision', question: 'Check saved answers',
    conversation: { revision: 2, messages: [{
      id: '1', runId: 'old', text: 'Descending', createdAt: 0, state: 'applied' as const, revision: 2, requestedRevisionIn: 'old',
    }] } }, [extra]);
  const draft = initialInput(edit);
  assert.equal(inheritedExpectations(draft, draft, true).length, 2);
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id });
  edit.parent.replyMode = 'message';
  assert.deepEqual(startRequest({ ...draft, reply: 'Answer' }, edit, version), { parentId: parent.id, answer: 'Answer' });
});

test('file identity uses exact paths and original bytes, including across text and binary modes', () => {
  const inputs = { 'data/events.json': '{"a":1,"b":2}', 'order.txt': '\uFEFF升序\r\n' };
  const task = { ...trialFiles, inputs };
  const draft = initialInput(editCases({ ...parent, fileTask: task }, [{ prompt: parent.trial!, expected: '', fileTask: task }]));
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
  assert.equal(startRequest(draft, {}, version).fileTask?.inputs['order.txt'], binary.content);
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

test('evaluation policies retain unchanged cases by ID and validate the requested evidence', () => {
  const edit = editCases(parent, [extra]);
  const draft = initialInput(edit);
  draft.policy = 'trial';
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id, policy: 'trial' });
  assert.equal(checkIssue({ ...draft, checks: [{ ...draft.checks[0], expected: '', exact: false }] }), undefined);
  draft.policy = 'specified';
  assert.equal(checkIssue({ ...draft, checks: [], expected: '', exact: false }), 'specified');
  assert.equal(checkIssue({ ...draft, checks: [] }), undefined);
  assert.equal(checkIssue({ ...draft, expected: '', exact: false }), 'specified');
  assert.equal(checkIssue({ ...draft, trial: '', expected: '', exact: false }), undefined);
  assert.equal(startRequest(draft, edit, version).materialGroups, undefined);
  draft.policy = 'repair';
  assert.equal(checkIssue({ ...draft, trial: '' }), 'repair');
  assert.equal(checkIssue(draft), undefined);
  assert.equal(startRequest(draft, { parent }, version).policy, 'repair');
});

test('baseline is limited to compatible project deliveries and excluded for removal tests', () => {
  const selected = { ...parent, id: 'current', active: true, projectId: parent.id };
  const choices = baselines([parent, selected, { ...selected, projectId: 'elsewhere' },
    { ...selected, harness: 'pi' }, { ...selected, harnessVersion: 'other' },
    { ...selected, stage: 'unchanged' }], parent, 'codex', version);
  assert.deepEqual(choices.map(row => row.id), ['current', parent.id]);
  const draft = { ...initialInput({ parent }), baselineId: selected.id, pruneUnusedTools: true };
  const request = startRequest(draft, { parent }, version);
  assert.equal(request.baselineId, selected.id);
  assert.equal(request.pruneUnusedTools, undefined);
  const omit = startRequest(draft, { parent, reuseSkill: true, omitSkill: 'item' }, version);
  assert.equal(omit.baselineId, undefined);
  assert.equal(omit.variant?.pruneUnusedTools, true);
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

const { beginSubmission, completeSubmission, receipts } =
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
  const input = { goal: parent.goal, materialGroups: [{ purpose: 'development' as const, cases: [extra] }], parentId: parent.id,
    fileTask: { inputs: { 'a.csv': 'private-file', 'b.csv': 'second' }, outputs: { 'c.csv': 'result' } } };
  const first = beginSubmission(input, store);
  assert.equal(store.getItem('hg.customization.submissions.v1'), JSON.stringify([first]));
  assert.doesNotMatch(store.contents(), /Sort by code|private|sample-42|expected-23|csv|second|result/);
  const reordered = { ...input, fileTask: { ...input.fileTask, inputs: { 'b.csv': 'second', 'a.csv': 'private-file' } } };
  assert.deepEqual(beginSubmission(reordered, { ...store }), first);
  assert.equal(receipts(store).length, 1);
  assert.equal(receipts(tab()).length, 0);
});

test('each changed request has its own ID, and explicit new work releases only the matching receipt', () => {
  const store = tab();
  const input = { goal: parent.goal, materialGroups: [{ purpose: 'development' as const, cases: [extra] }], fileTask: trialFiles };
  const first = beginSubmission(input, store);
  const ids = new Set([first.id]);
  for (const change of [
    { goal: input.goal + ' ' },
    { materialGroups: [{ purpose: 'development' as const, cases: [{ ...extra, expected: 'changed answer' }] }] },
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
  assert.equal(elapsedTime({ ...queued, stage: 'validating', elapsedMs: 2400 }, 120000), 2400);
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
  assert.match(usageLabel(mk('mcp'), en), /MCP instructions read/);
  assert.equal(usageLabel(undefined, en), 'Component material read');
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

test('everyday wording can be revised or cleared independently of inherited trials and other materials', () => {
  const dailyRequest = 'Prepare the report.\nUse the usual template.';
  const edit = editCases({ ...parent, dailyRequest }, [extra]);
  const draft = initialInput(edit);
  assert.equal(draft.dailyRequest, dailyRequest);
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id });
  for (const value of ['', 'revised'])
    assert.deepEqual(startRequest({ ...draft, dailyRequest: value }, edit, version), { parentId: parent.id, dailyRequest: value });
  assert.ok(inheritedExpectations(draft, { ...draft, dailyRequest: 'changed' }).length);
});

test('delivery hints round-trip per task and do not turn identical material into an independent check', () => {
  const fileTask = { inputs: { 'parts.json': '[]' }, outputs: { 'result.json': '[]' }, actorView: 'daily' as const };
  const edit = editCases({ ...parent, fileTask }, [{ ...extra, fileTask: { ...fileTask, actorView: 'instructed' } }]);
  const draft = initialInput(edit);
  const request = startRequest({ ...draft, resubmitTrial: true, exact: false, checks: draft.checks.map(c => ({ ...c, resubmit: true })) }, edit, version);
  assert.equal(request.fileTask?.actorView, 'daily');
  assert.equal(request.materialGroups?.[0].cases?.[0].fileTask?.actorView, 'instructed');
  assert.equal(checkIssue({ ...draft, checks: [{ ...draft.checks[0], prompt: draft.trial }] }), 'duplicate');
  const automatic = { ...draft, files: { ...draft.files!, actorView: undefined } };
  assert.ok(!Object.hasOwn(startRequest(automatic, edit, version).fileTask!, 'actorView'));
  assert.deepEqual(inheritedExpectations(draft, automatic).map(row => row.paths), [['result.json']]);
});

test('only independent and repair development tasks can leave criteria to the author, and binary files need a basis', () => {
  const check = { key: 0, prompt: 'Fixed input', files: undefined, expected: '', scoring: '', exact: false,
    reuseScoring: false };
  const binary = { inputs: [{ name: 'raw', encoding: 'base64' as const, content: 'AA==' }], outputs: [] };
  for (const policy of ['independent', 'repair'] as const) {
    const draft = { ...initialInput({}), policy, trial: 'Public', checks: [check] };
    assert.equal(checkIssue(draft), undefined);
    const request = startRequest(draft, {}, version);
    assert.deepEqual(request.materialGroups, [{ purpose: 'development', cases: [{ prompt: check.prompt }] }]);
    assert.equal(checkIssue({ ...draft, files: binary }), 'binaryBasis');
    assert.equal(checkIssue({ ...draft, checks: [{ ...check, files: binary }] }), undefined);
    assert.equal(checkIssue({ ...draft, checks: [{ ...check, files: binary, mandatory: true }] }), 'binaryBasis');
    assert.equal(checkIssue({ ...draft, files: binary, expected: 'Read zero' }), undefined);
    assert.equal(checkIssue({ ...draft, files: binary, policy: 'trial' }), undefined);
    assert.equal(checkIssue({ ...draft, expected: 'Good', policy: 'specified' }), 'incomplete');
  }
});

test('specified checks require grading evidence, explicit inventory scope round-trips', () => {
  const files = { inputs: [{ name: 'in.txt', content: 'hold-out' }],
    outputs: [{ name: 'report.txt', content: '', noReference: true as const }] };
  const check = { key: 0, prompt: 'prepare', files, expected: '', scoring: '', exact: false, reuseScoring: false };
  const draft = { ...initialInput({}), policy: 'independent' as const, trial: 'public', checks: [check] };
  assert.equal(checkIssue(draft), undefined);
  assert.equal(checkIssue({ ...draft, trial: '', policy: 'specified' }), 'incomplete');
  assert.equal(checkIssue({ ...draft, trial: '', policy: 'specified', checks: [{ ...check, files: { ...files, outputs: [] } }] }), 'incomplete');
  const limited = { ...files, outputs: [{ ...files.outputs[0], presenceOnly: true }] };
  const scoped = { ...draft, files: limited, policy: 'specified' as const, checks: [{ ...check, files: limited }] };
  assert.equal(checkIssue(scoped), undefined);
  assert.equal(checkIssue({ ...scoped, checks: [] }), undefined);
  const request = startRequest(scoped, {}, version);
  assert.deepEqual(request.materialGroups?.[0].cases?.[0].fileTask, { inputs: { 'in.txt': 'hold-out' }, outputs: {}, deliverables: ['report.txt'], presenceOnly: ['report.txt'] });
  const edit = editCases({ ...parent, fileTask: request.fileTask, exact: undefined, expected: undefined }, request.materialGroups![0].cases!);
  assert.deepEqual(startRequest(initialInput(edit), edit, version), { parentId: parent.id });
  const scoring = JSON.stringify({ criteria: [{ id: 'result', path: 'report.txt', kind: 'text', expected: 'OK', requirement: 'code' }] });
  assert.equal(checkIssue({ ...scoped, scoring }), 'presenceOnly');
  assert.equal(checkIssue({ ...scoped, files: { ...files, outputs: [...limited.outputs, { ...files.outputs[0], name: 'notes.txt' }] }, checks: [] }), 'specified');
});

test('mandatory scope and independent review can change without resubmitting a case', () => {
  const edit = editCases(parent, [extra]);
  const draft = initialInput(edit);
  draft.checks[0].mandatory = false;
  assert.deepEqual(startRequest({ ...draft, deliveryReview: true, trialMandatory: false }, edit, version), {
    parentId: parent.id, deliveryReview: true, trialMandatory: false,
    materialGroups: [{ id: 'cases/原组', purpose: 'development', mandatory: false }],
  });
  const review = { parent: { ...parent, trialId: undefined }, reuseSkill: true };
  const reuse = initialInput(review);
  assert.equal(reuse.trial, '');
  assert.deepEqual(startRequest({ ...reuse, deliveryReview: true }, review, version),
    { parentId: parent.id, reuseSkill: true, deliveryReview: true });
});

test('new cases are development materials and only references may repeat required inputs', () => {
  const draft = {
    ...initialInput({}),
    goal: 'Handle orders',
    trial: 'Order 001',
    expected: 'OK',
    checks: [
      { key: 0, prompt: 'Order 002', expected: 'DEV', exact: true, files: undefined, scoring: '', reuseScoring: false },
      { key: 1, prompt: 'Order 001', expected: 'REFERENCE', exact: true, files: undefined, scoring: '', reuseScoring: false, mandatory: false },
    ],
  };
  assert.equal(checkIssue(draft), undefined);
  const req = startRequest(draft, {}, version);
  assert.equal(req.materialGroups?.length, 2);
  assert.deepEqual(req.materialGroups?.map(g => [g.purpose, g.cases?.map(c => c.prompt)]), [
    ['development', ['Order 002']],
    ['development', ['Order 001']],
  ]);
  // A read-only example can repeat a task. Two commissioned checks cannot.
  const repeated = { ...draft.checks[0], prompt: draft.trial };
  assert.equal(checkIssue({ ...draft, checks: [repeated] }), undefined);
  assert.equal(checkIssue({ ...draft, checks: [{ ...repeated, mandatory: true }] }), 'duplicate');
});

test('goalAllowOutboundSearch defaults to false, honors explicit opt-in, and carries forward on continuation', () => {
  const fresh = { ...initialInput({}), goal: 'Search plugins for lint', research: { mode: 'selected', picks: { goal: true } } as const };
  assert.equal(startRequest(fresh, {}, version).goalAllowOutboundSearch, true);
  const continued = initialInput({ parent: { ...parent, goalAllowOutboundSearch: true } });
  assert.equal(startRequest(continued, { parent: { ...parent, goalAllowOutboundSearch: true } }, version).goalAllowOutboundSearch, undefined);
  assert.equal(
    startRequest({ ...continued, research: { mode: 'selected', picks: {} } },
      { parent: { ...parent, goalAllowOutboundSearch: true } }, version).goalAllowOutboundSearch,
    false,
  );
});

test('existing groups remain references until explicitly changed', () => {
  const edit = editCases(parent, [extra]);
  edit.parent.materialGroups!.push({ id: 'samples', purpose: 'development', label: 'Public',
    caseCount: 1, mandatory: false, allowOutboundSearch: false, allowDistribution: false });
  edit.parent.developmentCases!.push({ id: 'second', groupId: 'samples', case: { prompt: 'new', expected: 'OK' } });
  const draft = initialInput(edit);
  assert.deepEqual(draft.checks.map(c => c.prompt), [extra.prompt, 'new']);
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id });
  const removed = startRequest({ ...draft, checks: draft.checks.slice(1) }, edit, version);
  assert.deepEqual(removed.materialGroups, [{ id: 'cases/原组', purpose: 'development', cases: [] }]);
  const next = { ...edit, clarify: false };
  const current = initialInput(next);
  assert.equal(current.checks.length, 1);
  assert.equal(current.optionalGroups[0].id, 'samples');
  assert.deepEqual(startRequest(current, next, version), { parentId: parent.id });
  const explicit = startRequest({ ...current, retainGroups: ['samples'] }, next, version);
  assert.deepEqual(explicit.materialGroups, [{ id: 'samples', purpose: 'development' }]);
});

test('optional trials use explicit references and inactive or generated trials are never submitted silently', () => {
  const prior = { ...parent, trialMandatory: false };
  const edit = { parent: prior };
  const draft = initialInput(edit);
  assert.equal(draft.trial, '');
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id });
  const retained = { ...draft, ...draft.optionalTrial };
  assert.deepEqual(startRequest(retained, edit, version), { parentId: parent.id, trialId: parent.trialId });
  assert.deepEqual(startRequest({ ...retained, expected: 'updated' }, edit, version),
    { parentId: parent.id, trialId: parent.trialId, expected: 'updated', exact: true });
  const waiting = { ...edit, clarify: true };
  assert.equal(initialInput(waiting).trial, parent.trial);
  assert.deepEqual(startRequest(initialInput(waiting), waiting, version), { parentId: parent.id });
  const generated = initialInput({ parent: { ...parent, trialId: undefined } });
  assert.equal(generated.trial, '');
  assert.equal(generated.optionalTrial, undefined);
  const revoked = initialInput({ parent: { ...prior, materialGroups: [{
    id: 'development-inputs', purpose: 'development', label: 'Root',
    mandatory: false, caseCount: 1, revokedAt: 10, allowOutboundSearch: false, allowDistribution: false,
  }] } });
  assert.equal(revoked.optionalTrial, undefined);
  assert.equal(revoked.reference, '');
});

test('trial-only editing sends only public group edits and optional material does not reserve an environment', () => {
  const edit = editCases(parent, [extra]);
  edit.parent.materialGroups!.push({ id: 'development-inputs', purpose: 'development', label: 'Root',
    caseCount: 2, mandatory: true, allowOutboundSearch: false, allowDistribution: false });
  edit.parent.developmentCases!.push({ id: 'other', groupId: 'development-inputs', case: { prompt: 'Other' } });
  const draft = initialInput(edit);
  assert.equal(draft.checks.length, 2);
  draft.policy = 'trial';
  draft.checks[1].prompt = 'New';
  assert.deepEqual(startRequest(draft, edit, version), {
    parentId: parent.id, policy: 'trial',
    materialGroups: [{ id: 'development-inputs', purpose: 'development', cases: [{ id: 'other', prompt: 'New' }] }],
  });
  draft.policy = 'specified';
  draft.checks[1].files = { inputs: [], outputs: [], environment: 'not-installed' };
  assert.equal(checkIssue(draft, undefined, []), 'environment');
  draft.checks[1].mandatory = false;
  assert.equal(checkIssue(draft, undefined, []), undefined);
});

test('withdrawn or incomplete groups cannot be edited or cleared implicitly', () => {
  const { parent: run } = editCases(parent, [extra]);
  for (const change of [{ revokedAt: 10 }, { caseCount: 2 }]) {
    const edit = { parent: { ...run, materialGroups: run.materialGroups!.map(group => ({ ...group, ...change })) } };
    const draft = initialInput(edit);
    assert.deepEqual(draft.checks, []);
    assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id });
  }
});

test('a fixed bundle starts without transferring the parent recommendation obligation to a new agent', () => {
  const edit = { parent: { ...parent, recommendationRequest: 'required' as const }, reuseSkill: true };
  const draft = initialInput(edit);
  assert.equal(draft.recommendationRequest, undefined);
  assert.equal(draft.deliveryReview, false);
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id, reuseSkill: true });
  draft.recommendationRequest = 'required';
  assert.equal(startRequest(draft, edit, version).deliveryReview, undefined);
  draft.deliveryReview = true;
  assert.deepEqual(startRequest(draft, edit, version), {
    parentId: parent.id, reuseSkill: true, recommendationRequest: 'required', deliveryReview: true,
  });
});

test('the recommendation, review and each task agreement are independently editable', () => {
  const edit = editCases({
    ...parent, trialMode: 'grade', trialSide: 'both', trialRepeats: 1, recommendationRequest: 'none',
  }, [
    { ...extra, mode: 'observe', side: 'candidate', repeats: 4, mandatory: false },
    { prompt: 'another', mode: 'grade', side: 'original', repeats: 1 },
  ]);
  const draft = initialInput(edit);
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id });
  assert.equal(draft.checks[0].caseMandatory, false);
  Object.assign(draft, { trialMode: 'observe', trialSide: 'original', trialRepeats: 0, recommendationRequest: 'required', deliveryReview: true });
  draft.checks[0].caseMandatory = true;
  const request = startRequest(draft, edit, version);
  assert.deepEqual(request, {
    parentId: parent.id, trialMode: 'observe', trialSide: 'original', trialRepeats: 0, recommendationRequest: 'required', deliveryReview: true,
    materialGroups: [{ id: 'cases/原组', purpose: 'development', cases: [
      { id: 'item-0', ...extra, mode: 'observe', side: 'candidate', repeats: 4, mandatory: true },
      { id: 'item-1', prompt: 'another', mode: 'grade', side: 'original', repeats: 1 },
    ] }],
  });
  assert.equal(checkIssue({ ...draft, trialRepeats: -1 }), 'repeats');
});

test('switching the fault back restores the other task and keeps a new primary ID stable across retries', () => {
  const edit = editCases({ ...parent, policy: 'repair', repairTargetCaseId: 'fault', recommendationRequest: 'none',
    trialMode: 'observe', trialSide: 'original', trialRepeats: 1 }, [{ ...extra, id: 'fault', mode: 'grade', side: 'both' }]);
  const draft = initialInput(edit);
  Object.assign(draft, selectFailure(draft));
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id, repairTargetCaseId: parent.trialId });
  Object.assign(draft, selectFailure(draft, draft.checks[0]));
  assert.deepEqual(startRequest(draft, edit, version), { parentId: parent.id });
  draft.checks[0].prompt = 'updated failure';
  assert.equal(startRequest(draft, edit, version).repairTargetCaseId, 'fault');

  const onlyExtra = editCases({ ...parent, policy: 'repair', repairTargetCaseId: 'fault', trial: undefined,
    trialId: undefined, expected: undefined }, [{ ...extra, id: 'fault' }]);
  const next = initialInput(onlyExtra);
  Object.assign(next, selectFailure(next));
  Object.assign(next, selectFailure(next, next.checks[0]));
  assert.deepEqual(startRequest(next, onlyExtra, version), { parentId: parent.id });
  Object.assign(next, selectFailure(next), { trial: 'new primary' });
  const request = startRequest(next, onlyExtra, version);
  assert.ok(request.trialId);
  assert.equal(request.trialId, request.repairTargetCaseId);
  Object.assign(next, selectFailure(next, next.checks[0]));
  Object.assign(next, selectFailure(next));
  assert.deepEqual(startRequest(next, onlyExtra, version), request);

  const removed = { ...next, trial: '', trialId: undefined, repairTargetCaseId: undefined };
  const replacement = { ...removed, ...changeTrial(next, removed, next.trial) };
  const submitted = startRequest(replacement, onlyExtra, version);
  assert.ok(submitted.trialId && submitted.trialId !== request.trialId);
  assert.equal(submitted.repairTargetCaseId, submitted.trialId);
});

test('an extra case can be the only reported failure and an observation needs no grading rule', () => {
  const draft = initialInput({});
  draft.policy = 'repair';
  draft.repairTargetCaseId = 'dev-1';
  draft.checks = [{ key: 1, id: 'dev-1', caseMandatory: true, mode: 'grade', side: 'both',
    prompt: 'reproduce', files: undefined, expected: 'sorted', exact: false, scoring: '', reuseScoring: false }];
  assert.equal(checkIssue(draft), undefined);
  const body = startRequest(draft, {}, version);
  assert.equal(body.repairTargetCaseId, 'dev-1');
  assert.equal(body.trial, undefined);
  assert.equal(body.materialGroups?.[0].cases?.[0].side, 'both');
  const observation = { ...initialInput({}), trial: 'Just look', policy: 'specified' as const, trialMode: 'observe' as const };
  assert.equal(checkIssue(observation), undefined);
  assert.equal(checkIssue({ ...observation, trialMode: 'grade' }), 'specified');
});

test('the fixed-version baseline follows required sides, including a repair, independently of shortcuts', () => {
  const draft = initialInput({ parent });
  assert.equal(fixedTrialOnly(draft), true);
  draft.policy = 'trial';
  draft.trialSide = 'both';
  assert.equal(fixedTrialOnly(draft), false);
  draft.trialSide = 'candidate';
  draft.checks.push({ key: 0, id: 'extra', prompt: 'another', expected: '', exact: false, scoring: '', files: undefined,
    reuseScoring: false, mandatory: false, side: 'original' });
  assert.equal(fixedTrialOnly(draft), true);
  draft.repairTargetCaseId = 'extra';
  assert.equal(fixedTrialOnly(draft), false);
});
