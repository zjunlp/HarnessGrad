import { useI18n } from '../../core/preferences';
import type { MetricPair } from '../../../../../customization/src/contrast-contract';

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
