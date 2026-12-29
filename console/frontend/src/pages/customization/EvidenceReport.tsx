import type { Run } from '../../../../../customization/contract';
import type { ObservationCounts } from '../../../../../customization/src/decision-contract';
import type { EvidenceReport } from '../../../../../customization/src/evidence-report-contract';
import { pairedChecks } from '../../../../../customization/src/assessment-score';
import { useI18n } from '../../core/preferences';
import { caseId, pairedCases, releasedFieldReport, reviewComplete, startingVersionOnly, showCase, unsealedCase } from './caseLinks';
import { conditionCounts } from './acceptanceView';
import { Fulfillment } from './RunAssessment';
import type { Inspect } from './ProcessDetails';
import { verdictLabel } from './EvaluationDetails';
import { trialScores } from './contrastView';

function CaseLinks({ run, cases }: { run: Run; cases: number[] }) {
  const { t } = useI18n();
  return <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
    {cases.map(n => unsealedCase(run.comparisons, n) && <button key={n} type="button"
      className="text-start text-accent-ink hover:underline" onClick={() => showCase(caseId(n))}>
      {t('Case ', '用例 ')}{n}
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
    {report.scenarios.map(({ scenario, tested, scored }) => <details key={scenario.id + scenario.version}
      className="hg-scenario" data-coverage={scored.length ? 'scored' : tested.length ? 'tested' : 'untested'}>
      <summary>
        <span className="line-clamp-2 whitespace-pre-wrap">{scenario.request}</span>
        <span className={'text-xs ' + (tested.length ? 'text-muted' : 'text-warn')}>
          {scored.length ? t('Graded cases ', '判定明确的用例 ') + scored.length :
            tested.length ? t('Tested without conclusive grades', '已试用，尚无确定评分') :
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
        <CaseLinks run={run} cases={tested} />
      </div>
    </details>)}
  </section>;
}

export function ClaimLinks({ run, condition }: { run: Run; condition: string }) {
  const claim = run.evidenceReport?.claims.find(c => c.conditionId === condition);
  if (!claim || !reviewComplete(run.stage, run.acceptance)) return null;
  return <CaseLinks run={run} cases={claim.cases} />;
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
  const { passed, failed, unmeasured, unverified, notApplicable } = counts;
  const graded = passed + failed;
  const details = [
    { label: t('Failed ', '未通过 '), count: failed, tone: 'text-bad' },
    { label: t('Inconclusive ', '无法判定 '), count: unverified, tone: 'text-warn' },
    { label: t('Not tested ', '未测 '), count: unmeasured },
    { label: t('Not applicable ', '不适用 '), count: notApplicable },
  ].filter(row => row.count);
  if (!graded && !details.length) return null;
  const first = !graded && details[0];
  return <button type="button" onClick={open}>{title}
    <b className={first ? first.tone : undefined}>{first ? first.label + first.count : passed + ' / ' + graded + t(' passed', ' 通过')}</b>
    {details.map(item => item !== first && <span key={item.label} className={'me-2 ' + (item.tone ?? '')}>{item.label}{item.count}</span>)}
  </button>;
}

export function CommissionEvidence({ run }: { run: Run }) {
  const { t } = useI18n();
  const { commissioned, publicAttempts } = reviewComplete(run.stage, run.acceptance) ? run.evidenceReport ?? {} : {};
  const progress = run.commissionProgress;
  if (!commissioned?.length && !publicAttempts?.length && !progress?.requirements.length) return null;
  const sides = {
    both: t('Both versions', '两版'), selected: t('Selected version', '锁定版'),
    original: t('Starting version', '起始版'), candidate: t('Candidate', '候选版'),
  };
  const result = {
    pass: t('Passed', '通过'), fail: t('Failed', '未通过'), observed: t('Observed', '已观察'),
    unverified: t('Unverified', '未核实'), disputed: t('Disputed', '有异议'),
    missing: t('Missing', '缺测'), error: t('Execution failed', '执行失败'),
  };
  const attempts = publicAttempts ?? [];
  const issues = attempts.filter(a => a.status === 'failed' || a.status === 'interrupted' || a.grade === 'fail' || a.grade === 'uncertain');
  const progressRows = (items: NonNullable<typeof progress>['requirements']) => items.map((item, i) =>
    <div key={i} className="grid gap-1 rounded-lg bg-inset p-3">
      <p className="whitespace-pre-wrap break-words">{item.quote || item.caseId || item.requirementId}</p>
      <div className="flex flex-wrap gap-x-3">
        <span>{sides[item.side]} {item.candidate && '#' + item.candidate}</span>
        {item.fresh && <span>{t('New executions only', '仅新测')}</span>}
        {item.pendingSelection ? <span>{t('No version locked', '尚未定版')}</span> :
          item.byCandidate ? <span>{t('Reported per candidate', '按候选版分别统计')}</span> : <>
          <span>{item.unit === 'files' ? t('Files', '文件') : t('Inputs', '输入')} {item.inputs}/{item.count}</span>
          <span>{t('Requested repeats', '约定复答')} {item.repeats}</span>
          <span>{t('Answers', '答卷')} {item.answered}/{item.required}</span>
          <span>{result.pass} {item.passed}</span>
          <span className={item.failed ? 'text-bad' : undefined}>{result.fail} {item.failed}</span>
          <span>{result.observed} {item.observed}</span>
          <span>{result.unverified} {item.unverified}</span>
          <span className={item.missing ? 'text-warn' : undefined}>{result.missing} {item.missing}</span>
          {!!item.reused && <span>{t('Reused', '复用')} {item.reused}</span>}
          {!!item.incomparable && <span>{t('Incomparable', '不可比')} {item.incomparable}</span>}
          {!!item.unresolved && <span>{t('Unresolved', '待确认')} {item.unresolved}</span>}
        </>}
      </div>
      {!!item.executions.length && <details>
        <summary>{t('Execution references', '对应执行')} {item.executions.length}</summary>
        {item.executions.map(ref => <p key={[ref.sourceRunId, ref.executionId, ref.caseId].join('/')} className="break-all">
          {ref.caseId} · {sides[ref.side]} · {result[ref.status]} · {ref.repeat ? t('Repeat ', '复答 ') + ref.repeat : t('First answer', '首答')} ·
          <code>{ref.sourceRunId ?? run.id}/{ref.executionId}</code>
        </p>)}
      </details>}
    </div>);
  return <div className="grid gap-2 text-xs">
    {progress && <>
      <h3 className="font-medium">{t('Requested measurements', '委托要求与实测数量')}</h3>
      {progressRows(progress.requirements)}
      {progress.candidates?.map(({ candidate, requirements }) => <details key={candidate}>
        <summary>{t('Candidate', '候选版')} #{candidate}</summary>
        {progressRows(requirements)}
      </details>)}
      {progress.gaps.map((gap, index) => <p key={index} className="text-warn">{gap}</p>)}
    </>}
    {!!issues.length && <div className="grid gap-1 text-warn">
      <strong>{t('Failed, interrupted or inconclusive trials', '未通过、中断或未核实的试用')} {issues.length}</strong>
      {issues.map(a => <p key={a.sourceRunId + '/' + a.executionId} className="break-all">
        {sides[a.side]} {a.candidate ? '#' + a.candidate : ''} · {a.caseId} ·
        {a.status === 'failed' ? result.error : a.status === 'interrupted' ? t('Interrupted', '执行中断') :
          a.grade === 'fail' ? result.fail : result.unverified} · <code>{a.sourceRunId}/{a.executionId}</code>
      </p>)}
    </div>}
    {!!commissioned?.length && <>
      <h3 className="font-medium">{t('Requested trials and results', '委托试用与实测')}</h3>
      {commissioned.map(item => <div key={[item.groupId, item.caseId, item.candidate].join('/')} className="grid gap-1 rounded-lg bg-inset p-3">
        <p className="flex flex-wrap gap-x-3">
          <code>{item.caseId ?? item.groupId}</code>
          {item.comparison && <button type="button" className="text-accent-ink" onClick={() => showCase(caseId(item.comparison!))}>
            {t('Case ', '用例 ')}{item.comparison}
          </button>}
          {item.caseId && item.caseId === run.repairTargetCaseId && <strong>{t('Reported failure', '原故障')}</strong>}
          <span>{item.mandatory ? t('Required', '必检') : t('For reference', '仅供查阅')}</span>
          <span>{item.mode === 'grade' ? t('Grade', '判分') : t('Observe only', '只观察')}</span>
          <span>{sides[item.side]}</span>
          {item.candidate && <span>{t('Candidate', '候选版')} #{item.candidate}</span>}
          <span>{t('Extra answers per version', '每版额外复答次数')} {item.repeats}</span>
        </p>
        {item.versions.map(v => <div key={v.side} className="flex flex-wrap gap-x-3 text-muted">
          <span>{sides[v.side]} · {t('First answer', '首答')} {result[v.first]}</span>
          <span>{t('Recorded repeats', '有效复答')} {v.repeats}</span>
          {!!v.missingRepeats && <span className="text-warn">{t('Missing repeats', '缺少复答')} {v.missingRepeats}</span>}
        </div>)}
        {item.incomparable && <span className="text-warn">{t('No comparable pair', '两版结果不可比')}</span>}
      </div>)}
    </>}
    {!!publicAttempts?.length && <details className="customization-goal-details">
      <summary>{t('Public trial executions', '公开试用执行记录')} {publicAttempts.length}</summary>
      {publicAttempts.map(entry => <p className="break-all" key={entry.sourceRunId + '/' + entry.executionId}>
        <code>{entry.caseId}</code> · {sides[entry.side]} {entry.side === 'candidate' && '#' + entry.candidate} · {{
          completed: t('Completed', '已完成'), failed: t('Failed', '执行失败'), running: t('Running', '进行中'),
          interrupted: t('Interrupted', '已中断'), reused: t('Reused', '已复用'),
        }[entry.status]} · {entry.grade && {
          ungraded: result.observed, pass: result.pass, fail: result.fail, uncertain: result.unverified, pending: t('Pending', '待判分'),
        }[entry.grade]} {entry.repeat && t('Repeat ', '复答 ') + entry.repeat}
        {entry.retryOf && t('Retry of ', '重试自 ') + entry.retryOf} · <code>{entry.sourceRunId}/{entry.executionId}</code>
      </p>)}
    </details>}
  </div>;
}

export function CaseEvidence({ run }: { run: Run }) {
  const { t } = useI18n();
  const items = run.evidenceReport?.items;
  if (!items?.length) return null;
  const buckets = {
    development: t('Public trial', '公开试用'), validation: t('Review cases', '复核任务'),
    regression: t('Regression', '回归验证'), specified: t('Other checks', '其他核验'),
  };
  return <details className="customization-goal-details text-xs">
    <summary className="text-accent-ink">{t('Which checks count for this version', '受测版本逐题结果与核对范围')}</summary>
    <ul className="mt-1 grid gap-1">
      {items.map(item => <li key={item.comparison} className="flex flex-wrap items-baseline gap-x-3">
        <button type="button" className="text-accent-ink" onClick={() => showCase(caseId(item.comparison))}>
          {t('Case ', '用例 ')}{item.comparison} · {buckets[item.bucket]}
        </button>
        {item.scope && <span>{{
          specified: t('User-specified check', '用户指定必检'), registered: t('Registered check', '登记检查'),
          exploration: t('Exploratory trial', '探索试验'),
        }[item.scope]}</span>}
        <span>{item.observed ? t('Observed', '已观察') : item.status ? verdictLabel(item.status, t) : t('Unmeasured', '未测')}</span>
        {item.disputed && <span className="text-warn">{t('Disputed', '判分有异议')}
          {item.recorded && ' · ' + t('Recorded grade ', '原判 ') + verdictLabel(item.recorded, t)}</span>}
        {item.reused && <span>{t('Reused evidence', '复用已有证据')}</span>}
        {item.postHoc && <span>{t('Post-answer observation', '仅作事后观察')}</span>}
        {item.historyOf && <span>{t('Linked case ', '关联原题 ')}{item.historyOf}</span>}
        {item.readings.map((reading, index) => <p key={index} className="w-full break-all">
          {reading.side === 'original' ? t('Starting version', '起始版') : t('Candidate', '候选版')} ·
          {reading.repeat ? t('Repeat ', '复答 ') + reading.repeat : t('First answer', '首答')} ·
          {reading.status === 'observed' ? t('Observed', '已观察') : reading.status === 'missing' ?
            t('Missing', '缺测') : verdictLabel(reading.status, t)}
          {reading.recorded && reading.recorded !== reading.status && ' · ' + t('Recorded grade ', '原判 ') + verdictLabel(reading.recorded, t)}
          {reading.disputed && ' · ' + t('Disputed', '有异议')}
          {reading.reused && ' · ' + t('Reused', '已复用')}
          {reading.executionId && <code> · {reading.sourceRunId}/{reading.executionId}</code>}
          {reading.criteriaVersion && ' · ' + t('Criteria ', '判据 ') + reading.criteriaVersion}
          {reading.evaluationVersion && ' · ' + t('Evaluation ', '评价 ') + reading.evaluationVersion}
        </p>)}
        <span className="text-muted">{item.paired ? t('In comparison', '计入对照') : t('Outside comparison', '未计入对照')}</span>
      </li>)}
    </ul>
  </details>;
}

function AgreedChecks({ run }: { run: Run }) {
  const { t } = useI18n();
  const assessment = run.assessment;
  if (!assessment || run.stoppedWithoutTarget) return null;
  const baseline = !startingVersionOnly(run) && assessment.baseline;
  return <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
    <span>{t('Specified and registered checks', '指定与登记检查')}</span>
    <Fulfillment status={assessment.fulfillment} title={baseline ? t('Candidate', '候选版') : undefined} />
    {baseline && <Fulfillment status={baseline} title={t('Starting version', '起始版')} />}
  </div>;
}

export function FieldObservations({ run, onTab }: Pick<Inspect, 'run' | 'onTab'>) {
  const { t } = useI18n();
  const assessment = run.assessment;
  if (!reviewComplete(run.stage, run.acceptance)) return null;
  if (!assessment?.observations) return <AgreedChecks run={run} />;
  const { selected, baseline } = assessment.observations;
  const open = () => onTab('experiments');
  const report = releasedFieldReport(run);
  return <section className="grid gap-2">
    <AgreedChecks run={run} />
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
      <Measured title={baseline ? t('Candidate first scored answers', '候选版首次计分') : t('Starting version first scored answers', '起始版首次计分')}
        counts={selected.first} open={open} />
      <Measured title={baseline ? t('Candidate repeats', '候选版复测') : t('Starting version repeats', '起始版复测')}
        counts={selected.repeats} open={open} />
      {baseline && <>
        <Measured title={t('Starting version first scored answers', '起始版首次计分')} counts={baseline.first} open={open} />
        <Measured title={t('Starting version repeats', '起始版复测')} counts={baseline.repeats} open={open} />
      </>}
    </div>
    {report && <p className="text-xs text-muted">{t(
      'Pass rates use conclusive grades under the current criteria. Repeats are separate. Earlier unscored attempts may exist.',
      '通过比例按现行判据统计结果明确的作答。同题复测单列。首次计分前可能已有观察记录。',
    )}</p>}
    {!!run.evidenceReport?.gaps.selected.length && <ul className="grid list-disc gap-1 ps-5 text-warn">
      {run.evidenceReport.gaps.selected.map((gap, i) => <li key={i}>{gap}</li>)}
    </ul>}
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
      <h3 className="font-semibold">{run.stoppedWithoutTarget ? t('Recorded results', '已有结果') : startingVersionOnly(run) ? t('Starting version results', '起始版结果') :
        t('Version under test', '受测版本结果')}</h3>
      <AgreedChecks run={run} />
      {conditions.applicable > 0 && <button type="button" className="text-accent-ink hover:underline" onClick={() => onTab('acceptance')}>
        {t('Acceptance details', '查看验收详情')} {conditions.passed}/{conditions.applicable} {t('passed', '项通过')} ↗
      </button>}
    </div>
    <p className="text-xs text-muted">
      {t('Measures cover the tested inputs. Exploratory trials do not add requirements. The first scored answer can follow an earlier observation.',
        '实测结果只覆盖已测输入。探索试验不增加必检要求。首次计分前可能已有观察记录。')}
    </p>
    <div className="hg-run-metrics hg-observations" role="group" aria-label={t('First scored answers by source', '按来源列出首次计分结果')}>
      <Measured title={t('Public trials', '公开试用')} counts={report.development} open={openCases} />
      <Measured title={t('Review cases', '复核任务')} counts={report.validation} open={() => onTab('acceptance')} />
      <Measured title={t('Other checks', '其他核验')} counts={report.specified} open={openCases} />
      <Measured title={t('Regression checks', '回归验证')} counts={report.regression} open={openCases} />
      {report.repeats && <Measured title={t('Repeat answers', '同题复答')} counts={report.repeats} open={openCases} />}
      {counts && <Measured title={t('Replays after reinstall', '重装后复测')} open={() => onTab('delivery')} counts={{
        passed: counts.passed, failed: counts.failed, unverified: counts.unresolved,
        unmeasured: counts.missing, notApplicable: 0,
      }} />}
    </div>
    {assessment && !run.stoppedWithoutTarget && !startingVersionOnly(run) && <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2">
      <button type="button" className="font-medium text-accent-ink hover:underline" onClick={openCases}>
        {t('Version comparison', '版本对比')} ↗
      </button>
      {assessment.comparison === 'repeat' ? t('Same content retested', '相同内容复测') : !assessment.paired ?
        t('No comparable pairs with known results in this assessment', '本次评估暂无结果明确的同题对照') : <>
          <span>{t('Pairs with known results ', '结果明确的对照 ')}{assessment.paired}</span>
          <span>{t('Improved ', '有改善 ')}{assessment.gains}</span>
          <span className={assessment.losses ? 'text-bad' : ''}>{t('Regressed ', '有退步 ')}{assessment.losses}</span>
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
  const pairs = matched.flatMap(number => {
    const row = unsealedCase(run.comparisons, number);
    if (!row) return [];
    const checks = pairedChecks(row);
    return checks.length ? [{ number, checks, title: row.check.label || row.check.prompt }] : [];
  });
  if (!pairs.length) return null;
  const changes = {
    fixed: t('Improved', '改善'), regressed: t('Regressed', '退步'),
    unchanged: t('Unchanged', '未变'), unknown: t('Inconclusive', '无法判定'),
  };
  return <section className="grid min-w-0 gap-2 text-sm" aria-label={t('Paired checks', '逐项同题对照')}>
    <h3 className="font-medium">{t('Paired checks', '逐项同题对照')}</h3>
    {pairs.map(({ number, title, checks }) => <details key={number} className="hg-scenario" open={pairs.length === 1}>
      <summary><span className="line-clamp-2">{title}</span>
        <span className="text-xs text-muted">{t('Checks ', '检查项 ') + checks.length}</span></summary>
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
