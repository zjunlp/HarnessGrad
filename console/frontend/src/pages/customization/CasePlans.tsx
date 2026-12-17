import { SelectChevron } from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import type { AcceptanceSpace } from '../../../../../customization/src/acceptance-contract';
import type { CasePlan, CasePlanItem } from '../../../../../customization/src/case-plan-contract';
import { experimentSummary } from '../../../../../customization/src/experiment-summary';
import { caseId, reviewComplete, showCase, visibleCases } from './caseLinks';
import { canMessage } from './customizationState';

type PlanProps = { run: Run; plan: CasePlan; space?: AcceptanceSpace; round?: number };

function Repeats({ measured, planned }: { measured?: number; planned: number }) {
  const { t } = useI18n();
  return <span className={measured != null && measured < planned ? 'text-warn' : undefined}>
    {t('Repeats counted', '已计入的复测')} {planned ? (measured ?? '—') + '/' + planned : 0}
  </span>;
}

function Scope({ run, plan, space, round }: PlanProps) {
  const { t } = useI18n();
  const categories: Record<CasePlanItem['category'], string> = {
    routine: t('Routine', '日常'), targeted: t('Targeted', '针对性'),
    exploratory: t('Exploratory', '探索'), trigger: t('Trigger', '触发'),
  };
  const rows = round ? run.rounds?.[round - 1]?.comparisons : run.comparisons;
  const visible = new Set(visibleCases(run.stage, rows, space ?? run.acceptance).map(item => item.number));
  const progress = new Map(plan.progress?.items?.map(item => [item.id, item]));
  const counts = new Map<CasePlanItem['category'], number>();
  for (const item of plan.items) counts.set(item.category, (counts.get(item.category) ?? 0) + item.count);

  return <div className="mt-2 grid min-w-0 gap-2 rounded-lg bg-inset p-3 text-sm">
    {plan.rationale && plan.rationale !== plan.stopReason && <p className="whitespace-pre-wrap">{plan.rationale}</p>}
    {!!counts.size && <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
      <strong className="font-medium">{t('Planned inputs by type', '计划输入分布')}</strong>
      {[...counts].map(([category, count]) => <span key={category}>{categories[category]} {count}</span>)}
    </div>}
    {plan.stopReason && <p className="whitespace-pre-wrap">
      <span className="me-2 text-xs text-muted">{t('Why testing stopped', '停止补测原因')}</span>{plan.stopReason}
    </p>}
    {!!plan.items.length && <ol className="grid max-h-96 min-w-0 gap-3 overflow-auto">
      {plan.items.map(item => {
        const status = progress.get(item.id);
        const cases = status?.comparisons.filter(number => visible.has(number));
        return <li key={item.id} className="grid min-w-0 gap-1.5 border-t border-line pt-2">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted tabular-nums">
            <code>{item.id}</code>
            <strong className="text-sm font-medium text-ink">{item.capability}</strong>
            <span>{categories[item.category]}</span>
            <span>{item.method === 'paired' ? t('Paired comparison', '配对对照') : t('Selected version only', '仅选定版')}</span>
            <span>{t('Inputs counted', '已计入的输入')} {status?.measured ?? '—'}/{item.count}</span>
            {!!status?.remaining && <span className="text-warn">{t('Pending verification', '待核实')} {status.remaining}</span>}
            {!!item.repeats && <Repeats measured={status?.measuredRepeats} planned={item.count * item.repeats} />}
          </div>
          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1">
            <dt className="text-xs text-muted">{t('Purpose', '目的')}</dt>
            <dd className="whitespace-pre-wrap">{item.purpose}</dd>
            <dt className="text-xs text-muted">{t('What to check', '判定依据')}</dt>
            <dd className="whitespace-pre-wrap">{item.evidence}</dd>
            {!!item.conditionIds?.length && <>
              <dt className="text-xs text-muted">{t('Conditions', '验收条件')}</dt>
              <dd>{item.conditionIds.join(t(', ', '、'))}</dd>
            </>}
            {!!item.reservedInputs?.length && <>
              <dt className="text-xs text-muted">{t('Reserved inputs', '用户预留输入')}</dt>
              <dd>{item.reservedInputs.join(t(', ', '、'))}</dd>
            </>}
            {item.reason && <>
              <dt className="text-xs text-muted">{t('Why added', '追加原因')}</dt>
              <dd className="whitespace-pre-wrap">{item.reason}</dd>
            </>}
          </dl>
          {!!cases?.length && <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            {cases.map(number => <button key={number} type="button" className="text-accent-ink hover:underline"
              onClick={() => showCase(caseId(number, round))}>{t('Case ', '用例 ')}{number}</button>)}
          </div>}
        </li>;
      })}
    </ol>}
    {!!plan.items.length && <p className="text-xs text-muted">{t(
      'With a candidate, paired inputs run on both versions. Extra repeats run only on the selected version.',
      '有候选版本时，配对对照由两个版本各作答一次。额外复测只运行选定版本。',
    )}</p>}
  </div>;
}

