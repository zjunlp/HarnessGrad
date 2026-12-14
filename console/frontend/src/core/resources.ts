import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import { getJson } from './http';

interface ResourceOptions<T> {
  cache?: boolean;
  enabled?: boolean;
  timeoutMs?: number;
  load?: (url: string, signal: AbortSignal, context: { data: T | undefined; polling: boolean }) => Promise<T>;
}

interface PollingOptions<T> extends ResourceOptions<T> {
  idleIntervalMs?: number;
  shouldPoll?: (data: T | undefined, error: Error | null) => boolean;
}

interface Snapshot<T> {
  url: string;
  revision: number;
  data: T | undefined;
  error: Error | null;
  pending: boolean;
}

interface LastValue<T> {
  url: string;
  data: T;
}

const CACHE_LIMIT = 64;
const cache = new Map<string, unknown>();

function cacheValue(url: string, data: unknown) {
  cache.delete(url);
  cache.set(url, data);
  if (cache.size > CACHE_LIMIT) {
    const first = cache.keys().next();
    if (!first.done) cache.delete(first.value);
  }
}

function useReadResource<T>(url: string | null, intervalMs: number, options: PollingOptions<T>) {
  const { cache: useCache = false, enabled = true, timeoutMs, idleIntervalMs = 0 } = options;
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot<T>>();
  const [latest, setLatest] = useState<LastValue<T>>();
  const current = snapshot?.url === url ? snapshot : undefined;
  const data = current ? current.data : useCache && url !== null ? cache.get(url) as T | undefined : undefined;
  const pending = enabled && url !== null && (current?.revision !== revision || current.pending);
  const startWith = useEffectEvent(() => data);
  const shouldPoll = useEffectEvent((value: T | undefined, error: Error | null) => options.shouldPoll?.(value, error) ?? true);
  const load = useEffectEvent((path: string, signal: AbortSignal, data: T | undefined, polling: boolean) => options.load
    ? options.load(path, signal, { data, polling }) : getJson<T>(path, { signal }));
  const refresh = useCallback(() => setRevision(value => value + 1), []);

  useEffect(() => {
    if (!enabled || url === null) return;
    const path = url;
    let data = startWith();
    if (data !== undefined) {
      const displayed = { url: path, data };
      setLatest(previous => previous?.url === path && previous.data === displayed.data ? previous : displayed);
    }
    let request: AbortController | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let nextPoll: ReturnType<typeof setTimeout> | undefined;
    let error: Error | null = null;

    function poll() {
      if (request || (!idleIntervalMs && !shouldPoll(data, error))) return;
      if (document.hidden) nextPoll = setTimeout(poll, idleIntervalMs || intervalMs);
      else read(true);
    }

    function resume() {
      if (document.hidden || request) return;
      clearTimeout(nextPoll);
      poll();
    }

    function read(polling = false) {
      const controller = new AbortController();
      request = controller;
      setSnapshot({ url: path, revision, data, error, pending: true });

      function settle(failure: Error | null, result?: T) {
        // A timed-out or retired request can still settle despite its abort signal.
        if (request !== controller) return;
        request = undefined;
        clearTimeout(deadline);
        error = failure;
        if (error === null) {
          data = result;
          if (data !== undefined) {
            if (useCache) cacheValue(path, data);
            setLatest({ url: path, data });
          }
        }
        setSnapshot({ url: path, revision, data, error, pending: false });
        const delay = shouldPoll(data, error) ? intervalMs : idleIntervalMs;
        if (delay > 0) nextPoll = setTimeout(poll, delay);
      }

      if (timeoutMs) {
        deadline = setTimeout(() => {
          controller.abort();
          settle(new Error('Request timed out'));
        }, timeoutMs);
      }
      void load(path, controller.signal, data, polling).then(
        result => settle(null, result),
        error => settle(error instanceof Error ? error : new Error(String(error))),
      );
    }

    read();
    if (idleIntervalMs) document.addEventListener('visibilitychange', resume);
    return () => {
      if (idleIntervalMs) document.removeEventListener('visibilitychange', resume);
      request?.abort();
      request = undefined;
      clearTimeout(deadline);
      clearTimeout(nextPoll);
    };
  }, [enabled, idleIntervalMs, intervalMs, revision, timeoutMs, url, useCache]);

  return {
    data,
    loading: pending && data === undefined,
    refreshing: pending && data !== undefined,
    error: current?.revision === revision ? current.error : null,
    refresh,
    // Consumers that deliberately preserve the layout may retain the previous key while loading.
    previous: latest?.url === url ? undefined : latest,
  };
}

export function useResource<T>(url: string | null, options: ResourceOptions<T> = {}) {
  return useReadResource<T>(url, 0, options);
}

export function usePollingResource<T>(url: string | null, intervalMs: number, options: PollingOptions<T> = {}) {
  return useReadResource<T>(url, intervalMs, options);
}
