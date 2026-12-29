import type { Activity, Run, Stage } from '../../../../../customization/contract';

export const finished = (stage: Stage) => stage === 'ready' || stage === 'unchanged' || stage === 'waiting'
  || stage === 'failed' || stage === 'cancelled' || stage === 'paused';

export const canResume = (run: Run) => run.resumable === true && (run.stage === 'paused' || run.stage === 'failed');

export const needsCriteriaReview = (run?: Run) => run?.stage === 'waiting' && run.replyMode === 'revision';

export const canMessage = (run: Run) => !run.conversation?.nextRunId && !run.restoreContinuity?.archived &&
  run.restoreContinuity?.mode !== 'snapshot' && (run.stage === 'waiting' || canResume(run) || !finished(run.stage) ||
    ((run.stage === 'ready' || run.stage === 'unchanged') && run.conversation?.closingCutoffSequence !== undefined));

type RunEventState = { run: Run; sequence: number };
export type SourceAuthFloor = { authGeneration: number; sequence: number };

export function meetsAuthFloor(
  meta: Run['viewMeta'] | undefined,
  floors: ReadonlyMap<string, SourceAuthFloor>,
): boolean {
  if (!meta) return true;
  const floor = floors.get(meta.source);
  if (!floor) return true;
  return (
    meta.authGeneration > floor.authGeneration ||
    (meta.authGeneration === floor.authGeneration && meta.sequence >= floor.sequence)
  );
}

export function recordAuthFloor(
  meta: Run['viewMeta'] | undefined,
  floors: Map<string, SourceAuthFloor>,
): void {
  if (!meta || !meta.source) return;
  const prev = floors.get(meta.source);
  if (
    !prev ||
    meta.authGeneration > prev.authGeneration ||
    (meta.authGeneration === prev.authGeneration && meta.sequence > prev.sequence)
  ) {
    floors.set(meta.source, {
      authGeneration: meta.authGeneration,
      sequence: meta.sequence,
    });
  }
}

export function selectVisibleRun(
  queryData?: Run,
  snapshot?: Run,
  activeSource?: string,
): Run | undefined {
  if (!queryData || !snapshot) return snapshot ?? queryData;
  if (queryData.viewMeta && snapshot.viewMeta && queryData.viewMeta.source !== snapshot.viewMeta.source) {
    if (activeSource && snapshot.viewMeta.source === activeSource) return snapshot;
    if (activeSource && queryData.viewMeta.source === activeSource) return queryData;
    return snapshot;
  }
  return newest(queryData, snapshot);
}

export function isAuthChangeEvent(frame: unknown, id: string): Run['viewMeta'] | undefined {
  if (!frame || typeof frame !== 'object') return;
  const record = frame as Record<string, unknown>;
  if (record.kind !== 'auth_changed' || record.id !== id) return;
  const meta = record.viewMeta as Record<string, unknown> | undefined;
  if (meta && typeof meta.source === 'string' && typeof meta.sequence === 'number' && typeof meta.authGeneration === 'number') {
    return { source: meta.source, sequence: meta.sequence, authGeneration: meta.authGeneration };
  }
  return { source: '', sequence: 0, authGeneration: 0 };
}

function lastActivitySeq(activities: Activity[]): number {
  if (!activities.length) return -1;
  let max = -1;
  for (let idx = 0; idx < activities.length; idx++) {
    const item = activities[idx];
    const seq = typeof item?.seq === 'number' ? item.seq : idx;
    if (seq > max) max = seq;
  }
  return max;
}

export function applyRunEvent(frame: unknown, id: string, previous?: RunEventState): RunEventState | undefined {
  if (!frame || typeof frame !== 'object') return;
  const { kind, sequence, from, activities, changes, unset, id: runId, viewMeta } = frame as Record<string, unknown>;
  if (kind === 'auth_changed') return;
  if (runId !== id || !Array.isArray(activities)) return;
  if (kind !== 'delta') return { run: frame as Run, sequence: 0 };
  if (!previous || previous.run.id !== id || sequence !== previous.sequence + 1 || typeof from !== 'number'
    || !Number.isSafeInteger(from)
    || !changes || typeof changes !== 'object' || Array.isArray(changes)
    || !Array.isArray(unset) || unset.some(key => typeof key !== 'string')) return;
  const prevLastSeq = lastActivitySeq(previous.run.activities);
  const incoming = activities as Activity[];
  const matchesSeq = from === prevLastSeq + 1;
  const matchesLength = from === previous.run.activities.length &&
    (!incoming.length || incoming.every(item => typeof item?.seq !== 'number'));
  if (!matchesSeq && !matchesLength) return;
  if (incoming.some(item => typeof item?.seq === 'number' && item.seq <= prevLastSeq)) return;
  const deltaMeta = viewMeta && typeof viewMeta === 'object' ? (viewMeta as Run['viewMeta']) : undefined;
  if (previous.run.viewMeta && deltaMeta) {
    if (previous.run.viewMeta.source !== deltaMeta.source) return;
    if (
      deltaMeta.authGeneration < previous.run.viewMeta.authGeneration ||
      (deltaMeta.authGeneration === previous.run.viewMeta.authGeneration &&
        deltaMeta.sequence < previous.run.viewMeta.sequence)
    ) {
      return;
    }
  }
  const run: Run = {
    ...previous.run,
    ...changes,
    ...(deltaMeta && { viewMeta: deltaMeta }),
    activities: incoming.length ? [...previous.run.activities, ...incoming] : previous.run.activities,
  };
  for (const key of unset) delete (run as unknown as Record<string, unknown>)[key];
  return { run, sequence };
}

