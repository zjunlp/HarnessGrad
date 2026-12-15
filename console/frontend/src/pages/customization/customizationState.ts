import type { Run, Stage } from '../../../../../customization/contract';

export const finished = (stage: Stage) => stage === 'ready' || stage === 'unchanged' || stage === 'waiting'
  || stage === 'failed' || stage === 'cancelled' || stage === 'paused';

export const canResume = (run: Run) => run.resumable === true && (run.stage === 'paused' || run.stage === 'failed');

// A pause, resume, event and fallback read can cross in flight. A completed
// stream can start again on the same run ID after a pause or interruption.
export function newest(current?: Run, next?: Run) {
  if (!current || !next) return current ?? next;
  if (current.id !== next.id) return current;
  if (next.updatedAt !== current.updatedAt) return next.updatedAt > current.updatedAt ? next : current;
  if (next.activities.length !== current.activities.length) return next.activities.length > current.activities.length ? next : current;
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
