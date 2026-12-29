import { editCases } from './commission.fixture.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run } from '../../../../../customization/contract';
import { changeTrial, checkIssue, initialInput, startRequest } from './customizationInput.ts';
import { scoringInput, scoringTemplates } from './scoringInput.ts';

const { python, text } = scoringTemplates;
const custom = { ...initialInput({}), goal: 'Keep it brief', trial: 'Name this item', scoring: JSON.stringify(python) };
const parent: Run = {
  id: 'p', title: 'Title', stage: 'waiting', mode: 'offline', createdAt: 1, updatedAt: 2, harnessVersion: 'fixture',
  actor: 'offline', planner: 'offline', activities: [], goal: custom.goal, trial: custom.trial, trialId: 'primary',
  hasScoring: true, policy: 'specified',
};
const extra = { prompt: 'Other item', expected: '', hasScoring: true as const };

test('custom plans preserve conflicting text promises until the user chooses one method', () => {
  for (const plan of [python, text]) {
    const draft = { ...custom, policy: 'specified' as const, scoring: JSON.stringify(plan) };
    const conflict = { ...draft, exact: true, expected: ' OK\n' };
    assert.equal(checkIssue(conflict), 'expectedScoring');
    assert.throws(() => startRequest(conflict, {}, ''), /expectedScoring/);
    assert.equal(checkIssue({ ...conflict, expected: '' }), 'exact');
    assert.equal(startRequest({ ...conflict, scoring: '' }, {}, '').expected, ' OK\n');
    assert.equal(checkIssue(draft), undefined);
    const request = startRequest(draft, {}, 'fixture');
    assert.deepEqual(request.scoring, plan);
    assert.equal('exact' in request, false);
    assert.equal('expected' in request, false);
    assert.equal('reuseScoring' in request, false);
  }
  assert.equal(checkIssue({ ...custom, trial: '' }), 'scoringTrial');
});

test('reply defaults follow criterion targets in primary and additional file tasks', () => {
  const files = { inputs: [], outputs: [{ name: 'items.json', content: '[]' }] };
  const draft = { ...custom, files, scoring: JSON.stringify(text) };
  assert.equal(startRequest(draft, {}, '').fileTask?.reply, 'required');
  const optional = { ...files, reply: 'optional' as const };
  const check = { key: 1, prompt: 'Extra', files: optional, expected: '', exact: false, scoring: draft.scoring, reuseScoring: false };
  const submitted = startRequest({ ...draft, checks: [check] }, {}, '');
  assert.equal(submitted.materialGroups?.[0].cases?.[0].fileTask?.reply, 'optional');
  const forbidden = { ...files, reply: 'forbidden' as const };
  assert.equal(checkIssue({ ...draft, files: forbidden }), 'reply');
  assert.equal(checkIssue({ ...draft, checks: [{ ...check, expected: 'OK' }] }), 'expectedScoring');
  assert.equal(startRequest({ ...custom, files }, {}, '').fileTask?.reply, undefined);
  const original = '[{"n":9007199254740993,"v":1.00000000000000000001}]';
  const plan = (expected: unknown) => JSON.stringify({
    criteria: [{ ...text.criteria[0], path: 'items.json', kind: 'json', expected }], tests: text.tests,
  });
  for (const value of [[{ n: 7 }], { n: 7 }, 7, null])
    assert.equal(scoringInput(plan(value), ['items.json']).issue, 'jsonExpected');
  const item = { ...draft, files: forbidden, scoring: plan(original) };
  assert.equal(checkIssue(item), undefined);
  const scoring = startRequest(item, {}, '').scoring!;
  assert.equal(scoring.criteria[0].expected, original);
  assert.deepEqual(scoring.tests, text.tests);
});

