import { SelectChevron } from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import type { AcceptanceSpace } from '../../../../../customization/src/acceptance-contract';
import type { CasePlan, CasePlanItem, CasePlanProgress } from '../../../../../customization/src/case-plan-contract';
import { experimentSummary } from '../../../../../customization/src/experiment-summary';
import { caseId, reviewComplete, showCase, visibleCases } from './caseLinks';
import { canMessage } from './customizationState';

type PlanProps = { run: Run; plan: CasePlan; space?: AcceptanceSpace; round?: number };

// Several independent inputs may jointly cover one planned sample.
function countedLabel(plan: CasePlan, t: ReturnType<typeof useI18n>['t']) {
  return plan.progress?.observedInputs == null ? t('Inputs counted', '计入计划的输入') : t('Plan slots filled', '计入计划的任务');
}

function Repeats({ measured, planned }: { measured?: number; planned: number }) {
  const { t } = useI18n();
  return <span className={measured != null && measured < planned ? 'text-warn' : undefined}>
    {t('Repeats counted', '计入计划的复答')} {planned ? (measured ?? '—') + '/' + planned : 0}
  </span>;
}

type Measurement = NonNullable<CasePlanProgress['obligations']>['results'][number];

function Measurements({ result, numbers, round }: { result?: Measurement; numbers: Set<number>; round?: number }) {
  const { t } = useI18n();
  if (!result) return null;
  return <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
    {!result.remaining && !result.missingRepeats && <span>{t('Measurements complete', '已按要求测量')}</span>}
    {!!result.remaining && <span className="text-warn">{t('Missing inputs ', '缺少输入 ')}{result.remaining}</span>}
    {!!result.missingRepeats && <span className="text-warn">{t('Missing repeats ', '缺少复答 ')}{result.missingRepeats}</span>}
    {result.witnesses.map(({ comparison, repeats }) => numbers.has(comparison) &&
      <button key={comparison} type="button" className="text-accent-ink hover:underline"
        onClick={() => showCase(caseId(comparison, round))}>
        {t('Case ', '用例 ')}{comparison}
        {!!repeats.length && <span className="ms-1">{t('Repeats ', '复答 ')}{repeats.join(t(', ', '、'))}</span>}
      </button>)}
  </div>;
}

