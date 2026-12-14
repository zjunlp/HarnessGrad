export type Numeric = number | string | null;
export type RunKind = '' | 'study' | 'eval' | 'unknown';

export interface RunMetrics {
  model_in_loop?: boolean | null;
  calls?: Numeric;
  calls_per_task?: Numeric;
}

export interface RunSummary extends RunMetrics {
  versioning?: import("../observability/LibraryLink").Versioning;
  id: string;
  experiment_name?: string;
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
  snapshot_rounds?: number[];
  mtime_s?: number | null;
  has_curve?: boolean;
  curve_state?: string | null;
  curve_errors?: Numeric;
  progress?: {
    round?: Numeric;
    phase?: 'improving' | 'evaluating';
    rounds_total?: Numeric;
    tasks_done?: Numeric;
    tasks_total?: Numeric;
    done?: Numeric; // Trace count in historical and legacy records.
    recorded?: boolean;
    reused_from?: Numeric;
  } | null;
}

export function activeProgress(row: RunSummary) {
  const progress = row.progress;
  const round = finite(progress?.round);
  if (row.status !== 'running' || progress?.recorded || round === null ||
      (progress?.phase !== 'improving' && progress?.phase !== 'evaluating')) return null;
  const planned = finite(progress.rounds_total);
  const done = finite(progress.tasks_done);
  const total = finite(progress.tasks_total);
  return {
    improving: progress.phase === 'improving',
    round,
    roundLabel: round > 0 && planned !== null && planned >= round ? `${round} / ${planned}` : String(round),
    done, total,
  };
}

export interface RunRound extends RunMetrics {
  round: Numeric;
  score?: Numeric;
  n_scored?: Numeric;
  tokens?: Numeric;
  harness_sha?: string | null;
}

export interface RunDetail {
  baseline_evaluation?: boolean;
  early_stop?: { completed: number; requested: number };
  dsh_truncation?: { round: number; limit: number };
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
  if (row.experiment_name) return row.experiment_name;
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
    && (!search || [row.id, row.experiment_name, row.tail, row.pretty, row.improver, row.improver_harness, row.harness, row.dataset]
      .some(value => String(value ?? '').toLowerCase().includes(search)));
}
