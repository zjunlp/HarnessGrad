import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, asRecord, getJson } from '../../core/http';

export interface SavedFile {
  path: string;
  size?: number | null;
}

export interface FileContents extends SavedFile {
  text?: string | null;
  truncated?: boolean;
  note?: string;
}

export interface RunRow {
  id: string;
  pretty?: string;
  dataset?: string;
  pool?: string;
  harness?: string;
  agent_model?: string;
  status?: string;
  curve_state?: string;
  curve_errors?: number;
  has_curve?: boolean;
  rounds?: number;
  mtime?: string;
  snapshot_rounds?: number[];
}

export interface RoundPoint {
  round: number;
  score?: number | null;
  traces?: number;
  has_state?: boolean;
  has_traces?: boolean;
  harness_sha?: string | null;
}

export interface RunList { rows?: RunRow[] }
export interface RunDetail { row: RunRow; rounds?: RoundPoint[] }
export interface Baseline {
  files?: SavedFile[];
  manifest?: { name?: string; version?: string; entrypoint?: string };
  sha_note?: string;
}

export interface ChangeStats {
  added?: number;
  removed?: number;
  from?: string;
  to?: string;
  files?: (string | (SavedFile & { added?: number; removed?: number }))[];
}

export interface RoundState {
  round?: number;
  patch?: string;
  has_patch?: boolean;
  patch_size?: number | null;
  stat?: ChangeStats | null;
  files?: SavedFile[];
  has_state?: boolean;
  traces?: number;
  verdicts?: number;
  has_traces?: boolean;
}

export interface RangeDiff {
  from?: number;
  to?: number;
  files?: string[];
  added?: number;
  removed?: number;
  diff?: string;
  error?: string;
  detail?: string;
}

export interface Explanation {
  degraded?: boolean;
  parse_error?: string;
  raw?: string;
  claim?: string;
  evidence?: string[];
  risk?: string;
  next?: string;
  model?: string;
  elapsed_ms?: number;
  cache_hit?: boolean;
  range?: { from: number; to: number };
}

export interface TraceTask {
  name: string;
  task_id: string;
  score?: number | null;
  steps?: number;
  trial?: number | string;
}

export interface TraceList { tasks?: TraceTask[] }
export interface TraceEvent extends Record<string, unknown> { kind?: string }
export interface TraceRecord {
  events?: TraceEvent[];
  score?: number | null;
  task_id?: string;
  trial?: number | string;
  verdict_kind?: string;
  detail?: string;
  truncated?: boolean;
  note?: string;
}

export type Translate = (english: string, chinese: string) => string;

interface ResponseState<T> {
  path: string;
  data?: T;
  error?: string;
}

export function useGet<T>(path: string | null) {
  const [result, setResult] = useState<ResponseState<T>>();
  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    getJson<T>(path, { signal: controller.signal }).then(
      data => { if (!controller.signal.aborted) setResult({ path, data }); },
      error => { if (!controller.signal.aborted) setResult({ path, error: errorText(error) }); },
    );
    return () => controller.abort();
  }, [path]);
  const current = path !== null && result?.path === path ? result : undefined;
  return { data: current?.data, error: current?.error, loading: path !== null && !current };
}

export function usePanelHeight<T extends HTMLElement>(pending: boolean) {
  const panel = useRef<T>(null);
  const height = useRef(0);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    if (pending) {
      // Reserve the last settled size while rendering only the new request's status.
      if (height.current > 0) element.style.minHeight = `${height.current}px`;
      return () => { element.style.minHeight = ''; };
    }
    const remember = () => { height.current = element.getBoundingClientRect().height; };
    const observer = new ResizeObserver(remember);
    observer.observe(element);
    remember();
    return () => observer.disconnect();
  }, [pending]);
  return panel;
}

export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const payload = asRecord(error.payload);
    const code = typeof payload?.error === 'string' ? payload.error : '';
    const detail = typeof payload?.detail === 'string' ? payload.detail : '';
    return [code, detail].filter(Boolean).join(' · ') || error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function asRound(value: string | null | undefined): number | null {
  return value != null && /^\d{1,9}$/.test(value) ? Number(value) : null;
}

export function runPath(run: string): string {
  return '/api/runs/' + encodeURIComponent(run);
}

export function roundPath(run: string, round: number): string {
  return runPath(run) + '/rounds/' + round;
}

export function traceHref(run: string, round: number): string {
  return '/trace.html?' + new URLSearchParams({ run, round: String(round) });
}

export function scoreText(score: number | null | undefined, digits = 3): string {
  return typeof score === 'number' && Number.isFinite(score) ? score.toFixed(digits) : '—';
}

export function display(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}

export function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? display(value);
}
