import { memo, lazy, Suspense, useMemo } from 'react';
import { EmptyState, Skeleton, Tooltip } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';
import { finite, rowLabel, type RunDetail, type RunSummary } from './runs-data';

const RunPlot = lazy(() => import('./RunPlot'));

export type RunChartMetric = 'rounds' | 'calls';
type ChartPoint = [number, number | null, number?];

export interface PlottableRun extends RunDetail {
  row: RunSummary;
}

function comparisonScope(row: RunSummary): string | null {
  return row.dataset && row.pool ? JSON.stringify([row.dataset, row.pool]) : null;
}

function pointsFor(run: PlottableRun, metric: RunChartMetric): ChartPoint[] {
  if (run.row.has_curve === false) return [];
  const measured = (run.rounds ?? []).flatMap(round => {
    const x = finite(round.round);
    if (x === null) return [];
    const score = finite(round.score);
    const calls = finite(round.calls_per_task);
    if (metric === 'calls') return score !== null && calls !== null ? [[calls, score, x] as ChartPoint] : [];
    return [[x, score] as ChartPoint];
  });
  if (metric === 'calls') return measured;
  const points: ChartPoint[] = [];
  measured.sort((a, b) => a[0] - b[0]);
  for (const point of measured) {
    const previous = points[points.length - 1];
    // A stored curve can have missing rounds. Leave a visible gap for the unmeasured interval.
    if (previous && point[0] > previous[0] + 1) points.push([previous[0] + 1, null]);
    points.push(point);
  }
  return points;
}

export type ChartSeries = { id: string; name: string; points: ChartPoint[] };

function RunCharts({ run, pinned, togglePinned, metric, chooseMetric }: {
  run: PlottableRun;
  pinned: PlottableRun[];
  togglePinned: (run: PlottableRun) => void;
  metric: RunChartMetric;
  chooseMetric: (metric: RunChartMetric) => void;
}) {
  const { t } = useI18n();
  const scope = comparisonScope(run.row);
  const isPinned = pinned.some(item => item.row.id === run.row.id);
  const hasScore = run.row.has_curve !== false && run.rounds?.some(round =>
    finite(round.round) !== null && finite(round.score) !== null);
  const canPin = isPinned || Boolean(scope && hasScore && pinned.length < 2);
  const series = useMemo(() => [
    run,
    ...pinned.filter(item => scope && comparisonScope(item.row) === scope && item.row.id !== run.row.id),
  ].map(item => ({ id: item.row.id, name: rowLabel(item.row), points: pointsFor(item, metric) }))
    .filter(item => item.points.some(point => point[1] !== null)), [run, metric, pinned, scope]);

  const title = metric === 'rounds' ? t('Learning curve', '学习曲线') : t('Score vs. calls', '分数与模型调用');
  return (
    <section className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1" role="group" aria-label={t('Chart', '图表')}>
          <button type="button" aria-pressed={metric === 'rounds'} onClick={() => chooseMetric('rounds')}
                  className="btn btn--sm aria-pressed:border-[var(--accent-line)] aria-pressed:bg-accent-soft aria-pressed:text-accent-ink">
            {t('Learning curve', '学习曲线')}
          </button>
          <button type="button" aria-pressed={metric === 'calls'} onClick={() => chooseMetric('calls')}
                  className="btn btn--sm aria-pressed:border-[var(--accent-line)] aria-pressed:bg-accent-soft aria-pressed:text-accent-ink">
            {t('Score vs. calls', '分数与调用')}
          </button>
        </div>
        <Tooltip align="end" description={t('Overlay runs measured on the same benchmark and pool', '叠加同一基准和数据池上的实验')}>
          <button type="button" className="btn btn--sm" disabled={!canPin} aria-pressed={isPinned}
                  onClick={() => togglePinned(run)}>
            {isPinned ? t('Unpin', '取消固定') : t('Pin to compare', '固定对比')}
          </button>
        </Tooltip>
      </div>
      {pinned.length > 0 && (
        <div className="flex flex-wrap gap-1" aria-label={t('Pinned runs', '固定实验')}>
          {pinned.map(item => (
            <Tooltip key={item.row.id} description={item.row.id}>
              <button type="button" className="btn btn--sm max-w-48"
                      aria-label={t('Unpin ', '取消固定 ') + rowLabel(item.row)}
                      onClick={() => togglePinned(item)}><span className="truncate">{rowLabel(item.row)}</span> ×</button>
            </Tooltip>
          ))}
        </div>
      )}
      <div className={`run-plot-frame w-full min-w-0 ${series.length ? 'h-[clamp(15rem,34dvh,24rem)]' : 'flex flex-col justify-center'}`}>
        {series.length ? (
          <Suspense fallback={<Skeleton className="h-full" kind="chart" label={t('Loading chart…', '正在读取图表…')} />}>
            <RunPlot series={series} metric={metric} label={title + ' · ' + series.map(item => item.name).join(', ')} />
          </Suspense>
        ) : (
          <EmptyState illustrated title={metric === 'rounds' ? t('No measured scores are available.', '暂无可绘制的分数。')
            : t('No round has both a score and a measured calls-per-task value.', '暂无同时记录了分数和每题调用量的轮次。')} />
        )}
      </div>
    </section>
  );
}

export default memo(RunCharts);