test('local plan checks reject broken JSON, unsupported criteria, missing scripts, controls and unknown paths', () => {
  const issue = (value: unknown) => scoringInput(JSON.stringify(value)).issue;
  assert.equal(scoringInput('{').issue, 'json');
  assert.equal(scoringInput('{"n":1e1000}').issue, 'json');
  assert.equal(issue(null), 'criteria');
  assert.equal(issue({ criteria: [] }), 'criteria');
  assert.equal(issue({ criteria: [...text.criteria, ...text.criteria] }), 'criteria');
  assert.equal(issue({ criteria: [{ ...text.criteria[0], kind: 'unknown' }] }), 'criteria');
  assert.equal(issue({ criteria: [{ ...text.criteria[0], expected: undefined }] }), 'expected');
  assert.equal(issue({ ...python, scripts: {} }), 'script');
  assert.equal(issue({ ...python, tests: [null] }), 'tests');
  for (const test of python.tests!) assert.equal(issue({ ...python, tests: [test] }), 'controls');
  const plan = { criteria: [{ ...text.criteria[0], path: 'result.txt' }] };
  assert.equal(issue(plan), 'path');
  const draft = { ...custom, files: { inputs: [], outputs: [{ name: 'result.txt', content: 'OK' }] }, scoring: JSON.stringify(plan) };
  assert.equal(checkIssue(draft), undefined);
  assert.deepEqual(startRequest(draft, {}, 'fixture').scoring, plan);
  assert.equal(checkIssue({ ...draft, scoring: 'invalid' }), 'scoring');
  assert.throws(() => startRequest({ ...draft, scoring: 'invalid' }, {}, ''));
});

test('a custom plan stays with its own input and is validated even under trial-only', () => {
  const edit = editCases(parent, [extra]);
  const draft = initialInput(edit);
  draft.checks[0].scoring = JSON.stringify(python);
  draft.checks[0].reuseScoring = false;
  const { materialGroups, ...rest } = startRequest(draft, edit, 'fixture');
  assert.deepEqual(materialGroups?.[0].cases, [{ id: 'item-0', prompt: 'Other item', scoring: python }]);
  assert.doesNotMatch(JSON.stringify(rest), /check\.py|Other item|Too long/);
  draft.checks[0].scoring = '{';
  assert.equal(checkIssue(draft), 'scoring');
  draft.policy = 'trial';
  assert.equal(checkIssue(draft), 'scoring');
  draft.checks[0].scoring = JSON.stringify(python);
  assert.deepEqual(startRequest(draft, edit, 'fixture').materialGroups, materialGroups);
});

test('reusing the saved plan preserves the file scope and reply requirements of each case', () => {
  const fileTask = { inputs: {}, outputs: {}, deliverables: ['a', 'b'], presenceOnly: ['b', 'a'],
    environment: 'work', environmentRequirement: 'integrity' as const, reply: 'optional' as const };
  const checkTask = { ...fileTask, presenceOnly: [], reply: 'required' as const };
  const edit = editCases({ ...parent, fileTask }, [{ ...extra, fileTask: checkTask }]);
  const input = initialInput(edit);
  input.checks[0].resubmit = true;
  const request = startRequest(input, edit, 'fixture');
  assert.equal(request.fileTask, undefined);
  assert.equal(request.materialGroups?.[0].cases?.[0].reuseScoring, true);
  assert.deepEqual(request.materialGroups?.[0].cases?.[0].fileTask, checkTask);
});

test('the server can reuse an identical saved case without exposing programs, and changing the input drops reuse', () => {
  const edit = editCases(parent, [extra]);
  const draft = initialInput(edit);
  assert.equal(checkIssue(draft), undefined);
  const request = startRequest(draft, edit, 'fixture');
  assert.deepEqual(request, { parentId: parent.id });
  const next = { ...draft, ...changeTrial(draft, draft, 'Fresh input') };
  assert.equal(startRequest(next, edit, '').reuseScoring, undefined);
  assert.equal(initialInput({ parent }).checks.length, 0);
  const stored = initialInput({ parent: { ...parent, scoring: python } });
  assert.equal(stored.scoring, '');
  assert.equal(stored.reuseScoring, true);
  const ablation = { parent, reuseSkill: true, omitSkill: 'X' };
  assert.doesNotMatch(JSON.stringify(startRequest(draft, ablation, '')), /scoring|Scoring|Other item/);
});