function Scope({ run, plan, space, round }: PlanProps) {
  const { t } = useI18n();
  const categories: Record<NonNullable<CasePlanItem['category']>, string> = {
    routine: t('Routine', '日常'), targeted: t('Targeted', '针对性'),
    exploratory: t('Exploratory', '探索'), trigger: t('Trigger', '触发'),
  };
  const rows = round ? run.rounds?.[round - 1]?.comparisons : run.comparisons;
  const visible = visibleCases(run.stage, rows, space ?? run.acceptance)
    .filter(({ row }) => row.kind === (space ? 'validation' : 'development'));
  const { obligations } = plan;
  const measured = plan.progress?.obligations;
  const requiredClaims = measured?.results.filter((item): item is Measurement & { claim: string } => !!item.claim) ?? [];
  const numbers = new Set(visible.map(item => item.number));
  const labels = new Map(space?.conditions.map(c => [c.id, c.description || c.requirement]));
  const names = (ids: string[]) => ids.map(id => obligations && labels.get(id) || id).join(t(', ', '、'));
  const progress = new Map(plan.progress?.items?.map(item => [item.id, item]));
  const counts = new Map<CasePlanItem['category'], number>();
  for (const item of plan.items) if (item.count)
    counts.set(item.category, (counts.get(item.category) ?? 0) + item.count);

  return <div className="mt-2 grid min-w-0 gap-2 rounded-lg bg-inset p-3 text-sm">
    {obligations && (!!obligations.tests.length || !!obligations.reservedInputs.length || !!requiredClaims.length) && <>
      {(!!obligations.tests.length || !!obligations.reservedInputs.length) &&
        <h4 className="font-medium">{t('Tests required by the user', '用户指定的测试范围')}</h4>}
      {!!obligations.reservedInputs.length && <p>{t('Reserved inputs', '用户预留输入')} {obligations.reservedInputs.join(t(', ', '、'))}</p>}
      {!!measured?.missingReserved.length && <p className="text-xs text-warn">
        {t('Reserved inputs still to test', '尚未测量的预留输入')} {measured.missingReserved.join(t(', ', '、'))}
      </p>}
      {obligations.tests.map((test, i) => <div className="grid gap-1 border-s-2 border-line ps-3" key={i}>
        <blockquote className="whitespace-pre-wrap">
          {test.quote ?? (test.first !== undefined && test.last !== undefined
            ? run.goal.split('\n').slice(test.first - 1, test.last).join('\n')
            : test.requirementId)}
        </blockquote>
        <p className="text-xs text-muted">
          {t('Distinct inputs ', '不同输入数 ')}{test.count}
          {!!test.planIds?.length && <span className="ms-3">{t('Plan groups ', '计划组 ')}{test.planIds.join(t(', ', '、'))}</span>}
          {test.shareInputs && <span className="ms-3">{t('Inputs may count towards other requirements', '允许与其他要求共用输入')}</span>}
          {!!test.repeats && <span className="ms-3">{t('Extra answers per input ', '每个输入额外复答 ')}{test.repeats}</span>}
        </p>
        {!!test.conditionIds?.length && <p className="text-xs">
          {t('Checks on each input', '每个输入均须核对')} {names(test.conditionIds)}
        </p>}
        <Measurements result={measured?.results.find(item => item.obligation === i + 1)} numbers={numbers} round={round} />
      </div>)}
      {!!requiredClaims.length && <h4 className="font-medium">{t('Same-input and repeat checks', '同题联合核对和复答')}</h4>}
      {requiredClaims.map(result => <div className="grid gap-1 border-s-2 border-line ps-3" key={result.claim}>
        <p>{names([result.claim, ...(space?.conditions.find(c => c.id === result.claim)?.sameInputAs ?? [])])}</p>
        <Measurements result={result} numbers={numbers} round={round} />
      </div>)}
      <h4 className="border-t border-line pt-2 font-medium">{t('Agent’s test plan', 'Agent 的评测计划')}</h4>
    </>}
    {plan.rationale && plan.rationale !== plan.stopReason && <p className="whitespace-pre-wrap">{plan.rationale}</p>}
    {plan.items.some(item => item.count && item.category) && <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
      <strong className="font-medium">{t('Planned inputs by type', '计划输入分布')}</strong>
      {[...counts].map(([category, count]) => <span key={category ?? 'other'}>
        {category ? categories[category] : t('Unspecified', '未分类')} {count}</span>)}
    </div>}
    {plan.stopReason && <p className="whitespace-pre-wrap">
      <span className="me-2 text-xs text-muted">{t('Why testing stopped', '停止补测原因')}</span>{plan.stopReason}
    </p>}
    {!!plan.items.length && <ol className="grid max-h-96 min-w-0 gap-3 overflow-auto">
      {plan.items.map(item => {
        const status = progress.get(item.id);
        const revision = plan.revisions?.find(change => change.before.id === item.id);
        const cases = visible.filter(({ row, number }) => row.planId === item.id || status?.comparisons.includes(number));
        return <li key={item.id} className="grid min-w-0 gap-1.5 border-t border-line pt-2">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted tabular-nums">
            {!obligations && <code>{item.id}</code>}
            <strong className="text-sm font-medium text-ink">{item.capability || item.purpose}</strong>
            {item.category && <span>{categories[item.category]}</span>}
            {item.planVersion != null && <span>{t('Added in v', '加入计划时的版本 ')}{item.planVersion}</span>}
            {item.committed != null && <span>{item.committed ? t('Committed check', '约定核验') : t('Working plan', '工作计划')}</span>}
            <span>{item.method === 'paired' ? t('Paired comparison', '配对对照') : t('Selected version only', '仅选定版')}</span>
            {item.count > 0 ? <span>{countedLabel(plan, t)} {status?.measured ?? '—'}/{item.count}</span>
              : <span>{t('Retired group', '已取消此组')}</span>}
            {!!status?.remaining && <span>{t('Remaining in plan', '计划未完成')} {status.remaining}</span>}
            {!!item.repeats && item.count > 0 && <Repeats measured={status?.measuredRepeats} planned={item.count * item.repeats} />}
          </div>
          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1">
            {item.capability && item.purpose && item.capability !== item.purpose && <>
              <dt className="text-xs text-muted">{t('Purpose', '目的')}</dt>
              <dd className="whitespace-pre-wrap">{item.purpose}</dd>
            </>}
            {!!item.evidence && <>
              <dt className="text-xs text-muted">{t('What to check', '判定依据')}</dt>
              <dd className="whitespace-pre-wrap">{item.evidence}</dd>
            </>}
            {item.commitmentQuote && <>
              <dt className="text-xs text-muted">{t('User commitment', '用户约定原文')}</dt>
              <dd className="whitespace-pre-wrap">{item.commitmentQuote}</dd>
            </>}
            {!!item.conditionIds?.length && <>
              <dt className="text-xs text-muted">{t('Planned checks', '计划核对条件')}</dt>
              <dd>{names(item.conditionIds)}
                {item.conditionIds.length > 1 && (item.together || plan.progress?.observedInputs != null) && <strong className="ms-2 text-xs font-medium">
                  {item.together ? t('Planned on the same input', '计划在同一输入上验证')
                    : t('Separate inputs allowed', '可用不同输入分别验证')}
                </strong>}
              </dd>
            </>}
            {!!item.observeIds?.length && <>
              <dt className="text-xs text-muted">{t('Additional observations', '附带观察')}</dt>
              <dd>{names(item.observeIds)}</dd>
            </>}
            {!!item.repeatConditionIds?.length && <>
              <dt className="text-xs text-muted">{t('Repeat checks', '需复答的条件')}</dt>
              <dd>{names(item.repeatConditionIds)}</dd>
            </>}
            {!!status?.missingConditionIds?.length && <>
              <dt className="text-xs text-muted">{t('Plan gaps', '本组待测条件')}</dt>
              <dd>{names(status.missingConditionIds)}</dd>
            </>}
            {!!item.reservedInputs?.length && <>
              <dt className="text-xs text-muted">{t('Reserved inputs', '用户预留输入')}</dt>
              <dd>{item.reservedInputs.join(t(', ', '、'))}</dd>
            </>}
            {revision && <>
              <dt className="text-xs text-muted">{t('Plan adjustment v', '计划调整至版本 ')}{revision.version}</dt>
              <dd className="whitespace-pre-wrap">{revision.before.count} → {item.count}
                {revision.replacementId && <span className="ms-2">{t('Replacement', '后续改测')} {revision.replacementId}</span>}
                {revision.reason && <p>{revision.reason}</p>}
              </dd>
              {revision.impact && <>
                <dt className="text-xs text-muted">{t('Impact', '对结论的影响')}</dt>
                <dd className="whitespace-pre-wrap">{revision.impact}</dd>
              </>}
            </>}
            {item.reason && !plan.revisions?.some(entry => entry.replacementId === item.id && entry.reason === item.reason) && <>
              <dt className="text-xs text-muted">{t('Why added', '追加原因')}</dt>
              <dd className="whitespace-pre-wrap">{item.reason}</dd>
            </>}
          </dl>
          {!!cases.length && <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            {cases.map(({ number }) => {
              const failed = plan.progress?.readings?.some(item => item.comparison === number && item.status === 'fail');
              return <button key={number} type="button" className="text-accent-ink hover:underline"
                onClick={() => showCase(caseId(number, round))}>{t('Case ', '用例 ')}{number}
                {status && !status.comparisons.includes(number) && t(' · Not counted toward a slot', ' · 未计入计划任务数')}
                {failed && <span className="text-bad">{t(' · Repeat failed', ' · 复答未通过')}</span>}
              </button>;
            })}
          </div>}
        </li>;
      })}
    </ol>}
    {!!plan.items.length && <p className="text-xs text-muted">{t(
      'Paired inputs run on both versions. Planned repeats cover the selected version. Independent review can add paired repeats.',
      '配对对照由两版各作答一次。计划内复答默认测选定版，独立验收可追加两版同题复答。',
    )}</p>}
  </div>;
}

