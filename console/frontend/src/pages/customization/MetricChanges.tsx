import { useI18n } from '../../core/preferences';
import type { MetricPair, RepeatedMetric } from '../../../../../customization/src/contrast-contract';

function directionLabel(direction: MetricPair['direction'], t: ReturnType<typeof useI18n>['t']) {
  return direction === 'higher' ? t('Higher is better', '越高越好') : t('Lower is better', '越低越好');
}

function signed(value: number) {
  return (value > 0 ? '+' : '') + Number(value.toPrecision(6));
}

export function MetricChanges({ pairs }: { pairs?: MetricPair[] }) {
  const { t } = useI18n();
  if (!pairs?.length) return null;
  return <section className="grid min-w-0 gap-1 text-xs tabular-nums [overflow-wrap:anywhere]">
    <h4 className="font-medium">{t('Metric changes (after − before)', '度量变化（后减前）')}</h4>
    {pairs.map(({ id, name, before, after, delta, unit, direction }) =>
      <div key={id} className="flex flex-wrap gap-x-3 gap-y-1" data-metric={id}>
        <code className="text-muted">{id}</code>
        <span>{name}</span>
        <span>{before} → {after} {unit}</span>
        <strong>{t('Change', '差值')} {signed(delta)} {unit}</strong>
        <span className="text-muted">{directionLabel(direction, t)}</span>
      </div>)}
  </section>;
}

export function RepeatMeasurements({ metrics }: { metrics?: RepeatedMetric[] }) {
  const { t } = useI18n();
  if (!metrics?.length) return null;
  return <section className="mt-1 grid w-full min-w-0 gap-1 rounded-md bg-inset p-2 text-xs tabular-nums [overflow-wrap:anywhere]">
    <h4 className="font-medium text-ink">{t('Repeated differences (after − before)', '复测差值（后减前）')}</h4>
    {metrics.map(({ id, name, unit, count, unresolved, direction, meanDelta, minDelta, maxDelta, sdDelta }) =>
      <div key={id} className="flex flex-wrap gap-x-3 gap-y-1" data-repeat-metric={id}>
        <code>{id}</code>
        <span className="text-ink">{name} {unit}</span>
        <span>{directionLabel(direction, t)}</span>
        <span>{t('Valid pairs', '有效对照')} {count}</span>
        <span>{t('Inconclusive', '未判定')} {unresolved}</span>
        {count > 0 && meanDelta !== undefined && <span>{t('Mean', '均值')} {signed(meanDelta)}</span>}
        {count > 1 && minDelta !== undefined && maxDelta !== undefined &&
          <span>{t('Range', '范围')} {signed(minDelta)} – {signed(maxDelta)}</span>}
        {count > 1 && sdDelta !== undefined && <span>{t('Sample SD', '样本标准差')} {Number(sdDelta.toPrecision(6))}</span>}
        {count < 2 && <span className="text-warn">
          {t('Too few pairs to estimate variation.', '有效对照不足，无法估计波动。')}
        </span>}
      </div>)}
  </section>;
}
