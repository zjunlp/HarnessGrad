import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Activity, Run } from '../../../../../customization/contract';
import { applyRunEvent } from './customizationState.ts';

const first: Activity = { role: 'planner', text: 'Started', at: 1 };
const second: Activity = { role: 'reviewer', text: 'Reviewed', at: 2 };
const snapshot: Run = {
  id: 'run', stage: 'planning', mode: 'offline', title: 'Fixture', goal: 'Fixture',
  planner: 'model', actor: 'model', harnessVersion: 'test', createdAt: 1, updatedAt: 1,
  activities: [first], error: 'Earlier error', trial: 'Preserved evidence',
};
const delta = {
  kind: 'delta', id: 'run', sequence: 1, from: 1, activities: [second],
  changes: { stage: 'comparing', updatedAt: 2 }, unset: ['error'],
};

test('event snapshots preserve unchanged evidence and append exactly once', () => {
  const initial = applyRunEvent(snapshot, snapshot.id)!;
  const next = applyRunEvent(delta, snapshot.id, initial)!;
  assert.equal(next.run.stage, 'comparing');
  assert.equal(next.run.trial, 'Preserved evidence');
  assert.equal(next.run.error, undefined);
  assert.deepEqual(next.run.activities, [first, second]);
  assert.deepEqual(initial.run.activities, [first]);
  assert.equal(applyRunEvent(delta, snapshot.id, next), undefined);
  assert.equal(applyRunEvent({ ...delta, sequence: 2 }, snapshot.id, initial), undefined);
  assert.equal(applyRunEvent({ ...delta, from: 9 }, snapshot.id, initial), undefined);
  assert.equal(applyRunEvent({ ...delta, id: 'different' }, snapshot.id, initial), undefined);
});

test('reconnection waits for a full snapshot before applying later deltas', () => {
  assert.equal(applyRunEvent(delta, snapshot.id), undefined);
  const replacement = applyRunEvent({ ...snapshot, activities: [first, second], updatedAt: 2 }, snapshot.id)!;
  const terminal = applyRunEvent({
    ...delta, from: 2, activities: [], changes: { stage: 'unchanged' },
  }, snapshot.id, replacement)!;
  assert.equal(terminal.run.stage, 'unchanged');
  assert.equal(terminal.run.activities, replacement.run.activities);
});
