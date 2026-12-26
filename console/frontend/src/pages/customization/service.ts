import { useEffect, useRef, useState } from 'react';
import { ApiError, asRecord, getJson, postJson } from '../../core/http';
import { usePollingResource } from '../../core/resources';
import { navigate } from '../../core/navigation';
import type { Run, Stage } from '../../../../../customization/contract';
import {
  applyRunEvent, canResume, finished, isAuthChangeEvent, meetsAuthFloor, newest,
  recordAuthFloor, selectVisibleRun, type SourceAuthFloor,
} from './customizationState';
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

export type MessageOptions = {
  allowOutboundSearch?: boolean;
  resolvesClarification?: boolean;
};

export type ActivateOptions = {
  bare?: boolean;
  expectedSelection?: string | null;
  expectedArchiveSha256?: string;
};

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

export async function postMessageToRun(
  id: string,
  text: string,
  signal: AbortSignal,
  options: MessageOptions = {},
) {
  const receipt = beginMessage(id, text, options);
  const body: Record<string, unknown> = { operationId: receipt.id, text };
  if (options.allowOutboundSearch) body.allowOutboundSearch = true;
  if (options.resolvesClarification === false) body.resolvesClarification = false;
  const update = await postJson<Run>(runsPath + '/' + encodeURIComponent(id) + '/messages', body, { signal });
  const delivered = update?.conversation?.messages.some(message => message.runId === id && message.text === text &&
    message.id === receipt.id && Boolean(message.allowOutboundSearch) === Boolean(options.allowOutboundSearch) &&
    (message.resolvesClarification !== false) === (options.resolvesClarification !== false));
  if (!validSnapshot(update, id) || !delivered) throw new Error('Invalid message receipt');
  completeMessage(receipt.id);
  return update;
}

export async function activateRun(
  id: string,
  options: ActivateOptions = {},
  signal?: AbortSignal,
) {
  const body: Record<string, unknown> = {};
  if (options.bare) body.bare = true;
  if (options.expectedSelection !== undefined) body.expectedSelection = options.expectedSelection;
  if (options.expectedArchiveSha256 !== undefined) body.expectedArchiveSha256 = options.expectedArchiveSha256;
  return postJson<Run>(runsPath + '/' + encodeURIComponent(id) + '/activate', body, signal ? { signal } : undefined);
}

function observeRun(run: Run) {
  return !run.conversation?.nextRunId && (!finished(run.stage) || canResume(run) || run.stage === 'waiting');
}

function mergeSnapshot(previous: Run | undefined, next: Run): Run {
  if (previous?.viewMeta && next.viewMeta && previous.viewMeta.source !== next.viewMeta.source) {
    return next;
  }
  return newest(previous, next) ?? next;
}

