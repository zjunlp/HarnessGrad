import { Tooltip } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';

export default function ScriptedBadge({ latest = false }: { latest?: boolean }) {
  const { t } = useI18n();
  const calls = latest ? t('0 model calls in the latest round', '最近一轮 0 次模型调用')
    : t('0 model calls', '0 次模型调用');
  return (
    <Tooltip description={calls}>
      <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-line bg-inset px-1.5 py-0.5 text-[0.6875rem] font-medium leading-none text-ink">
        <span className="size-1 rounded-full bg-warn" aria-hidden="true" />
        {t('Scripted', '脚本化')}<span className="sr-only"> · {calls}</span>
      </span>
    </Tooltip>
  );
}
