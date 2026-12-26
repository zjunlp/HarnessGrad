import type { Run } from '../../../../../customization/contract';
import type { ObservationCounts } from '../../../../../customization/src/decision-contract';
import type { EvidenceReport } from '../../../../../customization/src/evidence-report-contract';
import { pairedChecks } from '../../../../../customization/src/assessment-score';
import { useI18n } from '../../core/preferences';
import { caseId, pairedCases, releasedFieldReport, reviewComplete, showCase, unsealedCase } from './caseLinks';
import { answerChecks, hasNewReference } from './FieldChecks';
import { conditionCounts } from './acceptanceView';
import { Fulfillment } from './RunAssessment';
import type { Inspect } from './ProcessDetails';
import { verdictLabel } from './EvaluationDetails';
import { trialScores } from './contrastView';

function CaseLinks({ run, cases, independent }: { run: Run; cases: number[]; independent: number[] }) {
  const { t } = useI18n();
  return <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
    {cases.map(n => unsealedCase(run.comparisons, n) && <button key={n} type="button"
      className="text-start text-accent-ink hover:underline" onClick={() => showCase(caseId(n))}>
      {independent.includes(n) ? t('Independent case ', '独立用例 ') : t('Case ', '用例 ')}{n}
    </button>)}
  </div>;
}

function Scenarios({ run, report }: { run: Run; report: EvidenceReport }) {
  const { t } = useI18n();
  if (!report.scenarios.length) return null;
  const sources = {
    user: t('User provided', '用户填写'), goal: t('From the goal', '来自需求原文'), agent: t('Proposed by agent', 'Agent 拟定'),
  };
  return <section className="grid gap-2 border-t border-line pt-3">
    <h3 className="font-medium">{t('Everyday requests', '日常请求验证范围')}</h3>
    {report.scenarios.map(({ scenario, tested, independent }) => <details key={scenario.id + scenario.version}
      className="hg-scenario" data-coverage={independent.length ? 'independent' : tested.length ? 'tested' : 'untested'}>
      <summary>
        <span className="line-clamp-2 whitespace-pre-wrap">{scenario.request}</span>
        <span className={'text-xs ' + (tested.length ? 'text-muted' : 'text-warn')}>
          {independent.length ? t('Independent cases ', '独立用例 ') + independent.length :
            tested.length ? t('Tested without independent validation', '已试用，未独立验证') :
              t('Exact request not tested', '未按此原话测试')}
        </span>
      </summary>
      <div className="grid gap-2 pb-2">
        <blockquote className="whitespace-pre-wrap border-s-2 border-line ps-3">{scenario.request}</blockquote>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
          {[[t('Source', '来源'), sources[scenario.source]], [t('Materials provided', '随附材料'), scenario.materials],
            [t('Available tools', '环境能力'), scenario.capabilities], [t('Retained instructions', '应掌握的规则'), scenario.retained]]
            .map(([name, text]) => text && <div key={name} className="contents"><dt className="text-muted">{name}</dt>
              <dd className="whitespace-pre-wrap">{text}</dd></div>)}
        </dl>
        <CaseLinks run={run} cases={tested} independent={independent} />
      </div>
    </details>)}
  </section>;
}

export function ClaimLinks({ run, condition }: { run: Run; condition: string }) {
  const claim = run.evidenceReport?.claims.find(c => c.conditionId === condition);
  if (!claim || !reviewComplete(run.stage, run.acceptance)) return null;
  return <CaseLinks run={run} cases={claim.cases} independent={claim.independent} />;
}

export function GraderSummary({ controls }: Pick<EvidenceReport, 'controls'>) {
  const { t } = useI18n();
  if (!Object.values(controls).some(Boolean)) return null;
  const labels = {
    verified: t('Detected by the target check', '单项检出'), joint: t('Detected jointly', '联合检出'),
    indistinguishable: t('No observable difference', '无法区分'), unverified: t('Inconclusive', '无法判定'),
    not_applicable: t('Not applicable', '不适用'),
  };
  return <details className="customization-goal-details text-xs">
    <summary className="text-accent-ink">{t('Grader checks', '评分器检查')}</summary>
    <p className="mt-2 text-muted">{t('These counts describe the grader’s response to deliberately altered answers. They do not count as harness attempts.',
      '用改动过的答案检查评分器能否识别错误。以下次数单独统计，不计入底座作答。')}</p>
    <dl className="mt-1 flex flex-wrap gap-x-5 gap-y-1">
      {(Object.keys(labels) as (keyof typeof labels)[]).map(key => controls[key] > 0 &&
        <div className="flex gap-1" key={key}><dt>{labels[key]}</dt><dd className="font-medium">{controls[key]}</dd></div>)}
    </dl>
  </details>;
}

