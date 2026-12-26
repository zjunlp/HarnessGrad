import type { DeploymentComparison } from '../../../../../customization/src/delivery-contract';
import { useI18n } from '../../core/preferences';

export function AnswerConfiguration({ comparison }: { comparison: DeploymentComparison }) {
  const { t } = useI18n();
  const { status, tested, current, endpoint } = comparison;
  const unknown = t('Not recorded', '未记录');
  const describe = (config: DeploymentComparison['tested']) =>
    [config.model, t('Thinking ', '思考强度 ') + (config.thinking ?? unknown), config.wire ?? unknown].join(' · ');
  return <section className="grid gap-1 text-xs text-muted" data-answer-configuration={status}>
    {status !== 'same' && <strong className="text-warn">
      {status === 'changed'
        ? t('Answer settings changed. Previous advice only covers the tested configuration.',
          '答题配置已变化。历史建议仅适用于受测配置。')
        : t('The tested configuration could not be fully verified. Recheck before relying on previous advice.',
          '无法确认答题配置与受测时一致，采用历史建议前请重新核实。')}
    </strong>}
    <p>{t('Tested', '受测')}　{describe(tested)}</p>
    <p>{t('Current', '当前')}　{describe(current)} · {{
      same: t('Same endpoint', '服务地址一致'), changed: t('Different endpoint', '服务地址已变化'),
      unknown: t('Endpoint unverified', '服务地址未核实'),
    }[endpoint]}</p>
  </section>;
}
