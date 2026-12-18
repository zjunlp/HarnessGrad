import { useEffect, useState } from 'react';
import { ApiError, asRecord, getJson, postJson } from '../../core/http';
import { usePollingResource } from '../../core/resources';
import { navigate } from '../../core/navigation';
import type { Run, Stage } from '../../../../../customization/contract';
import { applyRunEvent, canResume, finished, newest } from './customizationState';
import { beginMessage, completeMessage } from './customizationOperations';
export { finished };

export const customizationHref = '/domain.html';
export const runHref = (id: string) => customizationHref + '?run=' + encodeURIComponent(id);
export const statusPath = '/api/customization/status';
export const settingsPath = '/api/customization/settings';
export const settingsSaved = 'customization-settings-saved';
export const catalogChanged = 'customization-catalog-changed';
export const nativeSearchTested = 'customization-native-search-tested';
export const projectStatusPath = (runId: string) => statusPath + '?runId=' + encodeURIComponent(runId);
export const runsPath = '/api/customization/runs';
export type RunControl = 'pause' | 'resume' | 'cancel';

export function serviceUnavailable(error: unknown) {
  return error instanceof ApiError && error.status === 503;
}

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
    unchanged: t('Starting version assessed', '起始版评测结束'),
    ready: t('Complete', '已完成'),
    failed: t('Failed', '运行失败'),
    cancelled: t('Cancelled', '已取消'),
  }[stage];
}

function validSnapshot(run: Run, id: string) {
  return run?.id === id && Number.isFinite(run.updatedAt) && Array.isArray(run.activities)
    && Boolean(stageLabel(run.stage, en => en));
}

export async function postMessageToRun(id: string, text: string, signal: AbortSignal) {
  const receipt = beginMessage(id, text);
  const update = await postJson<Run>(runsPath + '/' + encodeURIComponent(id) + '/messages',
    { operationId: receipt.id, text }, { signal });
  const delivered = update?.conversation?.messages.some(message => message.runId === id && message.text === text &&
    (message.id === receipt.id || (update.conversation?.nextRunId && message.state === 'applied')));
  if (!validSnapshot(update, id) || !delivered) throw new Error('Invalid message receipt');
  completeMessage(receipt.id);
  return update;
}

function observeRun(run: Run) {
  return !run.conversation?.nextRunId && (!finished(run.stage) || canResume(run) || run.stage === 'waiting');
}

export function useCustomizationRun(id: string, initial?: Run) {
  const path = runsPath + '/' + encodeURIComponent(id);
  const [snapshot, setSnapshot] = useState(initial);
  const [fallback, setFallback] = useState(false);
  const [pending, setPending] = useState<RunControl>();
  const [controlError, setControlError] = useState<Error>();
  const [activating, setActivating] = useState(false);
  const [activationError, setActivationError] = useState<Error>();
  // A stream can stall without raising onerror. Reconcile from the durable
  // record even while connected, and notice resumes made in another tab.
  const query = usePollingResource<Run>(path, fallback ? 1800 : 15000, {
    enabled: !snapshot || observeRun(snapshot),
    timeoutMs: 12000,
    load: async (url, signal, { data }) => {
      const fresh = await getJson<Run>(url, { signal, cache: 'no-store' });
      if (!validSnapshot(fresh, id)) throw new Error('Invalid run snapshot');
      return newest(data, fresh)!;
    },
    shouldPoll: (data, error) => {
      const current = newest(data, snapshot);
      return (!current || observeRun(current))
        && !(error instanceof ApiError && error.status === 404) && (Boolean(current) || !serviceUnavailable(error));
    },
  });
  const run = newest(query.data, snapshot);
  const follow = Boolean(run && !finished(run.stage));
  const observe = Boolean(run && observeRun(run));
  const { refresh } = query;
  useEffect(() => {
    if (!observe) return;
    const wake = () => { if (!document.hidden) refresh(); };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [observe, refresh]);

  useEffect(() => {
    if (!follow || typeof EventSource === 'undefined') {
      setFallback(follow);
      return;
    }
    let stream: EventSource | undefined;
    let retry: number | undefined;
    function connect() {
      function disconnected() {
        stream?.close();
        stream = undefined;
        setFallback(true);
        retry = window.setTimeout(connect, 5000);
      }
      try {
        const events = new EventSource(path + '/events?delta=1');
        // Apply deltas only to this connection's preceding event. A poll can
        // finish in the meantime, and a new stream starts at a fresh snapshot.
        let current: ReturnType<typeof applyRunEvent>;
        stream = events;
        events.onerror = () => { if (stream === events) disconnected(); };
        events.onmessage = event => {
          if (stream !== events) return;
          try {
            const next = applyRunEvent(JSON.parse(event.data), id, current);
            if (!next || !validSnapshot(next.run, id)) return disconnected();
            current = next;
            setSnapshot(previous => newest(previous, next.run));
            setFallback(false);
            if (finished(next.run.stage)) {
              events.close();
              stream = undefined;
            }
          } catch {
            disconnected();
          }
        };
      } catch {
        disconnected();
      }
    }
    connect();
    return () => {
      window.clearTimeout(retry);
      stream?.close();
      stream = undefined;
    };
  }, [follow, path, id]);

  async function control(action: RunControl) {
    if (pending || !run || run.stage === 'pausing') return;
    if (action === 'resume' ? !canResume(run) : finished(run.stage)) return;
    setPending(action);
    setControlError(undefined);
    try {
      const update = await postJson<Run>(path + '/' + action, {});
      if (!validSnapshot(update, id)) throw new Error();
      setSnapshot(previous => newest(previous, update));
    } catch (error) {
      setControlError(error instanceof Error ? error : new Error());
      query.refresh();
    } finally {
      setPending(undefined);
    }
  }

  async function sendMessage(text: string, signal: AbortSignal) {
    const update = await postMessageToRun(id, text, signal);
    setSnapshot(previous => newest(previous, update));
  }

  async function activate() {
    if (!run || activating || run.active || (run.stage !== 'ready' && run.stage !== 'unchanged')) return;
    setActivating(true);
    setActivationError(undefined);
    try {
      const update = await postJson<Run>(path + '/activate', {});
      const selectedId = run.stage === 'unchanged' && run.baselineId ? run.baselineId : id;
      if (update.id !== selectedId || !update.active) throw new Error();
      if (selectedId !== id) {
        await navigate(runHref(selectedId));
        return;
      }
      setSnapshot(update);
    } catch (error) {
      setActivationError(error instanceof Error ? error : new Error());
    } finally {
      setActivating(false);
    }
  }

  return { run, control, pending, controlError, sendMessage, activate, activating, activationError,
    error: !run || observe ? query.error : null, refresh };
}
