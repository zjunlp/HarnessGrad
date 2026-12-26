import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import { caseId, reviewComplete, showCase, unsealedCase } from './caseLinks';
import { CustomizationAcceptance } from './CustomizationAcceptance';
import { RequirementSource } from './RequirementSource';

type Coverage = NonNullable<Run['coverage']>[number];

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

export function CustomizationCoverage({ run, standalone = false }: { run: Run; standalone?: boolean }) {
  const { t } = useI18n();
  if (run.acceptance) return <CustomizationAcceptance run={run} space={run.acceptance} standalone={standalone} />;
  const complete = reviewComplete(run.stage);
  const coverage = complete ? run.coverage ?? [] : [];
  if (!coverage.length) return null;
  const missing = coverage.filter(row => row.status === 'missing').length;
  const unverified = coverage.filter(row => row.status === 'unverified').length;
  const failed = coverage.filter(row => row.status === 'failed').length;
  return <details open={standalone} id="customization-coverage" className="customization-goal-details min-w-0 text-sm">
    <summary className="text-accent-ink">
      {t('Requirement coverage', '需求覆盖')}
      <span className="ms-2 text-xs text-muted">
        {t('Requirements', '要求')} {coverage.length}
      </span>
      {!!missing && <span className="ms-2 text-xs text-muted">{t('Not tested', '未测')} {missing}</span>}
      {!!unverified && <span className="ms-2 text-xs text-warn">{t('Unverified', '未核实')} {unverified}</span>}
      {!!failed && <span className="ms-2 text-xs text-bad">{t('Failed', '未通过')} {failed}</span>}
    </summary>
    <div className="mt-3 grid min-w-0 gap-2">
      <p className="text-xs text-muted">{t(
        'Open a case to see the recorded grades and evidence.',
        '点击用例可查看对应判定与依据。',
      )}</p>
      <ul className="grid min-w-0">{coverage.map((row, index) => <Requirement row={row} run={run} key={index} />)}</ul>
    </div>
  </details>;
}
