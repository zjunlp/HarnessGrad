import { useEffect, useEffectEvent, useState } from 'react';
import { ApiError, asRecord, postJson } from '../../core/http';
import { usePollingResource } from '../../core/resources';
import type { Run, Stage } from '../../../../../customization/contract';
import { canResume, finished, newest } from './previewState';
export { finished };

export const previewHref = '/domain.html?preview=1';
export const runHref = (id: string) => previewHref + '&run=' + encodeURIComponent(id);
export const statusPath = '/api/preview/status';
export const runsPath = '/api/preview/runs';
export type RunControl = 'pause' | 'resume' | 'cancel';

export function problem(reason: unknown, fallback: string) {
  const message = reason instanceof ApiError && asRecord(reason.payload)?.message;
  return typeof message === 'string' && message.trim() ? message : fallback;
}

export function stageLabel(stage: Stage, t: (en: string, zh: string) => string) {
  return {
    queued: t('Queued', '排队中'),
    pausing: t('Pausing', '正在暂停'),
    paused: t('Paused', '已暂停'),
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

export function usePreviewRun(id: string, initial?: Run) {
  const path = runsPath + '/' + encodeURIComponent(id);
  const [snapshot, setSnapshot] = useState(initial);
  const [pollOnly, setPollOnly] = useState(typeof EventSource === 'undefined');
  const [pending, setPending] = useState<RunControl>();
  const [controlError, setControlError] = useState<Error>();
  const [activating, setActivating] = useState(false);
  const [activationError, setActivationError] = useState<Error>();
  const query = usePollingResource<Run>(path, pollOnly ? 1800 : 0, {
    enabled: !snapshot || pollOnly,
    timeoutMs: 12000,
    shouldPoll: (data, error) => {
      const current = newest(data, snapshot);
      return (!current || !finished(current.stage)) && !(error instanceof ApiError && error.status === 404);
    },
  });
  const run = newest(query.data, snapshot);
  const follow = Boolean(run && !finished(run.stage) && !pollOnly);
  const stale = useEffectEvent((update: Run) => newest(run, update) !== update);
  useEffect(() => {
    if (!follow) return;
    const events = new EventSource(path + '/events');
    let closed = false;
    const fallback = () => {
      if (closed) return;
      closed = true;
      events.close();
      setPollOnly(true);
    };
    events.onerror = fallback;
    events.onmessage = event => {
      if (closed) return;
      try {
        const update: Run = JSON.parse(event.data);
        if (update.id !== id) return fallback();
        if (stale(update)) {
          if (finished(update.stage)) fallback();
          return;
        }
        if (finished(update.stage)) {
          closed = true;
          events.close();
        }
        setSnapshot(previous => newest(previous, update));
      } catch {
        fallback();
      }
    };
    return () => { closed = true; events.close(); };
  }, [follow, path, id]);

  async function control(action: RunControl) {
    if (pending || !run || run.stage === 'pausing') return;
    if (action === 'resume' ? !canResume(run) : finished(run.stage)) return;
    setPending(action);
    setControlError(undefined);
    try {
      const update = await postJson<Run>(path + '/' + action, {});
      if (update.id !== id) throw new Error();
      setSnapshot(previous => newest(previous, update));
      if (action === 'resume') {
        setPollOnly(typeof EventSource === 'undefined');
        query.refresh();
      }
    } catch (error) {
      setControlError(error instanceof Error ? error : new Error());
      setPollOnly(true);
      query.refresh();
    } finally {
      setPending(undefined);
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

  return { run, control, pending, controlError, activate, activating, activationError, error: query.error, refresh: query.refresh };
}
