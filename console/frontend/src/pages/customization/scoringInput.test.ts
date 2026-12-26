import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run } from '../../../../../customization/contract';
import { changeTrial, checkIssue, initialInput, startRequest } from './customizationInput.ts';
import { scoringInput, scoringTemplates } from './scoringInput.ts';

const { python, text } = scoringTemplates;
const custom = { ...initialInput({}), goal: 'Keep it brief', trial: 'Name this item', scoring: JSON.stringify(python) };
const parent: Run = {
  id: 'p', title: 'Title', stage: 'waiting', mode: 'offline', createdAt: 1, updatedAt: 2, harnessVersion: 'fixture',
  actor: 'offline', planner: 'offline', activities: [], goal: custom.goal, trial: custom.trial,
  hasScoring: true, policy: 'specified', validation: { prompt: 'Other item', expected: '', hasScoring: true },
};

test('text and Python templates round-trip as standalone plans and replace the simple exact-match flag', () => {
  for (const plan of [python, text]) {
    const draft = { ...custom, policy: 'specified' as const, scoring: JSON.stringify(plan), exact: true };
    assert.equal(checkIssue(draft), undefined);
    const request = startRequest(draft, {}, 'fixture', '');
    assert.deepEqual(request.scoring, plan);
    assert.equal('exact' in request, false);
    assert.equal('expected' in request, false);
    assert.equal('reuseScoring' in request, false);
  }
  assert.equal(checkIssue({ ...custom, trial: '' }), 'scoringTrial');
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
  assert.deepEqual(startRequest(draft, {}, 'fixture', '').scoring, plan);
  assert.equal(checkIssue({ ...draft, scoring: 'invalid' }), 'scoring');
  assert.throws(() => startRequest({ ...draft, scoring: 'invalid' }, {}, '', ''));
});

test('a private plan stays with its own input, remains optional under trial-only and never becomes the goal', () => {
  const edit = { parent, clarify: true };
  const draft = initialInput(edit);
  draft.checks[0].scoring = JSON.stringify(python);
  draft.checks[0].reuseScoring = false;
  const { validation, ...rest } = startRequest(draft, edit, 'fixture', 'Answer');
  assert.deepEqual(validation, { prompt: 'Other item', expected: '', scoring: python });
  assert.doesNotMatch(JSON.stringify(rest), /check\.py|Other item|Too long/);
  draft.checks[0].scoring = '{';
  assert.equal(checkIssue(draft), 'scoring');
  draft.policy = 'trial';
  assert.equal(checkIssue(draft), undefined);
  assert.equal(startRequest(draft, edit, 'fixture', '').validation, undefined);
});

test('the server can reuse an identical saved case without exposing programs, and changing the input drops reuse', () => {
  const edit = { parent, clarify: true };
  const draft = initialInput(edit);
  assert.equal(checkIssue(draft), undefined);
  const request = startRequest(draft, edit, 'fixture', '');
  assert.equal(request.reuseScoring, true);
  assert.deepEqual(request.validation, { prompt: 'Other item', expected: '', reuseScoring: true });
  assert.equal('hasScoring' in request, false);
  const next = { ...draft, ...changeTrial(draft, draft, 'Fresh input') };
  assert.equal(startRequest(next, edit, '', '').reuseScoring, undefined);
  assert.equal(initialInput({ parent }).checks.length, 0);
  const stored = initialInput({ parent: { ...parent, scoring: python } });
  assert.equal(stored.scoring, '');
  assert.equal(stored.reuseScoring, true);
  const ablation = { parent, reuseSkill: true, omitSkill: 'X' };
  assert.doesNotMatch(JSON.stringify(startRequest(draft, ablation, '', '')), /scoring|Scoring|Other item/);
});
