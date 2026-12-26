import { useI18n } from '../../core/preferences';
import type { Comparison } from '../../../../../customization/contract';
import type { AcceptanceCondition } from '../../../../../customization/src/acceptance-contract';
import type { CasePlan } from '../../../../../customization/src/case-plan-contract';
import { caseId, showCase, unsealedCase } from './caseLinks';

type Props = {
  plan: CasePlan;
  condition: AcceptanceCondition;
  comparisons?: Comparison[];
  round?: number;
};

// A correct observation may belong to an incomplete group. Keep the
// service's per-condition findings separate from plan credit and the verdict.
// Only mounted after the review is released, including for previous rounds.
export function ConditionProgress({ plan, condition, comparisons, round }: Props) {
  const { t } = useI18n();
  const readings = plan.progress?.readings ?? [];
  const progress = new Map(plan.progress?.items?.map(item => [item.id, item]));
  const id = condition.id;
  const groups = plan.items.flatMap(item => {
    const status = progress.get(item.id);
    const result = status?.conditions?.find(c => c.id === id);
    if (!result || (!result.required && !result.comparisons.length)) return [];
    const gap = status?.missingConditionIds?.includes(id);
    const cases = new Set(result.comparisons);
    const passedRepeats = readings.filter(r => cases.has(r.comparison) && r.passedFor?.includes(id)).length;
    const missing = result.required ? item.count - result.measured : 0;
    const missingRepeats = result.plannedRepeats - result.measuredRepeats;
    return <li key={item.id} className="grid min-w-0 gap-1">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium whitespace-pre-wrap">{item.capability || item.id}</span>
        {!result.required && <span className="text-muted">{t('Additional observation', '附带观察')}</span>}
        {!!result.passed.length && <span className="text-ok">
          {t('First answers passed', '首答通过')} {result.passed.length}
        </span>}
        {!!result.failed.length && <span className="text-bad">
          {t('First answers failed', '首答未通过')} {result.failed.length}
        </span>}
        {!!result.unresolved.length && <span className="text-warn">
          {t('First answers unverified', '首答未核实')} {result.unresolved.length}
        </span>}
        {!!passedRepeats && <span className="text-ok">{t('Repeats passed', '复答通过')} {passedRepeats}</span>}
        {gap && missing > 0 && <span className="text-warn">
          {item.together ? t('Same-input evidence needed', '缺少同一输入上的联合验证') :
            t('Checks outstanding', '尚待验证')} {missing}
        </span>}
        {gap && missingRepeats > 0 && <span className="text-warn">
          {t('Repeat checks outstanding', '尚需核实复答')} {missingRepeats}
        </span>}
        {gap && !missing && missingRepeats <= 0 && <span className="text-warn">
          {t('Plan incomplete', '未满足计划要求')}
        </span>}
        {result.comparisons.map(number => unsealedCase(comparisons, number) &&
          <button key={number} type="button" className="text-accent-ink hover:underline"
            aria-controls={caseId(number, round)} onClick={() => showCase(caseId(number, round))}>
            {t('Case ', '用例 ')}{number}
          </button>)}
      </div>
    </li>;
  });
  if (!groups.length) return null;
  return <ul aria-label={t('Evidence by scenario', '各场景实测与待验证范围')}
    className="grid w-full min-w-0 gap-1.5 rounded-lg bg-inset px-3 py-2 tabular-nums [overflow-wrap:anywhere]">
    {groups}
  </ul>;
}
