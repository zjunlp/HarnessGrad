import { useEffect, useRef, useState } from 'react';
import { init, use, type EChartsCoreOption, type EChartsType } from 'echarts/core';
import { LineChart, ScatterChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { SVGRenderer } from 'echarts/renderers';
import { prefersReducedMotion } from '../../core/motion';
import { usePreferences } from '../../core/preferences';
import type { ChartSeries, RunChartMetric } from './RunCharts';

use([LineChart, ScatterChart, GridComponent, LegendComponent, TooltipComponent, SVGRenderer]);

export default function RunPlot({ series, metric, label }: { series: ChartSeries[]; metric: RunChartMetric; label: string }) {
  const { t, theme, resolvedTheme } = usePreferences();
  const host = useRef<HTMLDivElement>(null);
  const plot = useRef<EChartsType | null>(null);
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);

  useEffect(() => {
    const preference = matchMedia('(prefers-reduced-motion: reduce)');
    const update = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    preference.addEventListener('change', update);
    return () => preference.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (!host.current) return;
    const chart = init(host.current, undefined, { renderer: 'svg' });
    plot.current = chart;
    const resize = new ResizeObserver(() => chart.resize());
    resize.observe(host.current);
    return () => {
      resize.disconnect();
      chart.dispose();
      plot.current = null;
    };
  }, []);

  useEffect(() => {
    if (!host.current || !plot.current) return;
    const styles = getComputedStyle(host.current);
    const token = (name: string) => styles.getPropertyValue(name).trim();
    const colors = ['--accent', '--warn', '--n-700'].map(token);
    const text = token('--n-600');
    const border = token('--n-200');
    const surface = token('--n-0');
    const round = t('Round', '轮次');
    const score = t('Score', '分数');
    const calls = t('Calls / task', '调用 / 题');
    const isRounds = metric === 'rounds';
    const legend = series.length > 1;
    const repeated = new Set(series.filter(
      candidate => series.some(other => other.id !== candidate.id && other.name === candidate.name),
    ).map(candidate => candidate.name));
    const option: EChartsCoreOption = {
      animation: !reducedMotion,
      animationDuration: 260,
      animationDurationUpdate: 180,
      animationEasing: 'cubicOut',
      color: colors,
      textStyle: { color: text, fontFamily: token('--hg-font-mono'), fontSize: 11 },
      grid: { left: 42, right: 18, top: 24, bottom: legend ? 68 : 39 },
      tooltip: {
        trigger: isRounds ? 'axis' : 'item',
        renderMode: 'richText',
        backgroundColor: surface,
        borderColor: border,
        textStyle: { color: text, fontSize: 11 },
        valueFormatter: (value: unknown) => typeof value === 'number' ? (+value.toFixed(3)).toString() : '—',
      },
      legend: legend ? { type: 'plain', bottom: 0, textStyle: { color: text, width: 92, overflow: 'truncate' } } : undefined,
      xAxis: {
        type: 'value', name: isRounds ? round : calls, min: 0, minInterval: isRounds ? 1 : undefined,
        nameLocation: 'middle', nameGap: 27, nameTextStyle: { color: text },
        axisLine: { show: true, lineStyle: { color: border } },
        axisTick: { lineStyle: { color: border } },
        axisLabel: { color: text }, splitLine: { show: false },
      },
      yAxis: {
        type: 'value', name: score,
        min: ({ min }: { min: number }) => Math.min(0, min),
        max: ({ max }: { max: number }) => Math.max(1, max),
        nameTextStyle: { color: text }, axisLabel: { color: text },
        axisTick: { lineStyle: { color: border } },
        splitLine: { lineStyle: { color: border } },
      },
      series: series.map(({ id, name, points }, index) => ({
        id,
        name: repeated.has(name) ? name + ' · ' + id : name,
        type: isRounds ? 'line' : 'scatter',
        symbol: ['circle', 'diamond', 'triangle'][index],
        symbolSize: isRounds ? 5 : 8,
        dimensions: isRounds ? [round, score] : [calls, score, round],
        encode: { x: 0, y: 1, tooltip: isRounds ? [1] : [0, 1, 2] },
        data: points,
        itemStyle: { color: colors[index] },
        lineStyle: { width: 2, type: index === 0 ? 'solid' : index === 1 ? 'dashed' : 'dotted' },
        connectNulls: false,
        emphasis: { focus: 'series' },
      })),
    };
    plot.current.setOption(option, { notMerge: true });
  }, [metric, reducedMotion, resolvedTheme, series, t, theme]);

  return <div className="h-full w-full min-w-0" ref={host} role="img" aria-label={label} />;
}
