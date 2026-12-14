import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { FilterBar } from '../../components/patterns/FilterBar';
import { EmptyState, Skeleton } from '../../components/primitives/Feedback';
import PageHeader from '../../components/primitives/PageHeader';
import SearchInput from '../../components/primitives/SearchInput';
import SegmentedControl from '../../components/primitives/SegmentedControl';
import Select from '../../components/primitives/Select';
import { SplitPaneHandle, usePaneSize, usePaneWorkspace } from '../../components/primitives/SplitPane';
import { ApiError } from '../../core/http';
import { navigate, useConsoleLocation } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useQueryState } from '../../core/query-state';
import { usePollingResource } from '../../core/resources';
import '../../components/scroll-edges.css';
import RunCharts, { type PlottableRun, type RunChartMetric } from './RunCharts';
import RunDetails from './RunDetails';
import RunTable from './RunTable';
import { RefreshRunsHealth } from './RunsSidebarStatus';
import {
  apiRunPath, EMPTY_FILTERS, matchesFilters, rowLabel, runFromHash, runHref,
  type RunDetail, type RunFilters, type RunKind, type RunSummary,
} from './runs-data';
import './runs-layout.css';

const NO_RUNS: RunSummary[] = [];
const KINDS = [
  ['study', 'Studies (multi-round)', '研究（多轮）'],
  ['eval', 'Single-point measurements', '单点测量'],
  ['unknown', 'No curve', '无曲线'],
  ['', 'All', '全部'],
] as const;

function awaitingResult(row?: RunSummary) {
  if (row?.status === 'running') return true;
  if (finished(row)) return false;
  // A fresh Console launch can be visible before the driver has a PID or exit receipt.
  return Boolean(row?.id.startsWith('console-') && row.launch_exit_code == null &&
    row.mtime_s != null && Date.now() / 1000 - row.mtime_s < 30);
}

function finished(row?: RunSummary) {
  return row?.status === 'done' || row?.status === 'failed';
}

function listPath(kind: RunKind) {
  return kind ? '/api/runs?kind=' + encodeURIComponent(kind) : '/api/runs';
}

function queryKind(value: string | null): RunKind {
  return value === 'study' || value === 'eval' || value === 'unknown' ? value : '';
}

function queryFilters(query: URLSearchParams): RunFilters {
  return {
    dataset: query.get('dataset') ?? '',
    harness: query.get('harness') ?? '',
    status: query.get('status') ?? '',
    search: query.get('q') ?? '',
  };
}

function uniqueValues(rows: RunSummary[], field: 'dataset' | 'harness') {
  return [...new Set(rows.flatMap(row => row[field] ? [row[field]] : []))]
    .sort((a, b) => a.localeCompare(b));
}