// A pause, resume, event and fallback read can cross in flight. A completed
// stream can start again on the same run ID after a pause or interruption.
// Within the same authoritative view source, compare viewMeta (authGeneration,
// then sequence) directly so late stale responses can never undo a revocation.
// Never compare sequence numbers, timestamps, or activities across different
// viewMeta.source instances — accept the incoming source transition directly.
export function newest(current?: Run, next?: Run) {
  if (!current || !next) return current ?? next;
  if (current.id !== next.id) return current;
  if (current.viewMeta && next.viewMeta) {
    if (current.viewMeta.source !== next.viewMeta.source) {
      return next;
    }
    if (next.viewMeta.authGeneration !== current.viewMeta.authGeneration) {
      return next.viewMeta.authGeneration > current.viewMeta.authGeneration ? next : current;
    }
    if (next.viewMeta.sequence !== current.viewMeta.sequence) {
      return next.viewMeta.sequence > current.viewMeta.sequence ? next : current;
    }
  }
  if (next.updatedAt !== current.updatedAt) return next.updatedAt > current.updatedAt ? next : current;
  const currentSeq = lastActivitySeq(current.activities);
  const nextSeq = lastActivitySeq(next.activities);
  if (nextSeq !== currentSeq) return nextSeq > currentSeq ? next : current;
  if (next.activities.length !== current.activities.length) return next.activities.length > current.activities.length ? next : current;
  // Two receipts can share a millisecond. A delayed stream frame must not
  // undo a message or an already confirmed hand-off to the next run.
  const previousMessages = current.conversation?.messages ?? [];
  const messages = next.conversation?.messages ?? [];
  if (messages.length !== previousMessages.length) return messages.length > previousMessages.length ? next : current;
  if (!!next.conversation?.nextRunId !== !!current.conversation?.nextRunId) return next.conversation?.nextRunId ? next : current;
  const rank = { received: 0, read: 1, applied: 2, answered: 2 };
  for (let index = messages.length - 1; index >= 0; index--) {
    const before = previousMessages[index], after = messages[index];
    if (before.id === after.id && before.withdrawnAt !== after.withdrawnAt)
      return before.withdrawnAt !== undefined ? current : next;
    if (before.id === after.id && before.processedAt !== after.processedAt)
      return (before.processedAt ?? 0) > (after.processedAt ?? 0) ? current : next;
    if (before.id === after.id && before.state !== after.state)
      return rank[before.state] > rank[after.state] ? current : next;
  }
  if (finished(current.stage) !== finished(next.stage)) return finished(current.stage) ? current : next;
  if (current.stage === 'pausing' && !finished(next.stage)) return current;
  return next;
}

export function elapsedTime(run: Run, now: number) {
  if (run.resumedAt == null && (run.stage === 'queued' || run.elapsedMs != null)) return run.elapsedMs ?? 0;
  if (finished(run.stage)) return run.elapsedMs ?? Math.max(0, run.updatedAt - run.createdAt);
  return (run.elapsedMs ?? 0) + Math.max(0, Math.max(now, run.updatedAt) - (run.resumedAt ?? run.createdAt));
}

export function runClock(run: Run, now: number) {
  const current = Math.max(now, run.updatedAt);
  const queued = run.stage === 'queued';
  return {
    elapsed: Math.floor(elapsedTime(run, current) / 1000),
    waiting: queued ? Math.floor((current - run.updatedAt) / 1000) : undefined,
    remaining: !queued && !finished(run.stage) && run.deadlineAt != null
      ? Math.max(0, Math.ceil((run.deadlineAt - current) / 1000)) : undefined,
  };
}
