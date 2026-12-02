import { useEffect, useState } from 'react';
import { getJson } from '../../core/http';

export type Numeric = number | string | null;
export type RunKind = '' | 'study' | 'eval' | 'unknown';

export interface RunMetrics {
  model_in_loop?: boolean | null;
  calls?: Numeric;
  calls_per_task?: Numeric;
}

export interface RunSummary extends RunMetrics {
  id: string;
  kind?: RunKind;
  pretty?: string | null;
  tail?: string | null;
  dataset?: string | null;
  pool?: string | null;
  harness?: string | null;
  agent_model?: string | null;
  improver?: string | null;
  improver_harness?: string | null;
  improver_version?: string | null;
  stamp?: string | null;
  harness_sha?: string | null;
  status?: string | null;
  steps?: Numeric;
  rounds?: Numeric;
  best?: Numeric;
  best_round?: Numeric;
  n_tasks?: Numeric;
  jobs?: Numeric;
  trials?: Numeric;
  invalid?: Numeric;
  launch_exit_code?: Numeric;
  mtime?: string | null;
  has_curve?: boolean;
  curve_state?: string | null;
  curve_errors?: Numeric;
  progress?: { round?: Numeric; done?: Numeric } | null;
}

export interface RunRound extends RunMetrics {
  round: Numeric;
  score?: Numeric;
  n_scored?: Numeric;
  tokens?: Numeric;
  harness_sha?: string | null;
}

export interface RunDetail {
  row?: RunSummary;
  rounds?: RunRound[];
  method?: string | null;
  bad_points?: Numeric;
  curve_state?: string | null;
  curve_errors?: Numeric;
}

export interface RunFilters {
  dataset: string;
  harness: string;
  status: string;
  search: string;
}

export const EMPTY_FILTERS: RunFilters = { dataset: '', harness: '', status: '', search: '' };

export function finite(value?: Numeric): number | null {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function formatNumber(value?: Numeric, digits = 3): string {
  return finite(value)?.toFixed(digits) ?? '—';
}

export function formatInt(value?: Numeric): string {
  const number = finite(value);
  return number === null ? '—' : String(Math.trunc(number));
}

export function formatCount(value?: Numeric): string {
  const number = finite(value);
  if (number === null) return '—';
  if (Math.abs(number) >= 1e6) return (number / 1e6).toFixed(1) + 'M';
  if (Math.abs(number) >= 1e3) return (number / 1e3).toFixed(1) + 'k';
  return formatInt(number);
}

export function formatCalls(value?: Numeric): string {
  const number = finite(value);
  return number === null ? '—' : number.toFixed(number >= 1 ? 1 : 2);
}

export function runHref(id?: string | null): string {
  return id ? '/#/runs/' + encodeURIComponent(id) : '/#/runs';
}

export function versionHref(id: string, round?: Numeric): string {
  const path = '/#/harness/' + encodeURIComponent(id);
  const number = finite(round);
  return number === null ? path : path + '/' + encodeURIComponent(number);
}

export function apiRunPath(id: string): string {
  return '/api/runs/' + encodeURIComponent(id);
}

export function runFromHash(hash: string): string | null {
  const match = /^#\/?runs\/(.+)$/.exec(hash);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function rowLabel(row: RunSummary): string {
  const label = row.pretty || row.id;
  const prefix = row.dataset ? row.dataset + ' · ' : '';
  return prefix && label.startsWith(prefix) ? label.slice(prefix.length) : label;
}

export function metaAgentLabel(row: RunSummary, detailed = false): string {
  const harness = row.improver_harness;
  const version = detailed && harness && row.improver_version;
  return [version ? harness + ' ' + version : harness, row.improver].filter(Boolean).join(' + ');
}

export function matchesFilters(row: RunSummary, filters: RunFilters): boolean {
  const search = filters.search.trim().toLowerCase();
  return (!filters.dataset || row.dataset === filters.dataset)
    && (!filters.harness || row.harness === filters.harness)
    && (!filters.status || row.status === filters.status)
    && (!search || [row.id, row.tail, row.pretty, row.improver, row.improver_harness, row.harness, row.dataset]
      .some(value => String(value ?? '').toLowerCase().includes(search)));
}

type Loaded<T> = { path: string; revision: number } & ({ data: T; error?: never } | { error: Error; data?: never });

export function useRunsResource<T>(path: string | null, revision = 0) {
  const [result, setResult] = useState<Loaded<T> | null>(null);
  useEffect(() => {
    if (!path) return;
    const request = new AbortController();
    const timeout = window.setTimeout(() => {
      setResult({ path, revision, error: new Error('Request timed out') });
      request.abort();
    }, 20_000);
    getJson<T>(path, { signal: request.signal }).then(
      data => {
        if (!request.signal.aborted) setResult({ path, revision, data });
      },
      (error: unknown) => {
        if (!request.signal.aborted) {
          setResult({ path, revision, error: error instanceof Error ? error : new Error(String(error)) });
        }
      },
    ).finally(() => window.clearTimeout(timeout));
    return () => {
      window.clearTimeout(timeout);
      request.abort();
    };
  }, [path, revision]);
  return {
    current: result?.path === path && result.revision === revision ? result : null,
    last: result,
  };
}

export function useRunsJson<T>(path: string | null, revision = 0): Loaded<T> | null {
  return useRunsResource<T>(path, revision).current;
}
