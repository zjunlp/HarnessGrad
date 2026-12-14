import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run, Status } from '../../../../../customization/contract';

const { initialInput, startRequest, changeTrial, checkIssue, harnessOptions } =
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

const { canResume, finished, newest, elapsedTime } =
  await import(new URL('./previewState.ts', import.meta.url).href) as typeof import('./previewState');

test('harness installations come from service status, with a Codex fallback for older services', () => {
  const status: Status = {
    codexVersion: version, mode: 'offline', actor: '', planner: '', available: true, example: { goal: '', trial: '' },
  };
  const codex = { id: 'codex' as const, versions: [version] };
  assert.deepEqual(harnessOptions(status), [codex]);
  const pi = { id: 'pi' as const, versions: ['1.0', '2.0'] };
  assert.deepEqual(harnessOptions({ ...status, harnesses: [pi] }), [pi]);
  assert.deepEqual(harnessOptions({ ...status, harnesses: [codex, pi] }), [codex, pi]);
  const edit = { parent: { ...parent, harness: pi.id } };
  const input = initialInput(edit);
  assert.equal(startRequest(input, edit, '2.0', '').harness, 'pi');
  assert.equal(startRequest(input, edit, version, '', 'codex').harness, 'codex');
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
  assert.deepEqual(rest.fileTask, trialFiles);
  assert.equal(rest.harness, 'pi');
  assert.equal(rest.codexVersion, '1.0');
  assert.ok(!('expected' in rest || 'exact' in rest));
  assert.doesNotMatch(JSON.stringify(rest), /private/);
  const omit = { parent: prior, omitSkill: 'sample', reuseSkill: true };
  const replay = startRequest(initialInput(omit), omit, version, '');
  assert.deepEqual(replay.fileTask, trialFiles);
  assert.ok(!('validation' in replay));
});

test('duplicate detection ignores output changes and input order but allows different file contents', () => {
  const prior = { ...parent, fileTask: trialFiles, validation: { prompt: ' Ｂ  A ', expected: '', fileTask: privateFiles } };
  const draft = initialInput({ parent: prior, clarify: true });
  assert.equal(checkIssue(draft), undefined);
  draft.checks[0].files!.inputs = draft.files!.inputs.slice().reverse();
  assert.equal(checkIssue(draft), 'duplicate');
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
