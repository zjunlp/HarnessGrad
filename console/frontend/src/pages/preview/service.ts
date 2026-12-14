import { useEffect, useState } from 'react';
import { ApiError, asRecord, postJson } from '../../core/http';
import { usePollingResource } from '../../core/resources';
import type { Run, Stage } from '../../../../../customization/contract';

export const previewHref = '/domain.html?preview=1';
export const runHref = (id: string) => previewHref + '&run=' + encodeURIComponent(id);
export const statusPath = '/api/preview/status';
export const runsPath = '/api/preview/runs';
export const finished = (stage: Stage) => stage === 'ready' || stage === 'unchanged' || stage === 'waiting'
  || stage === 'failed' || stage === 'cancelled';

export function problem(reason: unknown, fallback: string) {
  const message = reason instanceof ApiError && asRecord(reason.payload)?.message;
  return typeof message === 'string' && message.trim() ? message : fallback;
}

export function stageLabel(stage: Stage, t: (en: string, zh: string) => string) {
  return {
    queued: t('Queued', '排队中'),
    planning: t('Reviewing requirements', '正在梳理需求'),
    baseline: t('Trying the original version', '正在试用原版'),
    designing: t('Preparing changes', '正在准备改动'),
    comparing: t('Comparing answers', '正在对比回答'),
    improving: t('Revising the candidate', '正在修订候选版本'),
    validating: t('Checking additional cases', '正在验证新用例'),
    packaging: t('Checking the package', '正在检查交付包'),
    waiting: t('Needs your input', '等待你补充信息'),
    unchanged: t('Original retained', '保留原版'),
    ready: t('Complete', '已完成'),
    failed: t('Failed', '运行失败'),
    cancelled: t('Cancelled', '已取消'),
  }[stage];
}

// A cancel response, the event stream and a fallback read can cross in flight.
function newest(current?: Run, next?: Run) {
  if (!current || !next) return current ?? next;
  if (finished(current.stage) !== finished(next.stage)) return finished(current.stage) ? current : next;
  if (next.updatedAt === current.updatedAt) return next.activities.length >= current.activities.length ? next : current;
  return next.updatedAt >= current.updatedAt ? next : current;
}

export function usePreviewRun(id: string, initial?: Run) {
  const path = runsPath + '/' + encodeURIComponent(id);
  const [snapshot, setSnapshot] = useState(initial);
  const [pollOnly, setPollOnly] = useState(typeof EventSource === 'undefined');
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<Error>();
  const [activating, setActivating] = useState(false);
  const [activationError, setActivationError] = useState<Error>();
  const query = usePollingResource<Run>(path, pollOnly ? 1800 : 0, {
    enabled: !snapshot || pollOnly && !finished(snapshot.stage),
    timeoutMs: 12000,
    shouldPoll: (run, error) => (!run || !finished(run.stage))
      && !(error instanceof ApiError && error.status === 404),
  });
  const run = newest(query.data, snapshot);
  const follow = Boolean(run && !finished(run.stage) && !pollOnly);
  useEffect(() => {
    if (!follow) return;
    const events = new EventSource(path + '/events');
    const fallback = () => {
      events.close();
      setPollOnly(true);
    };
    events.onerror = fallback;
    events.onmessage = event => {
      try {
        const update: Run = JSON.parse(event.data);
        if (update.id !== id) return fallback();
        if (finished(update.stage)) events.close();
        setSnapshot(previous => newest(previous, update));
      } catch {
        fallback();
      }
    };
    return () => events.close();
  }, [follow, path, id]);

  async function cancel() {
    if (cancelling || !run || finished(run.stage)) return;
    setCancelling(true);
    setCancelError(undefined);
    try {
      const update = await postJson<Run>(path + '/cancel', {});
      setSnapshot(previous => newest(previous, update));
    } catch (error) {
      setCancelError(error instanceof Error ? error : new Error());
      setPollOnly(true);
    } finally {
      setCancelling(false);
    }
  }

  async function activate() {
    if (!run || activating || run.active || (run.stage !== 'ready' && run.stage !== 'unchanged')) return;
    setActivating(true);
    setActivationError(undefined);
    try {
      const update = await postJson<Run>(path + '/activate', {});
      if (update.id !== id || !update.active) throw new Error();
      setSnapshot(update);
    } catch (error) {
      setActivationError(error instanceof Error ? error : new Error());
    } finally {
      setActivating(false);
    }
  }

  return { run, cancel, cancelling, cancelError, activate, activating, activationError, error: query.error, refresh: query.refresh };
}
