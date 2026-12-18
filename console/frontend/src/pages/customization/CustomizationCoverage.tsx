import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import { caseId, reviewComplete, showCase, unsealedCase } from './caseLinks';
import { CustomizationAcceptance } from './CustomizationAcceptance';
import { RequirementSource } from './RequirementSource';

type Coverage = NonNullable<Run['coverage']>[number];
type Plan = NonNullable<Run['evaluationPlan']>;

function Requirement({ row, run }: { row: Coverage; run: Run }) {
  const { t } = useI18n();
  const label = {
    passed: t('Requirement met', '已满足'),
    failed: t('Requirement not met', '未满足'),
    unverified: t('Unverified', '未核实'),
    missing: t('Not tested', '未测'),
    not_applicable: t('Not applicable', '不适用'),
  }[row.status];
  const tone = { passed: 'text-ok', failed: 'text-bad', unverified: 'text-warn',
    missing: 'text-warn', not_applicable: 'text-muted' }[row.status];
  return <li className="grid min-w-0 gap-1.5 border-t border-line py-2" data-coverage={row.status}>
    <RequirementSource item={row} />
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <span className="min-w-0 flex-[1_1_18rem] whitespace-pre-wrap text-ink">{row.requirement}</span>
      <span className={'text-xs font-medium ' + tone}>{label}</span>
    </div>
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted">
      {row.checks.map(id => unsealedCase(run.comparisons, id) &&
        <button key={id} type="button" aria-controls={caseId(id)}
        className="py-0.5 text-accent-ink hover:underline" onClick={() => showCase(caseId(id))}>
        {row.independent.includes(id) ? t('Independent case ', '独立用例 ') : t('Case ', '用例 ')}{id}
      </button>)}
      {row.status === 'missing' && <span>{t(
        'You can add a check with an expected result for this requirement.',
        '可为此要求补充验收输入和预期结果。',
      )}</span>}
      {row.status !== 'not_applicable' && row.checks.length > 0 && !row.independent.length && <span>{t(
        'No independent case for this requirement', '此要求尚无独立用例',
      )}</span>}
    </div>
  </li>;
}

function PlannedScenarios({ targets, complete }: { targets: Plan['targets']; complete: boolean }) {
  const { t } = useI18n();
  if (!targets.length) return null;
  const reviewed = targets.filter(target => target.status === 'verified').length;
  // Do not reveal future scenarios while the author can still revise a candidate.
  if (!complete) return <p className="text-xs text-muted">
    {t('Planned scenarios', '计划场景')} {targets.length}
    <span className="ms-3">{t('Case review passed', '已通过验题')} {reviewed}</span>
  </p>;
  return <details className="border-t border-line pt-2">
    <summary className="text-muted">{t('Independent check plan', '独立验收计划')} {targets.length}</summary>
    <ol className="mt-2 grid gap-2 rounded-lg bg-inset p-3">
      {targets.map((target, index) => <li key={index} className="grid gap-1">
        <span>{target.purpose}</span>
        <span className={'text-xs ' + (target.status === 'verified' ? 'text-muted' : 'text-warn')}>
          {target.status === 'verified'
            ? t('Case review passed', '已通过验题')
            : t('Planned coverage unconfirmed', '未确认覆盖预定要求')}
        </span>
      </li>)}
    </ol>
  </details>;
}

export function CustomizationCoverage({ run, standalone = false }: { run: Run; standalone?: boolean }) {
  const { t } = useI18n();
  if (run.acceptance) return <CustomizationAcceptance run={run} space={run.acceptance} standalone={standalone} />;
  const plan = run.evaluationPlan;
  const complete = reviewComplete(run.stage);
  const coverage = complete ? run.coverage ?? [] : [];
  if (!plan && !coverage.length) return null;
  const missing = coverage.filter(row => row.status === 'missing').length;
  const unverified = coverage.filter(row => row.status === 'unverified').length;
  const failed = coverage.filter(row => row.status === 'failed').length;
  const pending = !coverage.length && !!plan;
  return <details open={standalone} id="customization-coverage" className="customization-goal-details min-w-0 text-sm">
    <summary className="text-accent-ink">
      {pending ? t('Acceptance plan', '验收计划') : t('Requirement coverage', '需求覆盖')}
      <span className="ms-2 text-xs text-muted">
        {t('Requirements', '要求')} {pending ? plan.requirements.length : coverage.length}
      </span>
      {!!missing && <span className="ms-2 text-xs text-muted">{t('Not tested', '未测')} {missing}</span>}
      {!!unverified && <span className="ms-2 text-xs text-warn">{t('Unverified', '未核实')} {unverified}</span>}
      {!!failed && <span className="ms-2 text-xs text-bad">{t('Failed', '未通过')} {failed}</span>}
    </summary>
    <div className="mt-3 grid min-w-0 gap-2">
      {plan?.unavailable && <p className="text-warn">
        {t('The checks could not be reliably mapped to the requirements.', '本次未能核实要求与用例的对应关系。')}
      </p>}
      {complete && pending && <ul className="grid list-disc gap-1 ps-5">
        {plan.requirements.map((row, index) => <li key={index}>
          <RequirementSource item={row} />
          <p className="whitespace-pre-wrap">{row.requirement}</p>
        </li>)}
      </ul>}
      {!!coverage.length && <>
        <p className="text-xs text-muted">{t(
          'Open a case to see the recorded grades and evidence.',
          '点击用例可查看对应判定与依据。',
        )}</p>
        <ul className="grid min-w-0">{coverage.map((row, index) => <Requirement row={row} run={run} key={index} />)}</ul>
      </>}
      {plan && <PlannedScenarios targets={plan.targets} complete={complete} />}
    </div>
  </details>;
}