export default function RunsPage() {
  const { t } = useI18n();
  const location = useConsoleLocation();
  const { query } = useQueryState();
  const { workspace, width, height } = usePaneWorkspace<HTMLDivElement>();
  const detailWidth = usePaneSize('hg.runs.details-width', Math.round(width * .28),
    300, Math.max(300, Math.min(640, Math.round(width * .45))));
  const plotHeight = usePaneSize('hg.runs.plot-height', Math.min(384, Math.max(240, Math.round(height * .44))),
    192, Math.max(192, Math.min(560, height - 288)));
  const addressedRun = runFromHash(location.hash);
  const kind = queryKind(query.get('kind'));
  const requestedFilters = useMemo(() => queryFilters(query), [query]);
  const [previousFilters, setPreviousFilters] = useState(requestedFilters);
  const [pinned, setPinned] = useState<PlottableRun[]>([]);
  const [metric, chooseMetric] = useState<RunChartMetric>('rounds');
  const list = usePollingResource<{ rows?: RunSummary[] }>(listPath(kind), 2500, {
    // Other windows can launch work even when this list is empty or fully settled.
    cache: true, timeoutMs: 20_000, idleIntervalMs: 6000,
    shouldPoll: data => Boolean(data?.rows?.some(awaitingResult)),
  });
  // The shell normally polls every 15s. Refresh it on membership or activity
  // changes, without treating filtered rows as the global list of live drivers.
  const refreshHealth = useContext(RefreshRunsHealth);
  const previousActivity = useRef<{ kind: RunKind; value: string } | null>(null);
  useEffect(() => {
    const rows = list.data?.rows;
    if (!Array.isArray(rows)) return;
    const value = JSON.stringify([rows.length, rows.filter(row => row.status === 'running').map(row => row.id).sort()]);
    const previous = previousActivity.current;
    previousActivity.current = { kind, value };
    if (previous?.kind === kind && previous.value !== value) refreshHealth?.();
  }, [kind, list.data, refreshHealth]);
  const oldList = list.loading ? list.previous?.data : undefined;
  const displayedKind = oldList ? KINDS.find(([value]) => listPath(value) === list.previous?.url)?.[0] ?? kind : kind;
  const loadingList = Boolean(oldList);
  const changingKind = loadingList && displayedKind !== kind;
  const filters = changingKind ? previousFilters : requestedFilters;
  const listData = list.data ?? oldList;
  const rows = Array.isArray(listData?.rows) ? listData.rows : NO_RUNS;
  const datasets = useMemo(() => uniqueValues(rows, 'dataset'), [rows]);
  const harnesses = useMemo(() => uniqueValues(rows, 'harness'), [rows]);
  const selected = addressedRun ?? (list.data ? rows.find(row => matchesFilters(row, filters))?.id : undefined) ?? null;
  const detail = usePollingResource<RunDetail>(selected ? apiRunPath(selected) : null, 2500, {
    cache: true, timeoutMs: 20_000, shouldPoll: data => awaitingResult(data?.row),
  });
  // The list has a server-side TTL. Prefer a confirmed result over an older
  // in-flight row, and immediately fetch final rounds if the list finishes first.
  const detailTarget = rows.find(row => row.id === selected);
  const current = detail.data?.row;
  const sameRun = !loadingList && current?.id === detailTarget?.id;
  const finalRow = sameRun && finished(current) && awaitingResult(detailTarget) ? current : null;
  const needsRounds = sameRun && finished(detailTarget) && awaitingResult(current);
  const { refresh: refreshDetail } = detail;
  const { refresh: refreshList } = list;
  const needsList = Boolean(finalRow);
  useEffect(() => {
    if (needsRounds) refreshDetail();
    if (needsList) {
      refreshList();
      refreshHealth?.();
    }
  }, [selected, needsRounds, needsList, refreshDetail, refreshList, refreshHealth]);
  const filtered = useMemo(() => {
    const visible = finalRow ? rows.map(row => row.id === finalRow.id ? finalRow : row) : rows;
    return visible.filter(row => matchesFilters(row, filters));
  }, [rows, finalRow, filters]);
  const waitingForDetail = detail.loading;
  const oldDetail = waitingForDetail || (loadingList && !selected) ? detail.previous?.data : undefined;
  const error = detail.error;
  const missing = addressedRun && error instanceof ApiError && error.status === 404;
  const runData = missing ? undefined : detail.data ?? oldDetail;
  const run = useMemo(() => runData?.row ? { ...runData, row: runData.row } : null, [runData]);
  const runKind = missing ? undefined : detail.data?.row?.kind;
  const oldDetailVisible = Boolean(oldDetail?.row);
  const detailProgress = selected
    ? t('Loading details for', '正在读取详情') + ' ' + (detailTarget ? rowLabel(detailTarget) : selected) + '…'
    : t('Loading run details…', '正在读取实验详情…');

  useEffect(() => {
    if (!loadingList) setPreviousFilters(requestedFilters);
  }, [loadingList, requestedFilters]);

  useEffect(() => {
    // A URL from a different run kind should bring its row into view.
    if (addressedRun && kind && runKind && runKind !== kind) {
      const next = new URL(location);
      next.searchParams.set('kind', runKind);
      void navigate(next.href, { replace: true });
    }
  }, [addressedRun, kind, location, runKind]);

  function replaceView(nextKind: RunKind, nextFilters: RunFilters, runId: string | null) {
    const next = new URL(runHref(runId), location);
    next.search = location.search;
    for (const [key, value] of Object.entries({
      kind: nextKind,
      dataset: nextFilters.dataset,
      harness: nextFilters.harness,
      status: nextFilters.status,
      q: nextFilters.search,
    })) {
      if (value) next.searchParams.set(key, value);
      else next.searchParams.delete(key);
    }
    void navigate(next.href, { replace: true });
  }

  function setKind(value: RunKind) {
    if (kind !== value) {
      replaceView(value, changingKind && value === displayedKind ? previousFilters : EMPTY_FILTERS, null);
    }
  }

  function applyFilters(changes: Partial<RunFilters>) {
    const next = { ...filters, ...changes };
    const target = addressedRun ? rows.find(row => row.id === addressedRun) ?? detail.data?.row : undefined;
    replaceView(kind, next, target && matchesFilters(target, next) ? addressedRun : null);
  }

  function select(id: string) {
    if (selected !== id) replaceView(kind, filters, id);
  }

  function togglePinned(item: PlottableRun) {
    setPinned(previous => previous.some(entry => entry.row.id === item.row.id)
      ? previous.filter(entry => entry.row.id !== item.row.id)
      : previous.length < 2 ? [...previous, item] : previous);
  }

  const statuses = [
    ['running', 'Running', '运行中'], ['done', 'Done', '已完成'], ['failed', 'Failed', '失败'],
    ['unknown', 'Unknown', '未知'], ['empty', 'No curve', '无曲线'],
  ] as const;

  return (
    <section id="view-runs" className="page @container flex h-full min-h-0 flex-col gap-3">
      <PageHeader title={t('Runs', '实验')} titleId="runs-heading"
        actions={<SegmentedControl className="runs-kinds" label={t('Run type', '实验类型')} selection={displayedKind}>
          {KINDS.map(([value, en, zh]) => (
            <button key={value} type="button" data-kind={value} aria-pressed={displayedKind === value}
                    aria-busy={loadingList && value === kind ? true : undefined}
                    className="btn btn--sm"
                    onClick={() => setKind(value)}>{t(en, zh)}</button>
          ))}
        </SegmentedControl>} />

      <FilterBar label={t('Run filters', '实验筛选')}>
        <Select id="f-dataset" className="input max-w-48" aria-label={t('Benchmark', '基准')}
                value={filters.dataset} disabled={loadingList} onValueChange={dataset => applyFilters({ dataset })}
                options={[{ value: '', label: t('All benchmarks', '全部基准') },
                  ...datasets.map(value => ({ value, label: value }))]} />
        <Select id="f-harness" className="input max-w-48" aria-label="Harness"
                value={filters.harness} disabled={loadingList} onValueChange={harness => applyFilters({ harness })}
                options={[{ value: '', label: t('All harnesses', '全部 Harness') },
                  ...harnesses.map(value => ({ value, label: value }))]} />
        <Select id="f-status" className="input max-w-36" aria-label={t('Status', '状态')}
                value={filters.status} disabled={loadingList} onValueChange={status => applyFilters({ status })}
                options={[{ value: '', label: t('All states', '全部状态') },
                  ...statuses.map(([value, en, zh]) => ({ value, label: t(en, zh) }))]} />
        <span id="f-count" className="text-xs text-muted" role="status">
          {loadingList ? t('Loading runs…', '正在读取实验…')
            : listData ? filtered.length + ' / ' + rows.length + ' ' + t('runs', '条实验') : '—'}
        </span>
        <SearchInput id="f-q" className="ms-auto w-full sm:w-52"
          label={t('Search by name, run ID or method', '按实验名称、ID 或方法搜索')}
          placeholder={t('Search runs…', '搜索实验…')} value={filters.search} disabled={loadingList}
          onChange={search => applyFilters({ search })} />
      </FilterBar>

      <div ref={workspace} className="runs-workspace" data-has-chart={Boolean(run)}
           style={{ '--runs-details-width': `${detailWidth.size}px`, '--runs-plot-height': `${plotHeight.size}px` } as CSSProperties}>
        <div className="runs-list-workspace scroll-edges relative min-w-0 shrink-0">
          {list.data && list.error && (
            <div role="alert" className="error mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <div className="min-w-0 break-words">
                <p className="font-medium">{t('Could not refresh runs', '无法刷新实验')}</p>
                <p className="text-xs text-muted">{list.error.message}</p>
              </div>
              <button type="button" className="btn btn--sm btn--ghost" onClick={list.refresh}>{t('Retry', '重试')}</button>
            </div>
          )}
          {filtered.length ? (
            <RunTable key={displayedKind} rows={filtered} selected={loadingList ? oldDetail?.row?.id ?? selected : selected}
                      busy={loadingList} onSelect={select} />
          ) : (
            <div id="runs-table" aria-busy={loadingList} inert={loadingList}
                 className="runs-list-placeholder card grid min-h-44 content-center justify-items-center gap-3 p-6">
              {!listData && list.loading ? (
                <Skeleton className="w-full max-w-sm" label={t('Loading runs…', '正在读取实验…')} />
              )
                : !listData && list.error ? (
                  <div role="alert" className="error flex max-w-full flex-wrap items-center gap-x-3 gap-y-1">
                    <div className="min-w-0 break-words">
                      <p className="font-medium">{t('Could not read runs', '无法读取实验')}</p>
                      <p className="text-xs text-muted">{list.error.message}</p>
                    </div>
                    <button type="button" className="btn btn--sm btn--ghost" onClick={list.refresh}>{t('Retry', '重试')}</button>
                  </div>
                ) : rows.length ? (
                  <EmptyState illustrated title={t('No runs match your filters.', '没有符合筛选条件的实验。')} actions={
                    <button id="clear-filters" type="button" className="btn" onClick={() => applyFilters(EMPTY_FILTERS)}>
                      {t('Clear filters', '清除筛选')}
                    </button>
                  } />
                ) : (
                  <EmptyState illustrated title={t('No runs in this view.', '当前筛选下没有实验。')} actions={displayedKind && (
                      <button id="show-all" type="button" className="btn" onClick={() => setKind('')}>
                        {t('Show all runs', '查看全部实验')}
                      </button>
                  )} />
                )}
            </div>
          )}
        </div>

        <SplitPaneHandle {...detailWidth} className="runs-detail-divider" direction="horizontal"
          label={t('Resize run details', '调整实验详情宽度')} controls="run-rail" reverse />
        <aside id="run-rail" className="min-w-0 shrink-0"
               aria-label={t('Run details', '实验详情')}>
          <div className="pointer-events-none sticky top-0 z-2 flex h-0 justify-end">
            {oldDetailVisible && (
              <p role="status" className="m-2 self-start rounded-md border border-line bg-panel px-2 py-1 text-xs">
                {detailProgress}
              </p>
            )}
          </div>
          <div inert={oldDetailVisible} aria-busy={oldDetailVisible}>
            {run ? (
              <>
                {error && (
                  <div role="alert" className="error mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <div className="min-w-0 break-words">
                      <p className="font-medium">{t('Could not refresh run details', '无法刷新实验详情')}</p>
                      <p className="text-xs text-muted">{error.message}</p>
                    </div>
                    <button type="button" className="btn btn--sm btn--ghost" onClick={detail.refresh}>{t('Retry', '重试')}</button>
                  </div>
                )}
                <RunDetails key={run.row.id} detail={run} />
              </>
            ) : error ? (
              <div role="alert" className="error flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <div className="min-w-0 break-words">
                  <p className="font-medium">{missing ? t('Run not found', '找不到实验') : t('Could not load run details', '无法读取实验详情')}</p>
                  <p className="text-xs text-muted">{missing ? addressedRun : error.message}</p>
                </div>
                {!missing && <button type="button" className="btn btn--sm btn--ghost" onClick={detail.refresh}>{t('Retry', '重试')}</button>}
              </div>
            ) : waitingForDetail || (list.loading && !selected) ? (
              <Skeleton className="card min-h-32" label={detailProgress} />
            ) : (
              <EmptyState illustrated className="card" title={selected
                ? t('The response did not include this run.', '响应中未提供这个实验。')
                : t('Select a run to see the details.', '选择实验以查看详情。')} />
            )}
          </div>
        </aside>

        {run && <>
          <SplitPaneHandle {...plotHeight} className="runs-chart-divider" direction="vertical"
            label={t('Resize run charts', '调整实验图表高度')} controls="run-chart" reverse />
          <section id="run-chart" className="card min-w-0 shrink-0"
                   aria-label={t('Run charts', '实验图表')} inert={oldDetailVisible} aria-busy={oldDetailVisible}>
            <RunCharts run={run} pinned={pinned} togglePinned={togglePinned} metric={metric} chooseMetric={chooseMetric} />
          </section>
        </>}
      </div>
    </section>
  );
}
