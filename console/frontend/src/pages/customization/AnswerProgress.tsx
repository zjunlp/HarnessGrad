import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import { experimentSummary } from '../../../../../customization/src/experiment-summary';
import { visibleCases } from './caseLinks';

export function AnswerProgress({ run }: { run: Run }) {
  const { t } = useI18n();
  const comparisons = visibleCases(run.stage, run.comparisons, run.acceptance).map(item => item.row);
  if (!comparisons.length) return null;
  const totals = experimentSummary({ ...run, comparisons });
  const titles = { original: t('Starting version', '起始版'),
    candidate: run.selectedAttempt ? t('Revision ' + run.selectedAttempt, '候选第 ' + run.selectedAttempt + ' 版')
      : (run.attempts?.length ?? 0) > 1 ? t('All candidates', '各候选版合计') : t('Candidate', '候选版') };
  return <section id="customization-answer-counts" className="grid gap-1.5 border-t border-line pt-2 text-xs text-muted tabular-nums">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="font-medium text-ink">{t('First answers received', '已收到首答')}</h3>
      <span>{t('Visible cases only. Excludes repeats and reinstall checks.', '仅含可查看用例，不含复答和重装检查。')}</span>
    </div>
    {(['original', 'candidate'] as const).map(side => {
      const { planned, completed, running, pending, assessed, passed, unavailable, unknown, failedAttempts } = totals[side];
      if (!planned) return null;
      return <div key={side} data-side={side} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <strong className="min-w-40 font-medium text-ink">{titles[side]} {completed}/{planned}</strong>
        {running > 0 && <span className="text-accent-ink">{t('Running', '作答中')} {running}</span>}
        {pending > running && <span>{t('Awaiting results', '等待结果')} {pending - running}</span>}
        {assessed > 0 && <span>{t('Graded first answers passed', '已评分首答通过')} {passed}/{assessed}</span>}
        {unavailable > 0 && <span className="text-bad">{t('Candidate could not run', '候选无法执行')} {unavailable}</span>}
        {unavailable > 0 && !pending && !unknown && <span>{t('End-to-end passes', '端到端通过')} {passed}/{planned}</span>}
        {unknown > 0 && <span className="text-warn">{t('Outcome unknown', '结果未知')} {unknown}</span>}
        {failedAttempts > 0 && <span>{t('Failed or interrupted attempts', '含失败或中断尝试')} {failedAttempts}</span>}
      </div>;
    })}
  </section>;
}
