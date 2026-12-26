import { deliveryWarnings, type DeliveryRiskInputs } from '../../../../../customization/src/delivery-field';
import { useI18n } from '../../core/preferences';

export function AdviceRisks({ evidence }: { evidence: DeliveryRiskInputs }) {
  const { t } = useI18n();
  const risks = deliveryWarnings(evidence);
  if (!risks.length) return null;
  const labels = {
    first: t('Candidate first answers', '候选版首答'),
    repeat: t('Candidate repeats', '候选版复测'),
    original: t('Starting version (all attempts)', '起始版合计'),
  };
  return <span data-advice-risks className="my-1 grid gap-0.5 border-s-2 border-current ps-2 text-xs/5 text-warn">
    <strong className="font-medium">{t('Check which of these results apply to your task.', '使用前请核对适用条件和以下实测记录。')}</strong>
    {risks.map(({ subject, failed, unverified, missing }) => <span key={subject}>
      {labels[subject]} · {[
        failed && t(failed + ' failed', '未通过 ' + failed + ' 项'),
        unverified && t(unverified + ' unverified', '未核实 ' + unverified + ' 项'),
        missing && t(missing + ' missing', '缺测 ' + missing + ' 项'),
      ].filter(Boolean).join(t(', ', '，'))}
    </span>)}
  </span>;
}