function PlanRow(props: PlanProps) {
  const { t } = useI18n();
  const { run, plan, space } = props;
  const progress = plan.progress;
  // Never mount private groups, rationale, per-group counts or links before release.
  const visible = !space || reviewComplete(run.stage, space);
  const title = space ? t('Independent validation', '独立验收') : t('Public trials', '公开试用');
  const summary = <span className="hg-plan-row text-xs text-muted tabular-nums">
    <strong className="text-sm font-medium text-ink">{title}</strong>
    {progress?.planned ? <>
      <span className="hg-plan-inputs">
        <span>{t('Inputs counted', '已计入的输入')} <b className="text-ink">{progress.measured}/{progress.planned}</b></span>
        <progress aria-hidden="true" value={progress.measured} max={progress.planned} />
      </span>
      <span className={progress.remaining ? 'text-warn' : undefined}>{t('Pending verification', '待核实')} {progress.remaining}</span>
      <Repeats measured={progress.measuredRepeats} planned={progress.plannedRepeats} />
      <span className="hg-plan-calls">
        {t('Est. answer calls', '预计作答')} {progress.plannedCalls}{t('', ' 次')}
        {progress.projectedCandidate && <small className="block">{t('If a candidate is chosen', '按选用候选版估算')}</small>}
      </span>
    </> : <span className="hg-plan-unavailable">{progress
      ? t('No inputs planned', '未安排输入') : t('No progress recorded', '暂无实测进度')}</span>}
    <span className="hg-plan-scope">{visible
      ? <>{plan.items.length} {plan.items.length === 1 ? t('group', '组') : t('groups', '组')}<SelectChevron /></>
      : t('Scope withheld', '范围未公开')}</span>
  </span>;
  return visible ? <details className="hg-plan">
    <summary>{summary}</summary>
    <Scope {...props} />
  </details> : <div className="hg-plan">{summary}</div>;
}

export function AcceptancePlan({ run, space, round }: { run: Run; space: AcceptanceSpace; round?: number }) {
  return space.casePlan && <PlanRow run={run} plan={space.casePlan} space={space} round={round} />;
}

// A plan may include cases that have not been authored yet. Only show
// side-by-side execution counts for the cases the user can actually inspect.
export function AnswerProgress({ run }: { run: Run }) {
  const { t } = useI18n();
  const comparisons = visibleCases(run.stage, run.comparisons, run.acceptance).map(item => item.row);
  if (!comparisons.length) return null;
  const totals = experimentSummary({ ...run, comparisons });
  const titles = { original: t('Starting version', '起始版'),
    candidate: run.selectedAttempt ? t('Revision ' + run.selectedAttempt, '候选第 ' + run.selectedAttempt + ' 版') : t('Candidate', '候选版') };
  return <section id="customization-answer-counts" className="grid gap-1.5 border-t border-line pt-2 text-xs text-muted tabular-nums">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="font-medium text-ink">{t('Answers received', '已收到答卷')}</h3>
      <span>{t('Visible cases only. Excludes extra repeats and reinstall checks.',
        '按可查看的用例逐版统计，另计同题复测和重装检查。')}</span>
    </div>
    {(['original', 'candidate'] as const).map(side => {
      const { planned, completed, running, pending, assessed, passed, unavailable, unknown, failedAttempts } = totals[side];
      if (!planned) return null;
      return <div key={side} data-side={side} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <strong className="min-w-40 font-medium text-ink">{titles[side]} {completed}/{planned}</strong>
        {running > 0 && <span className="text-accent-ink">{t('Running', '作答中')} {running}</span>}
        {pending > running && <span>{t('Awaiting results', '等待结果')} {pending - running}</span>}
        {assessed > 0 && <span>{t('Passed among graded answers', '可评分答卷通过')} {passed}/{assessed}</span>}
        {unavailable > 0 && <span className="text-bad">{t('Candidate could not run', '候选无法执行')} {unavailable}</span>}
        {unavailable > 0 && !pending && !unknown && <span>{t('End-to-end passes', '端到端通过')} {passed}/{planned}</span>}
        {unknown > 0 && <span className="text-warn">{t('Outcome unknown', '结果未知')} {unknown}</span>}
        {failedAttempts > 0 && <span>{t('Failed or interrupted attempts', '含失败或中断尝试')} {failedAttempts}</span>}
      </div>;
    })}
  </section>;
}

export function CasePlans({ run }: { run: Run }) {
  const { t } = useI18n();
  if (!run.trialPlan && !run.acceptance?.casePlan) return null;
  return <section className="grid min-w-0 gap-1 border-t border-line pt-3" id="customization-case-plans"
    aria-labelledby="customization-case-plans-heading">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 id="customization-case-plans-heading" className="text-sm font-semibold">{t('Evaluation plan', '评测计划')}</h3>
      <span className="text-xs text-muted">{t('Each input counts once it covers the planned checks and has usable grades, including failures.',
        '覆盖计划要求且能判分的输入才计入进度，答错也计入。')}</span>
      {canMessage(run) && <button type="button" className="ms-auto text-xs text-accent-ink hover:underline"
        aria-controls="customization-message" onClick={() => document.getElementById('customization-message')?.focus()}>
        {t('Adjust tests in chat', '调整评测要求')}
      </button>}
    </div>
    {run.trialPlan && <PlanRow run={run} plan={run.trialPlan} />}
    {run.acceptance && <AcceptancePlan run={run} space={run.acceptance} />}
  </section>;
}
