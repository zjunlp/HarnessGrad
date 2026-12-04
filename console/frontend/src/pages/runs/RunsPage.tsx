import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import PageHeader from '../../components/PageHeader';
import SegmentedControl from '../../components/SegmentedControl';
import Select from '../../components/Select';
import { SplitPaneHandle, usePaneSize, usePaneWorkspace } from '../../components/SplitPane';
import { ApiError } from '../../core/http';
import { navigate, useConsoleLocation } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import '../../components/scroll-edges.css';
import RunCharts, { type PlottableRun, type RunChartMetric } from './RunCharts';
import RunDetails from './RunDetails';
import RunTable from './RunTable';
import {
  apiRunPath, EMPTY_FILTERS, matchesFilters, rowLabel, runFromHash, runHref, useRunsResource,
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

function listPath(kind: RunKind) {
  return kind ? '/api/runs?kind=' + encodeURIComponent(kind) : '/api/runs';
}

function uniqueValues(rows: RunSummary[], field: 'dataset' | 'harness') {
  return [...new Set(rows.flatMap(row => row[field] ? [row[field]] : []))]
    .sort((a, b) => a.localeCompare(b));
}

export default function RunsPage() {
  const { t } = useI18n();
  const location = useConsoleLocation();
  const { workspace, width, height } = usePaneWorkspace<HTMLDivElement>();
  const detailWidth = usePaneSize('hg.runs.details-width', Math.round(width * .28),
    300, Math.max(300, Math.min(640, Math.round(width * .45))));
  const plotHeight = usePaneSize('hg.runs.plot-height', Math.min(384, Math.max(240, Math.round(height * .44))),
    192, Math.max(192, Math.min(560, height - 288)));
  const addressedRun = runFromHash(location.hash);
  const [view, setView] = useState({
    kind: 'study' as RunKind, filters: EMPTY_FILTERS, previousFilters: EMPTY_FILTERS,
  });
  const { kind } = view;
  const [retry, setRetry] = useState(0);
  const [pinned, setPinned] = useState<PlottableRun[]>([]);
  const [metric, chooseMetric] = useState<RunChartMetric>('rounds');
  const listResource = useRunsResource<{ rows?: RunSummary[] }>(listPath(kind), retry);
  const list = listResource.current;
  const oldList = !list ? listResource.last?.data : undefined;
  const displayedKind = oldList ? KINDS.find(([value]) => listPath(value) === listResource.last?.path)?.[0] ?? kind : kind;
  const loadingList = Boolean(oldList);
  const changingKind = loadingList && displayedKind !== kind;
  const filters = changingKind ? view.previousFilters : view.filters;
  const listData = list?.data ?? oldList;
  const rows = Array.isArray(listData?.rows) ? listData.rows : NO_RUNS;
  const datasets = useMemo(() => uniqueValues(rows, 'dataset'), [rows]);
  const harnesses = useMemo(() => uniqueValues(rows, 'harness'), [rows]);
  const filtered = useMemo(() => rows.filter(row => matchesFilters(row, filters)), [rows, filters]);
  const selected = addressedRun ?? (list?.data ? filtered[0]?.id : undefined) ?? null;
  const detailResource = useRunsResource<RunDetail>(selected ? apiRunPath(selected) : null, retry);
  const detail = detailResource.current;
  const waitingForDetail = Boolean(selected && !detail);
  const oldDetail = waitingForDetail || (loadingList && !selected) ? detailResource.last?.data : undefined;
  const runData = detail?.data ?? oldDetail;
  const run = useMemo(() => runData?.row ? { ...runData, row: runData.row } : null, [runData]);
  const runKind = detail?.data?.row?.kind;
  const oldDetailVisible = Boolean(oldDetail?.row);
  const detailTarget = rows.find(row => row.id === selected);
  const detailProgress = selected
    ? t('Loading details for', '正在读取详情') + ' ' + (detailTarget ? rowLabel(detailTarget) : selected) + '…'
    : t('Loading runs…', '正在读取实验…');

  const chooseKind = useCallback((value: RunKind) => {
    setView(previous => {
      const previousFilters = changingKind ? previous.previousFilters : previous.filters;
      return {
        kind: value, previousFilters,
        filters: changingKind && value === displayedKind ? previousFilters : EMPTY_FILTERS,
      };
    });
  }, [changingKind, displayedKind]);

  useEffect(() => {
    // A URL from a different run kind should bring its row into view.
    if (addressedRun && kind && runKind && runKind !== kind) {
      chooseKind(runKind);
    }
  }, [addressedRun, chooseKind, kind, runKind]);

  function setKind(value: RunKind) {
    if (kind === value) return;
    chooseKind(value);
    if (addressedRun) navigate(runHref(), { replace: true });
  }

  function applyFilters(changes: Partial<RunFilters>) {
    const next = { ...filters, ...changes };
    setView(previous => ({ ...previous, filters: next }));
    if (addressedRun) {
      const target = rows.find(row => row.id === addressedRun) ?? detail?.data?.row;
      if (!target || !matchesFilters(target, next)) navigate(runHref(), { replace: true });
    }
  }

  function select(id: string) {
    if (selected !== id) navigate(runHref(id), { replace: true });
  }

  function togglePinned(item: PlottableRun) {
    setPinned(previous => previous.some(entry => entry.row.id === item.row.id)
      ? previous.filter(entry => entry.row.id !== item.row.id)
      : previous.length < 2 ? [...previous, item] : previous);
  }

  const retryLoad = () => setRetry(value => value + 1);
  const error = detail?.error;
  const missing = addressedRun && error instanceof ApiError && error.status === 404;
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

      <div className="card filters flex flex-wrap items-center gap-2 px-3 py-2">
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
        <span id="f-count" className="text-xs text-[var(--n-600)]" aria-live="polite">
          {listData ? filtered.length + ' / ' + rows.length + ' ' + t('runs', '条实验') : '—'}
        </span>
        <input id="f-q" className="input ml-auto w-full sm:w-52" type="search"
               aria-label={t('Search by run ID or method', '按实验 ID 或方法搜索')}
               placeholder={t('Search runs…', '搜索实验…')} value={filters.search} disabled={loadingList}
               onChange={event => applyFilters({ search: event.target.value })} />
      </div>

      <div ref={workspace} className="runs-workspace" data-has-chart={Boolean(run)}
           style={{ '--runs-details-width': `${detailWidth.size}px`, '--runs-plot-height': `${plotHeight.size}px` } as CSSProperties}>
        <div className="runs-list-workspace scroll-edges relative min-w-0 shrink-0">
          {loadingList && (
            <p role="status" className="pointer-events-none absolute right-2 top-9 z-2 rounded-md border border-line bg-panel px-2 py-1 text-xs">
              {t('Loading runs…', '正在读取实验…')}
            </p>
          )}
          {filtered.length ? (
            <RunTable key={displayedKind} rows={filtered} selected={loadingList ? oldDetail?.row?.id ?? selected : selected}
                      busy={loadingList} onSelect={select} />
          ) : (
            <div id="runs-table" aria-busy={loadingList} inert={loadingList}
                 className="card grid min-h-44 content-center justify-items-center gap-3 p-6 text-center @min-[72rem]:h-full @min-[72rem]:min-h-0">
              {!listData && !list ? <p role="status">{t('Loading runs…', '正在读取实验…')}</p>
                : list?.error ? (
                  <>
                    <p role="alert" className="text-[var(--bad)]">{t('Could not read runs', '无法读取实验')} · {list.error.message}</p>
                    <button type="button" className="btn" onClick={retryLoad}>{t('Retry', '重试')}</button>
                  </>
                ) : rows.length ? (
                  <>
                    <p>{t('No runs match your filters.', '没有符合筛选条件的实验。')}</p>
                    <button id="clear-filters" type="button" className="btn" onClick={() => applyFilters(EMPTY_FILTERS)}>
                      {t('Clear filters', '清除筛选')}
                    </button>
                  </>
                ) : (
                  <>
                    <p>{t('No runs in this view.', '当前没有实验。')}</p>
                    {displayedKind && (
                      <button id="show-all" type="button" className="btn" onClick={() => setKind('')}>
                        {t('Show all runs', '查看全部实验')}
                      </button>
                    )}
                  </>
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
              <RunDetails key={run.row.id} detail={run} />
            ) : error ? (
              <div className="card space-y-2 p-4">
                <p role="alert" className="break-words text-[var(--bad)]">
                  {missing ? t('Run not found', '找不到实验') + ' · ' + addressedRun
                    : t('Could not load run details', '无法读取实验详情') + ' · ' + error.message}
                </p>
                {!missing && <button type="button" className="btn" onClick={retryLoad}>{t('Retry', '重试')}</button>}
              </div>
            ) : (
              <p role="status" className="card p-4 text-[var(--n-600)]">
                {waitingForDetail || (!list && !selected) ? detailProgress
                  : selected ? t('The response did not include this run.', '响应中未提供这个实验。')
                    : t('Select a run to see the details.', '选择实验以查看详情。')}
              </p>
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