function PlanRow(props: PlanProps) {
  const { t } = useI18n();
  const { run, plan, space } = props;
  const progress = plan.progress;
  // Never mount private groups, rationale, per-group counts or links before release.
  const visible = !space || reviewComplete(run.stage, run.acceptance) && space.status === 'completed';
  const title = space ? t('Independent validation', '独立验收') : t('Public trials', '公开试用');
  const activeGroups = plan.items.filter(item => item.count > 0).length;
  const observed = progress?.observedInputs != null || progress?.observedRepeats != null;
  const summary = <span className="hg-plan-row text-xs text-muted tabular-nums">
    <strong className="text-sm font-medium text-ink">{title}
      {visible && plan.version != null && <small className="block text-muted">{t('Plan v', '计划版本 ')}{plan.version}</small>}
    </strong>
    {observed && <span className="hg-plan-observed grid gap-1 text-ink">
      {progress.observedInputs != null && <span>{t('Distinct inputs answered', '实际作答的不同输入')} {progress.observedInputs}</span>}
      {progress.observedRepeats != null && <span>{t('Selected version · Same-input repeats', '选定版同题复答')} {progress.observedRepeats}</span>}
      {visible && (!!progress.observedRepeats || !!progress.invalidRepeats) && <span className="flex flex-wrap gap-x-2">
        {progress.passedRepeats != null && <span className="text-muted">{t('Passed', '通过')} {progress.passedRepeats}</span>}
        {!!progress.failedRepeats && <span className="text-bad">{t('Failed', '未通过')} {progress.failedRepeats}</span>}
        {!!progress.uncertainRepeats && <span className="text-warn">{t('Unverified', '未核实')} {progress.uncertainRepeats}</span>}
        {!!progress.invalidRepeats && <span className="text-muted">{t('Invalid', '无效')} {progress.invalidRepeats}</span>}
      </span>}
    </span>}
    {progress?.planned ? <>
      <span className="hg-plan-counted grid gap-1">
        <span className="hg-plan-inputs">
          <span>{countedLabel(plan, t)} <b className="text-ink">{progress.measured}/{progress.planned}</b></span>
          <progress aria-hidden="true" value={progress.measured} max={progress.planned} />
        </span>
        {!!progress.remaining && <span>{t('Remaining in plan', '计划未完成')} {progress.remaining}</span>}
      </span>
      <Repeats measured={progress.measuredRepeats} planned={progress.plannedRepeats} />
      <span className="hg-plan-calls">
        {t('Est. answer calls', '预计作答')} {progress.plannedCalls}{t('', ' 次')}
        {progress.projectedCandidate && <small className="block">{t('If a candidate is chosen', '按选用候选版估算')}</small>}
      </span>
    </> : <span className="hg-plan-unavailable">{progress
      ? t('No inputs planned', '未安排输入') : t('No progress recorded', '暂无实测进度')}</span>}
    <span className="hg-plan-scope">{visible
      ? <>{activeGroups} {activeGroups === 1 ? t('group', '组') : t('groups', '组')}<SelectChevron /></>
      : t('Shown after review completes', '复核完成后展示')}</span>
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

export function CasePlans({ run }: { run: Run }) {
  const { t } = useI18n();
  if (!run.trialPlan && !run.acceptance?.casePlan) return null;
  return <section className="grid min-w-0 gap-1 border-t border-line pt-3" id="customization-case-plans"
    aria-labelledby="customization-case-plans-heading">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 id="customization-case-plans-heading" className="text-sm font-semibold">{t('Evaluation plan', '评测计划')}</h3>
      <span className="text-xs text-muted">{t('Failed answers can count toward progress. Repeats use the same input.',
        '未通过的答卷也可计入计划进度。复答不增加输入数。')}</span>
      {canMessage(run) && <button type="button" className="ms-auto text-xs text-accent-ink hover:underline"
        aria-controls="customization-message" onClick={() => document.getElementById('customization-message')?.focus()}>
        {t('Adjust tests in chat', '调整评测要求')}
      </button>}
    </div>
    {run.trialPlan && <PlanRow run={run} plan={run.trialPlan} />}
    {run.acceptance && <AcceptancePlan run={run} space={run.acceptance} />}
  </section>;
}
