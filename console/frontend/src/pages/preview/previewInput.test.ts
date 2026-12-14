import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run } from '../../../../../customization/contract';

const { initialInput, startRequest, changeTrial, checkIssue } =
  await import(new URL('./previewInput.ts', import.meta.url).href) as typeof import('./previewInput');

const version = 'test-codex';
const parent: Run = {
  id: 'prior', title: 'Fixture', goal: 'Sort by code', stage: 'ready', mode: 'offline',
  createdAt: 1, updatedAt: 1, codexVersion: version, planner: 'fake', actor: 'fake', activities: [],
  reference: 'A,1\nB,2', trial: 'B A', expected: 'A B', exact: true,
  validation: { prompt: 'held-out-42', expected: 'private-answer-23', exact: true },
};

test('minimal request contains no implicit test, verdict, reference or private example', () => {
  const input = { ...initialInput({}), goal: parent.goal };
  assert.deepEqual(startRequest(input, {}, version, 'Answer'), { goal: input.goal, codexVersion: version });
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
    codexVersion: version, reuseSkill: true,
  });
  const user = { ...next, expected: 'B C\n', exact: true };
  assert.equal(startRequest(user, edit, version, 'Answer').expected, 'B C\n');
});

test('omitting a component preserves the comparison inputs and lets the server replay saved checks', () => {
  const edit = { parent, reuseSkill: true, omitSkill: 'one' };
  const request = startRequest(initialInput(edit), edit, version, 'Answer');
  assert.deepEqual(request, {
    parentId: parent.id, goal: parent.goal, trial: parent.trial, expected: parent.expected,
    exact: true, reference: parent.reference, codexVersion: version, reuseSkill: true, omitSkill: 'one',
  });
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

test('rejects incomplete private rows and overlap with the trial or another private row', () => {
  const draft = initialInput({ parent, clarify: true });
  const check = draft.checks[0];
  assert.equal(checkIssue({ ...draft, checks: [check, { ...check, prompt: 'other', expected: ' ' }] }), 'incomplete');
  assert.equal(checkIssue({ ...draft, checks: [check, { ...check, prompt: '  held-out-42  ' }] }), 'duplicate');
  assert.equal(checkIssue({ ...draft, checks: [check, { ...check, prompt: 'Ｂ\n   A' }] }), 'duplicate');
});
