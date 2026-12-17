import type { Run, Stage } from '../../../../../customization/contract';

export const finished = (stage: Stage) => stage === 'ready' || stage === 'unchanged' || stage === 'waiting'
  || stage === 'failed' || stage === 'cancelled' || stage === 'paused';

export const canResume = (run: Run) => run.resumable === true && (run.stage === 'paused' || run.stage === 'failed');

export const needsCriteriaReview = (run?: Run) => run?.stage === 'waiting' && !!run.conversation?.messages.some(
  item => item.checkCriteria && item.revision === run.conversation?.revision,
);

export const canMessage = (run: Run) => !run.conversation?.nextRunId && !needsCriteriaReview(run) &&
  (run.stage === 'waiting' || canResume(run) || !finished(run.stage));

type RunEventState = { run: Run; sequence: number };

export function applyRunEvent(frame: unknown, id: string, previous?: RunEventState): RunEventState | undefined {
  if (!frame || typeof frame !== 'object') return;
  const { kind, sequence, from, activities, changes, unset, id: runId } = frame as Record<string, unknown>;
  if (runId !== id || !Array.isArray(activities)) return;
  if (kind !== 'delta') return { run: frame as Run, sequence: 0 };
  if (!previous || previous.run.id !== id || sequence !== previous.sequence + 1 || from !== previous.run.activities.length
    || !changes || typeof changes !== 'object' || Array.isArray(changes)
    || !Array.isArray(unset) || unset.some(key => typeof key !== 'string')) return;
  const run = {
    ...previous.run,
    ...changes,
    activities: activities.length ? [...previous.run.activities, ...activities] : previous.run.activities,
  };
  for (const key of unset) delete (run as unknown as Record<string, unknown>)[key];
  return { run, sequence };
}

// A pause, resume, event and fallback read can cross in flight. A completed
// stream can start again on the same run ID after a pause or interruption.
export function newest(current?: Run, next?: Run) {
  if (!current || !next) return current ?? next;
  if (current.id !== next.id) return current;
  if (next.updatedAt !== current.updatedAt) return next.updatedAt > current.updatedAt ? next : current;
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
    if (before.id === after.id && before.state !== after.state)
      return rank[before.state] > rank[after.state] ? current : next;
  }
  if (finished(current.stage) !== finished(next.stage)) return finished(current.stage) ? current : next;
  if (current.stage === 'pausing' && !finished(next.stage)) return current;
  return next;
}

export function elapsedTime(run: Run, now: number) {
  if (run.stage === 'queued' && run.resumedAt == null) return run.elapsedMs ?? 0;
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
