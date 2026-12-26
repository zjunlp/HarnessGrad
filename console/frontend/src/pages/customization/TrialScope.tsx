import type { Comparison, Run } from '../../../../../customization/contract';
import { useI18n } from '../../core/preferences';
import { visibleCases } from './caseLinks';

// Only public goal line numbers and known categories are displayable. Old
// snapshots lack this field. Never fall back to reviewer text or requirement IDs.
function publicLimits(row: Comparison) {
  const { review } = row;
  if (row.kind !== 'development' || row.observeOnly ||
      !review || !('scopeLimits' in review) || !Array.isArray(review.scopeLimits)) return [];
  const limits: unknown[] = review.scopeLimits;
  const groups = new Map<'input' | 'contrast' | 'measurement' | 'prompted', Set<number>>();
  for (const item of limits) {
    if (!item || typeof item !== 'object' || !('kind' in item)) continue;
    const { kind } = item;
    if (kind !== 'input' && kind !== 'contrast' && kind !== 'measurement' && kind !== 'prompted') continue;
    const lines = groups.get(kind) ?? new Set<number>();
    if ('goalLines' in item && Array.isArray(item.goalLines)) {
      for (const n of item.goalLines) if (Number.isSafeInteger(n) && n > 0) lines.add(n);
    }
    groups.set(kind, lines);
  }
  return Array.from(groups, ([kind, lines]) => ({ kind, lines: [...lines].sort((a, b) => a - b) }));
}

export function TrialScopeLinks({ run, onCase }: { run: Run; onCase: (number: number) => void }) {
  const { t } = useI18n();
  const cases = visibleCases(run.stage, run.comparisons, run.acceptance).filter(({ row }) => publicLimits(row).length);
  if (!cases.length) return null;
  return <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted">
    <span>{t('Public trials with limits on what they show', '以下公开试用的推论范围有限')}</span>
    {cases.map(({ number }) => <button key={number} type="button" className="text-accent-ink hover:underline"
      onClick={() => onCase(number)}>{t('Case ', '用例 ')}{number}</button>)}
  </div>;
}

export function TrialScope({ row, compact }: { row: Comparison; compact?: boolean }) {
  const { t } = useI18n();
  const limits = publicLimits(row);
  if (!limits.length) return null;
  const title = t('Limits on what this case shows', '推论范围有限');
  if (compact) return <span className="text-xs text-muted">{title}</span>;
  const labels = {
    input: t('This input did not trigger the relevant condition.', '这组输入未触发相关条件。'),
    contrast: t('Different methods can give the same result here.', '不同做法在本题可能得到相同结果。'),
    measurement: t('The checks did not directly measure this metric.', '判据未直接测量这项指标。'),
    prompted: t('Some steps were suggested, so this case cannot show whether the model can complete them on its own.',
      '部分步骤已有提示，无法据此判断能否自主完成。'),
  };
  return <div className="min-w-0 border-s-2 border-line ps-3 text-xs/5 text-muted">
    <strong className="me-2 font-medium text-ink">{title}</strong>
    {t('These limits leave the grade unchanged. It applies to what this case checked.',
      '这些限制不改变本题判分。结果仍适用于实际检查的内容。')}
    <ul className="list-disc ps-4">
      {limits.map(({ kind, lines }) => <li key={kind}>
        {labels[kind]}
        {!!lines.length && <span className="ms-1">{t(
          (lines.length === 1 ? 'Goal line ' : 'Goal lines ') + lines.join(', '),
          '目标第 ' + lines.join('、') + ' 行',
        )}</span>}
      </li>)}
    </ul>
  </div>;
}