export function useCustomizationRun(id: string, initial?: Run) {
  const path = runsPath + '/' + encodeURIComponent(id);
  const [snapshot, setSnapshot] = useState(initial);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const prevIdRef = useRef(id);
  const lastSourceRef = useRef<string | undefined>(initial?.viewMeta?.source);
  const minAuthGenRef = useRef<Map<string, SourceAuthFloor>>(new Map());
  if (prevIdRef.current !== id) {
    prevIdRef.current = id;
    lastSourceRef.current = initial?.viewMeta?.source;
    minAuthGenRef.current = new Map();
  }
  if (initial?.viewMeta) {
    recordAuthFloor(initial.viewMeta, minAuthGenRef.current);
  }
  const [fallback, setFallback] = useState(false);
  const [pending, setPending] = useState<RunControl>();
  const [controlError, setControlError] = useState<Error>();
  const [activating, setActivating] = useState(false);
  const [activationError, setActivationError] = useState<Error>();

  function acceptUpdate(next: Run): boolean {
    if (next.viewMeta) {
      if (!meetsAuthFloor(next.viewMeta, minAuthGenRef.current)) return false;
      lastSourceRef.current = next.viewMeta.source;
      recordAuthFloor(next.viewMeta, minAuthGenRef.current);
    }
    return true;
  }

  // A stream can stall without raising onerror. Reconcile from the durable
  // record even while connected, and notice resumes or post-completion auth
  // changes made in another tab or CLI. Keep enabled=true so refresh() always
  // fetches on auth_changed, while shouldPoll restricts periodic timers to
  // non-terminal/observable runs.
  const query = usePollingResource<Run>(path, fallback ? 1800 : 15000, {
    enabled: true,
    timeoutMs: 12000,
    load: async (url, signal, { data }) => {
      const fresh = await getJson<Run>(url, { signal, cache: 'no-store' });
      if (!validSnapshot(fresh, id)) throw new Error('Invalid run snapshot');
      if (fresh.viewMeta && !meetsAuthFloor(fresh.viewMeta, minAuthGenRef.current)) {
        const current = selectVisibleRun(data, snapshotRef.current, lastSourceRef.current);
        if (current) return current;
        throw new Error('Stale run snapshot');
      }
      if (fresh.viewMeta) {
        lastSourceRef.current = fresh.viewMeta.source;
        recordAuthFloor(fresh.viewMeta, minAuthGenRef.current);
      }
      setSnapshot(prev => mergeSnapshot(prev, fresh));
      return selectVisibleRun(data, fresh, lastSourceRef.current)!;
    },
    shouldPoll: (data, error) => {
      const current = selectVisibleRun(data, snapshotRef.current, lastSourceRef.current);
      return (!current || observeRun(current))
        && !(error instanceof ApiError && error.status === 404) && (Boolean(current) || !serviceUnavailable(error));
    },
  });
  const run = selectVisibleRun(query.data, snapshot, lastSourceRef.current);
  const follow = Boolean(run && !finished(run.stage));
  const followRef = useRef(follow);
  followRef.current = follow;
  const subscribe = Boolean(run);
  const observe = Boolean(run && observeRun(run));
  const { refresh } = query;
  useEffect(() => {
    if (!follow) setFallback(false);
  }, [follow]);
  useEffect(() => {
    if (!subscribe) return;
    const wake = () => { if (!document.hidden) refresh(); };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [subscribe, refresh]);

  useEffect(() => {
    if (!subscribe || typeof EventSource === 'undefined') {
      setFallback(followRef.current);
      return;
    }
    let stream: EventSource | undefined;
    let retry: number | undefined;
    let reconnecting = false;
    function connect() {
      function disconnected() {
        stream?.close();
        stream = undefined;
        reconnecting = true;
        setFallback(followRef.current);
        // Reconcile immediately on disconnect even for terminal runs so
        // post-completion revocations or service restarts are never missed.
        refresh();
        retry = window.setTimeout(connect, 5000);
      }
      try {
        const events = new EventSource(path + '/events?delta=1&keepAlive=1');
        // Apply deltas only to this connection's preceding event. A poll can
        // finish in the meantime, and a new stream starts at a fresh snapshot.
        // Keep the connection open across terminal stages so post-completion
        // auth_changed controls (revoke/block/share/regrade) refresh live.
        let current: ReturnType<typeof applyRunEvent>;
        stream = events;
        events.onopen = () => {
          if (stream !== events) return;
          if (reconnecting) {
            reconnecting = false;
            refresh();
          }
        };
        events.onerror = () => { if (stream === events) disconnected(); };
        events.onmessage = event => {
          if (stream !== events) return;
          try {
            const parsed = JSON.parse(event.data);
            const authMeta = isAuthChangeEvent(parsed, id);
            if (authMeta) {
              current = undefined;
              if (authMeta.source) {
                lastSourceRef.current = authMeta.source;
                recordAuthFloor(authMeta, minAuthGenRef.current);
              }
              refresh();
              return;
            }
            const next = applyRunEvent(parsed, id, current);
            if (!next || !validSnapshot(next.run, id)) return disconnected();
            current = next;
            const nextMeta = next.run.viewMeta;
            if (nextMeta && !meetsAuthFloor(nextMeta, minAuthGenRef.current)) {
              // Keep stream delta baseline aligned while discarding delayed frames from UI state.
              return;
            }
            const prevSource = lastSourceRef.current;
            const sourceChanged = Boolean(prevSource && nextMeta?.source && prevSource !== nextMeta.source);
            if (nextMeta?.source) {
              lastSourceRef.current = nextMeta.source;
              recordAuthFloor(nextMeta, minAuthGenRef.current);
            }
            setSnapshot(previous => mergeSnapshot(previous, next.run));
            if (sourceChanged) refresh();
            setFallback(false);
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
  }, [subscribe, path, id, refresh]);

  async function control(action: RunControl) {
    if (pending || !run || run.stage === 'pausing') return;
    if (action === 'resume' ? !canResume(run) : finished(run.stage)) return;
    setPending(action);
    setControlError(undefined);
    try {
      const update = await postJson<Run>(path + '/' + action, {});
      if (!validSnapshot(update, id)) throw new Error();
      if (acceptUpdate(update)) setSnapshot(previous => mergeSnapshot(previous, update));
    } catch (error) {
      setControlError(error instanceof Error ? error : new Error());
      query.refresh();
    } finally {
      setPending(undefined);
    }
  }

  async function sendMessage(text: string, signal: AbortSignal, options?: MessageOptions) {
    const update = await postMessageToRun(id, text, signal, options);
    if (acceptUpdate(update)) setSnapshot(previous => mergeSnapshot(previous, update));
  }

  async function activate(options: ActivateOptions = {}) {
    if (!run || activating || run.active || (run.stage !== 'ready' && run.stage !== 'unchanged')) return;
    setActivating(true);
    setActivationError(undefined);
    const bare = options.bare ?? (run.versionKind === 'bare');
    try {
      const update = await activateRun(id, {
        ...(bare && { bare: true }),
        expectedSelection: options.expectedSelection !== undefined
          ? options.expectedSelection
          : (run.projectSelection?.id ?? null),
        ...(options.expectedArchiveSha256 !== undefined
          ? { expectedArchiveSha256: options.expectedArchiveSha256 }
          : run.delivery?.archiveSha256 ? { expectedArchiveSha256: run.delivery.archiveSha256 } : {}),
      });
      const selectedId = run.stage === 'unchanged' && !bare && run.baselineId ? run.baselineId : id;
      if (update.id !== selectedId || !update.active) throw new Error();
      if (selectedId !== id) {
        await navigate(runHref(selectedId));
        return;
      }
      if (acceptUpdate(update)) setSnapshot(update);
    } catch (error) {
      setActivationError(error instanceof Error ? error : new Error());
      query.refresh();
    } finally {
      setActivating(false);
    }
  }

  async function applyDirectControl(body: Record<string, unknown>) {
    setControlError(undefined);
    try {
      const update = await postJson<Run>(path + '/controls', body);
      if (validSnapshot(update, id) && acceptUpdate(update)) {
        setSnapshot(previous => mergeSnapshot(previous, update));
      }
      query.refresh();
    } catch (error) {
      setControlError(error instanceof Error ? error : new Error());
      query.refresh();
    }
  }

  async function runUserVerification() {
    setControlError(undefined);
    try {
      const result = await postJson<{ run: Run }>(path + '/user-verification', {});
      if (result?.run && validSnapshot(result.run, id) && acceptUpdate(result.run)) {
        setSnapshot(previous => mergeSnapshot(previous, result.run));
      }
      query.refresh();
    } catch (error) {
      setControlError(error instanceof Error ? error : new Error());
      query.refresh();
    }
  }

  return { run, control, pending, controlError, sendMessage, activate, activating, activationError,
    applyDirectControl, runUserVerification,
    error: !run || observe ? query.error : null, refresh };
}