function Measured({ title, counts, open }: { title: string; counts: ObservationCounts; open: () => void }) {
  const { t } = useI18n();
  const { passed, failed, invalid, unmeasured, unverified, notApplicable } = counts;
  const graded = passed + failed;
  const details = [
    { label: t('Failed ', '未通过 '), count: failed, tone: 'text-bad' },
    { label: t('Inconclusive ', '无法判定 '), count: unverified, tone: 'text-warn' },
    { label: t('Not tested ', '未测 '), count: unmeasured },
    { label: t('Excluded ', '已排除 '), count: invalid },
    { label: t('Not applicable ', '不适用 '), count: notApplicable },
  ].filter(row => row.count);
  if (!graded && !details.length) return null;
  const first = !graded && details[0];
  return <button type="button" onClick={open}>{title}
    <b className={first ? first.tone : undefined}>{first ? first.label + first.count : passed + ' / ' + graded + t(' passed', ' 通过')}</b>
    {details.map(item => item !== first && <span key={item.label} className={'me-2 ' + (item.tone ?? '')}>{item.label}{item.count}</span>)}
  </button>;
}

export function FieldObservations({ run, onTab }: Pick<Inspect, 'run' | 'onTab'>) {
  const { t } = useI18n();
  const assessment = run.assessment;
  if (!assessment?.observations || !reviewComplete(run.stage, run.acceptance)) return null;
  const { selected, baseline } = assessment.observations;
  const open = () => onTab('experiments');
  const report = releasedFieldReport(run);
  return <section className="grid gap-2">
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
      <button type="button" className="text-sm font-medium text-accent-ink hover:underline" onClick={open}>
        {t('Execution results', '作答记录')} ↗
      </button>
      {!!assessment.paired && <>
        <span>{t('Pairs with known results', '结果明确的对照')} {assessment.paired}</span>
        <span>{t('Improved', '有改善')} {assessment.gains}</span>
        <span className={assessment.losses ? 'text-bad' : undefined}>{t('Regressed', '有退步')} {assessment.losses}</span>
      </>}
      {!!assessment.unverifiedPairs && <span className="text-warn">
        {t('Unresolved pairs', '结论未明的对照')} {assessment.unverifiedPairs}
      </span>}
    </div>
    <div className="hg-run-metrics hg-observations">
      <Measured title={baseline ? t('Candidate first answers', '候选版首答') : t('Starting version first answers', '起始版首答')}
        counts={selected.first} open={open} />
      <Measured title={baseline ? t('Candidate repeats', '候选版复测') : t('Starting version repeats', '起始版复测')}
        counts={selected.repeats} open={open} />
      {baseline && <>
        <Measured title={t('Starting version first answers', '起始版首答')} counts={baseline.first} open={open} />
        <Measured title={t('Starting version repeats', '起始版复测')} counts={baseline.repeats} open={open} />
      </>}
    </div>
    {report && <p className="text-xs text-muted">{t(
      'Pass counts use only answers with a clear result. Repeats are counted separately.',
      '通过比例只统计结果明确的作答。同题复测单独计数。',
    )}</p>}
  </section>;
}

