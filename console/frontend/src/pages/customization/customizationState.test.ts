import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Activity, Run } from '../../../../../customization/contract';
import {
  applyRunEvent, isAuthChangeEvent, meetsAuthFloor, newest, recordAuthFloor, selectVisibleRun,
  type SourceAuthFloor,
} from './customizationState.ts';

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

test('same-source viewMeta ordering discards stale late responses even after revocation and never compares across sources', () => {
  const beforeRevoke: Run = {
    ...snapshot,
    stage: 'ready',
    updatedAt: 50,
    decision: 'adopt',
    downloadUrl: '/api/customization/runs/run/download',
    viewMeta: { source: 'src-a', sequence: 10, authGeneration: 1 },
  };
  const afterRevoke: Run = {
    ...snapshot,
    stage: 'ready',
    updatedAt: 50,
    decision: 'no_selection',
    downloadUrl: undefined,
    viewMeta: { source: 'src-a', sequence: 11, authGeneration: 2 },
  };
  assert.equal(newest(afterRevoke, beforeRevoke), afterRevoke);
  assert.equal(newest(beforeRevoke, afterRevoke), afterRevoke);

  const differentSourceOlderTimestamp: Run = {
    ...snapshot,
    stage: 'ready',
    updatedAt: 5,
    activities: [],
    viewMeta: { source: 'src-b', sequence: 1, authGeneration: 1 },
  };
  // Different source must NEVER compare timestamps, sequence numbers, or activity counts across sources.
  assert.equal(newest(afterRevoke, differentSourceOlderTimestamp), differentSourceOlderTimestamp);

  // Per-source auth floor rejects delayed old-generation HTTP/SSE frames.
  const floor = new Map<string, SourceAuthFloor>();
  recordAuthFloor({ source: 'src-a', sequence: 12, authGeneration: 2 }, floor);
  assert.equal(meetsAuthFloor(beforeRevoke.viewMeta, floor), false);
  assert.equal(meetsAuthFloor(afterRevoke.viewMeta, floor), false); // seq 11 < 12 on gen 2
  assert.equal(meetsAuthFloor({ source: 'src-a', sequence: 12, authGeneration: 2 }, floor), true);
  assert.equal(meetsAuthFloor({ source: 'src-a', sequence: 1, authGeneration: 3 }, floor), true);
  assert.equal(meetsAuthFloor({ source: 'src-b', sequence: 1, authGeneration: 1 }, floor), true);

  // When SSE snapshot advances to a new source, stale old-source query.data never overrides it.
  assert.equal(selectVisibleRun(afterRevoke, differentSourceOlderTimestamp, 'src-b'), differentSourceOlderTimestamp);
  assert.equal(selectVisibleRun(differentSourceOlderTimestamp, afterRevoke, 'src-b'), differentSourceOlderTimestamp);

  // Delta with mismatched viewMeta.source must be rejected to force a full snapshot refresh.
  const base = applyRunEvent({ ...snapshot, viewMeta: { source: 'src-a', sequence: 1, authGeneration: 1 } }, snapshot.id)!;
  assert.equal(
    applyRunEvent({ ...delta, viewMeta: { source: 'src-b', sequence: 2, authGeneration: 1 } }, snapshot.id, base),
    undefined,
  );
  // auth_changed event is recognized distinctly and never misapplied as a snapshot.
  const authFrame = { kind: 'auth_changed', id: snapshot.id, viewMeta: { source: 'src-a', sequence: 12, authGeneration: 2 } };
  assert.deepEqual(isAuthChangeEvent(authFrame, snapshot.id), { source: 'src-a', sequence: 12, authGeneration: 2 });
  assert.equal(applyRunEvent(authFrame, snapshot.id, base), undefined);
});

test('seq-based SSE activity deltas patch cleanly across non-contiguous committed sequences and reject regressions', () => {
  const act10: Activity = { seq: 10, role: 'planner', text: 'Committed 10', at: 1 };
  const act15: Activity = { seq: 15, role: 'reviewer', text: 'Committed 15', at: 2 };
  const act20: Activity = { seq: 20, role: 'service', text: 'Committed 20', at: 3 };
  const initial = applyRunEvent({
    ...snapshot,
    activities: [act10],
    viewMeta: { source: 'db-1', sequence: 5, authGeneration: 1 },
  }, snapshot.id)!;

  // Backend sends from = lastActivitySeq + 1 = 11 even though activities.length is 1.
  const step1 = applyRunEvent({
    kind: 'delta',
    id: snapshot.id,
    sequence: 1,
    from: 11,
    activities: [act15],
    changes: { stage: 'comparing', updatedAt: 2 },
    unset: [],
    viewMeta: { source: 'db-1', sequence: 6, authGeneration: 1 },
  }, snapshot.id, initial)!;
  assert.ok(step1);
  assert.deepEqual(step1.run.activities, [act10, act15]);
  assert.equal(step1.run.stage, 'comparing');

  // Field-only delta with no new activities keeps from = 16.
  const step2 = applyRunEvent({
    kind: 'delta',
    id: snapshot.id,
    sequence: 2,
    from: 16,
    activities: [],
    changes: { stage: 'validating', updatedAt: 3 },
    unset: [],
    viewMeta: { source: 'db-1', sequence: 7, authGeneration: 1 },
  }, snapshot.id, step1)!;
  assert.ok(step2);
  assert.deepEqual(step2.run.activities, [act10, act15]);
  assert.equal(step2.run.stage, 'validating');

  // Next committed activity with gap (seq 20) still matches from = 16.
  const step3 = applyRunEvent({
    kind: 'delta',
    id: snapshot.id,
    sequence: 3,
    from: 16,
    activities: [act20],
    changes: { stage: 'ready', updatedAt: 4 },
    unset: ['error'],
    viewMeta: { source: 'db-1', sequence: 8, authGeneration: 1 },
  }, snapshot.id, step2)!;
  assert.ok(step3);
  assert.deepEqual(step3.run.activities, [act10, act15, act20]);

  // Duplicate/stale activity seq or regressive same-source viewMeta is rejected.
  assert.equal(
    applyRunEvent({
      kind: 'delta',
      id: snapshot.id,
      sequence: 4,
      from: 21,
      activities: [{ seq: 20, role: 'service', text: 'Dup', at: 4 }],
      changes: {},
      unset: [],
      viewMeta: { source: 'db-1', sequence: 9, authGeneration: 1 },
    }, snapshot.id, step3),
    undefined,
  );
  assert.equal(
    applyRunEvent({
      kind: 'delta',
      id: snapshot.id,
      sequence: 4,
      from: 21,
      activities: [],
      changes: {},
      unset: [],
      viewMeta: { source: 'db-1', sequence: 7, authGeneration: 1 },
    }, snapshot.id, step3),
    undefined,
  );
});
