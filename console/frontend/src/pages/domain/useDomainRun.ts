import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, getJson, postJson } from '../../core/http';
import { usePollingResource } from '../../core/resources';
import { apiRunPath, type RunDetail } from './model';

export type RunError = { request: unknown };
type RunAction = 'resume' | 'pause' | 'retry-reference' | 'add-reference';
type LoadState = 'loading' | 'ready' | 'failed';

export function useDomainRun(runId: string, initialDetail: RunDetail | undefined, onRunChange: (detail: RunDetail) => void) {
  const path = apiRunPath(runId);
  const [detail, setDetail] = useState<RunDetail | null>(initialDetail ?? null);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [error, setError] = useState<RunError | null>(null);
  const [busy, setBusy] = useState(false);
  const latest = useRef<RunDetail | null>(null);
  const callback = useRef(onRunChange);
  const action = useRef<symbol | null>(null);
  const manual = useRef(false);
  const seen = useRef<RunDetail | undefined>(undefined);

  const read = usePollingResource<RunDetail>(path, 2500, {
    enabled: !busy,
    shouldPoll: (run, error) => !(error instanceof ApiError && error.status === 404) &&
      (!run || run.active || (Boolean(run.job) && run.command?.status !== 'paused')),
    async load(url, signal) {
      const previous = latest.current;
      if (!previous?.detail_revision || manual.current) return getJson<RunDetail>(url, { signal });
      const summary = await getJson<RunDetail>(url + '/summary', { signal });
      if (summary.detail_revision !== previous.detail_revision || summary.active !== previous.active ||
          summary.command?.status !== previous.command?.status ||
          summary.command?.action !== previous.command?.action ||
          summary.command?.error_code !== previous.command?.error_code) {
        return getJson<RunDetail>(url, { signal });
      }
      return { ...previous, ...summary };
    },
  });
  const { data, error: readError, refresh: requestRefresh } = read;

  useEffect(() => { callback.current = onRunChange; }, [onRunChange]);
  useEffect(() => () => { action.current = null; }, []);

  const receive = useCallback((next: RunDetail) => {
    latest.current = next;
    setDetail(next);
    setLoadState('ready');
    callback.current(next);
  }, []);

  useEffect(() => {
    const arrived = data && data !== seen.current;
    seen.current = data;
    if (action.current !== null) return;
    if (arrived && !readError) {
      if (manual.current || !latest.current) setError(null);
      manual.current = false;
      receive(data);
    } else if (readError && (manual.current || !latest.current)) {
      if (!latest.current) setLoadState('failed');
      manual.current = false;
      setError({ request: readError });
    }
  }, [data, readError, receive]);

  function refresh() {
    if (action.current || read.loading || read.refreshing) return;
    manual.current = true;
    if (!latest.current) setLoadState('loading');
    requestRefresh();
  }

  async function writeRun(kind: RunAction | 'rename', body: Record<string, unknown>) {
    const current = latest.current;
    if (!current || action.current) return false;
    if (kind !== 'rename' && (kind === 'pause' ? !current.active : current.active)) return false;
    const write = Symbol();
    action.current = write;
    manual.current = false;
    if (kind !== 'rename') setError(null);
    setBusy(true);
    try {
      const next = await postJson<RunDetail>(path + '/' + kind, body);
      if (action.current !== write) return false;
      receive(next);
      return true;
    } catch (request) {
      if (action.current === write && kind !== 'rename') setError({ request });
      return false;
    } finally {
      if (action.current === write) {
        action.current = null;
        setBusy(false);
      }
    }
  }

  const act = (kind: RunAction, body: Record<string, unknown>) => writeRun(kind, body);
  const rename = (title: string) => writeRun('rename', { title });

  return { detail, error, busy, loadState, refresh, act, rename, reading: read.loading || read.refreshing };
}
