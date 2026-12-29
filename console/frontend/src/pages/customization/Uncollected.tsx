import type { Answer } from '../../../../../customization/contract';
import { omissionSummary } from '../../../../../customization/src/artifact-omissions';
import { useI18n } from '../../core/preferences';

export function Uncollected({ count, reasons }: { count?: number; reasons?: Answer['artifactOmissions'] }) {
  const { t } = useI18n();
  if (!count) return null;
  return <span className="text-xs text-warn">{t('Items not collected', '未收取项')} {count} {omissionSummary(reasons, t)}</span>;
}