export function OutcomeSummary({ run, report, onTab }: Pick<Inspect, 'run' | 'onTab'> & { report: EvidenceReport }) {
  const { t } = useI18n();
  if (!reviewComplete(run.stage, run.acceptance)) return null;
  const assessment = run.assessment;
  const replay = run.delivery?.trials?.length ? run.delivery.trials : run.delivery?.trial && [run.delivery.trial];
  const counts = replay && trialScores(replay);
  const openCases = () => onTab('experiments');
  const conditions = conditionCounts(report.claims);
  return <>
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h3 className="font-semibold">{run.stage === 'unchanged' ? t('Starting version results', '起始版结果') :
        t('Version under test', '受测版本结果')}</h3>
      {assessment && <Fulfillment status={assessment.fulfillment} title={t('Requirements', '需求满足情况')} />}
      {conditions.applicable > 0 && <button type="button" className="text-accent-ink hover:underline" onClick={() => onTab('acceptance')}>
        {t('Acceptance details', '查看验收详情')} {conditions.passed}/{conditions.applicable} {t('passed', '项通过')} ↗
      </button>}
    </div>
    <div className="hg-run-metrics hg-observations" role="group" aria-label={t('First answers by source', '各类用例首答结果')}>
      <Measured title={t('Public trials', '公开试用')} counts={report.development} open={openCases} />
      <Measured title={t('Independent validation', '独立验收')} counts={report.independent} open={() => onTab('acceptance')} />
      <Measured title={run.policy === 'independent' ? t('Other checks', '其他验收') : t('Specified checks', '指定验收')} counts={report.specified} open={openCases} />
      <Measured title={t('Regression checks', '回归验证')} counts={report.regression} open={openCases} />
      {counts && <Measured title={t('Replays after reinstall', '重装后复测')} open={() => onTab('delivery')} counts={{
        passed: counts.passed, failed: counts.failed, invalid: counts.excluded, unverified: counts.unresolved,
        unmeasured: counts.missing, notApplicable: 0,
      }} />}
    </div>
    {assessment && run.stage !== 'unchanged' && <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2">
      <button type="button" className="font-medium text-accent-ink hover:underline" onClick={openCases}>
        {t('Version comparison', '版本对比')} ↗
      </button>
      {assessment.comparison === 'repeat' ? t('Same content retested', '相同内容复测') : !report.pairedCases.length ?
        t('No comparable pairs', '暂无可比的同题作答') : <>
          <span>{t('Comparable cases ', '同题对照 ')}{report.pairedCases.length}</span>
          <span>{t('Improved ', '有改善 ')}{assessment.gains}</span>
          <span className={assessment.losses ? 'text-bad' : ''}>{t('Regressed ', '有退步 ')}{assessment.losses}</span>
          {assessment.independentPairs === 0 && <span className="text-xs text-muted">
            {t('No independent case compared both versions.', '独立验收未做同题对照，尚不能判断独立任务上的改善。')}
          </span>}
        </>}
    </div>}
    {!!report.gaps.selected.length && <ul className="grid list-disc gap-1 ps-5 text-warn">
      {report.gaps.selected.map((message, i) => <li key={i}>{message}</li>)}
    </ul>}
    <Scenarios run={run} report={report} />
  </>;
}

export function PairedResults({ run }: Pick<Inspect, 'run'>) {
  const { t } = useI18n();
  const matched = pairedCases(run);
  if (!matched || run.assessment?.comparison === 'repeat') return null;
  const reviewed = answerChecks(releasedFieldReport(run));
  const pairs = matched.flatMap(number => {
    const row = unsealedCase(run.comparisons, number);
    if (!row) return [];
    const checks = pairedChecks(row);
    const historical = reviewed.get(number)?.some(check => !check.repeat && hasNewReference(check));
    return checks.length ? [{ number, checks, historical, title: row.check.label || row.check.prompt }] : [];
  });
  if (!pairs.length) return null;
  const changes = {
    fixed: t('Improved', '改善'), regressed: t('Regressed', '退步'),
    unchanged: t('Unchanged', '未变'), unknown: t('Inconclusive', '无法判定'),
  };
  return <section className="grid min-w-0 gap-2 text-sm" aria-label={t('Paired checks', '逐项同题对照')}>
    <h3 className="font-medium">{t('Paired checks', '逐项同题对照')}</h3>
    {pairs.map(({ number, title, checks, historical }) => <details key={number} className="hg-scenario" open={!historical && pairs.length === 1}>
      <summary><span className="line-clamp-2">{title}</span>
        <span className="text-xs text-muted">{historical ? t('Before reference review', '复核前的对照') : t('Checks ', '检查项 ') + checks.length}</span></summary>
      {historical && <p className="text-xs text-muted">{t(
        'This table shows the original grades. Open the answers for the reviewed results.',
        '本表保留原判。点击下方两版作答，查看复核后的结果。',
      )}</p>}
      <table className="hg-pair-table w-full table-fixed text-start text-xs">
        <thead><tr>
          <th scope="col">{t('Check', '检查内容')}</th>
          <th scope="col">{t('Starting version', '起始版')}</th>
          <th scope="col">{t('Candidate', '候选版')}</th>
          <th scope="col">{t('Change', '变化')}</th>
        </tr></thead>
        <tbody>{checks.map(check => <tr key={check.id} data-change={check.change}>
          <th scope="row">{check.label}</th>
          <td>{verdictLabel(check.before, t)}</td><td>{verdictLabel(check.after, t)}</td>
          <td className={check.change === 'fixed' ? 'text-ok' : check.change === 'regressed' ? 'text-bad' : ''}>
            {changes[check.change]}
          </td>
        </tr>)}</tbody>
      </table>
      <button type="button" onClick={() => showCase(caseId(number))} className="my-2 text-xs text-accent-ink hover:underline">
        {t('View both answers and execution records', '查看两版作答和执行记录')} ↗
      </button>
    </details>)}
  </section>;
}
