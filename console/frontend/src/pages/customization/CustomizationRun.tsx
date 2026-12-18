import { useEffect, useLayoutEffect, useState } from 'react';
import { Tooltip } from '../../components/primitives/Feedback';
import { TimelineMarker } from '../../components/primitives/Timeline';
import { useI18n } from '../../core/preferences';
import { EditDialog, Models, policyOptions } from './CustomizationComposer';
import type { ManualRegrade, Run } from '../../../../../customization/contract';
import { finished, problem, runHref, runsPath, stageLabel, type RunControl } from './service';
import { canResume, needsCriteriaReview, runClock } from './customizationState';
import { CustomizationCoverage } from './CustomizationCoverage';
import { caseGroup, conditionCounts, controlGap, needsReview } from './acceptanceView';
import { trialScores } from './contrastView';
import { Methods as ScoringMethods } from './ScoringDetails';
import { ProtocolDetails } from './EvaluationDetails';
import { ConditionStatus } from './CustomizationAcceptance';
import { CustomizationAnalysis } from './CustomizationAnalysis';
import { CustomizationFindings } from './CustomizationFindings';
import { RunConversation, type SendMessage } from './RunConversation';
import { AnswerProgress, CasePlans } from './CasePlans';
import { deliveryRetry, ExecutionHistory, NextAction, RunAssessment, selectionLabels } from './RunAssessment';
import { DeliveryStatus, DeliverySummary, PackageOptions } from './DeliveryReport';
import { Diagnosis } from './Diagnosis';
import DiscoverySource from './DiscoverySource';
import { listingUrl, providerName } from './discovery';
import { providers } from '../../../../../customization/src/discovery-contract';
import { CustomizationContrasts } from './CustomizationContrasts';
import CustomizationProcess, { Resources } from './CustomizationProcess';
import { CustomizationVersions, VersionSummary } from './CustomizationVersions';
import type { ProcessTab } from './processView';
import type { Inspect } from './ProcessDetails';
import { caseId, focusCase, showCase, reviewComplete, visibleCases } from './caseLinks';
import CustomizationCases, { caseGroupLabel, DeliveryChecks, ReviewRounds, UnmeasuredProbes } from './CustomizationCases';
import CustomizationSkills, { selectedRevision } from './CustomizationSkills';
import { componentLabel, components, deliveryConfigs } from './componentTypes';
import { runHarnessLabel } from './answerHarness';
import './results.css';
import './caseDifferences.css';
import './process.css';

type RunProps = {
  initialTab?: ProcessTab;
  run: Run;
  control: (action: RunControl) => void;
  sendMessage: SendMessage;
  pending?: RunControl;
  controlError?: Error;
  activate: () => void;
  activating: boolean;
  activationError?: Error;
  onCreated: (run: Run) => void;
};

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function Elapsed({ run }: { run: Run }) {
  const { t } = useI18n();
  const clock = runClock(run, useNow(!finished(run.stage)));
  const duration = (seconds: number) => {
    const minutes = Math.floor(seconds / 60);
    return (minutes > 0 ? minutes + t('m ', ' 分 ') : '') + seconds % 60 + t('s', ' 秒');
  };
  return <span className="flex flex-wrap gap-x-3 text-sm text-muted tabular-nums">
    {clock.waiting != null && <span>{t('Queued for ', '已排队 ')}{duration(clock.waiting)}</span>}
    {(clock.waiting == null || clock.elapsed > 0) && <span>{t('Total runtime ', '累计运行 ')}{duration(clock.elapsed)}</span>}
    {clock.remaining != null && <span>{t('Time left this session ', '本次剩余 ')}{duration(clock.remaining)}</span>}
  </span>;
}

function Progress({ run, control, pending, controlError }: Pick<RunProps, 'run' | 'control' | 'pending' | 'controlError'>) {
  const { t } = useI18n();
  const active = !finished(run.stage);
  const retry = deliveryRetry(run);
  return <>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <div className="flex items-center gap-2" role="status" id="customization-stage" data-stage={run.stage}>
        <TimelineMarker tone={active ? 'live' : run.stage === 'failed' ? 'bad' : run.stage === 'waiting' || run.stage === 'paused' ? 'warn' : run.stage === 'cancelled' ? 'muted' : 'ok'} />
        <span className="text-sm font-semibold">
          {run.conversation?.nextRunId ? t('Continued in a new version', '已转入新版本')
            : retry ? <DeliveryStatus status={run.delivery?.status} />
            : run.baselineId && run.stage === 'unchanged' ? t('Baseline assessed', '对照版评测结束')
            : run.baselineId && run.stage === 'baseline' ? t('Testing baseline', '正在试用对照版') : stageLabel(run.stage, t)}
        </span>
      </div>
      <Elapsed run={run} />
      {run.stage === 'ready' && <DeliveryStatus status={run.delivery?.status} />}
      {run.stage === 'ready' && run.restored !== undefined && !run.delivery?.status && !run.delivery?.report && <span className="text-xs text-muted">
        {run.restored ? t('Reinstall verified', '重装已核实') : t('Reinstall unverified', '重装未核实')}
      </span>}
      {active && <div className="ms-auto flex items-center gap-2">
        <button type="button" className="btn btn--sm" id="customization-pause" onClick={() => control('pause')}
          disabled={!!pending || run.stage === 'pausing'}>
          {pending === 'pause' || run.stage === 'pausing' ? t('Pausing…', '正在暂停…') : t('Pause', '暂停')}
        </button>
        <button type="button" className="btn btn--ghost btn--sm" id="customization-cancel" onClick={() => control('cancel')}
          disabled={!!pending || run.stage === 'pausing'}>
          {pending === 'cancel' ? t('Cancelling…', '正在取消…') : t('Cancel run', '取消运行')}
        </button>
      </div>}
      {canResume(run) && !run.conversation?.nextRunId && <button type="button" className="btn btn--primary ms-auto" id="customization-resume"
        onClick={() => control('resume')} disabled={!!pending}>
        {pending === 'resume' ? t('Resuming…', '正在继续…') : retry
          ? t('Retry delivery', '重试交付') : t('Resume from checkpoint', '从断点继续')}
      </button>}
    </div>
    <NextAction run={run} />
    {(run.error || run.delivery?.error) && <p role="alert" className="error">{run.error || run.delivery?.error}</p>}
    {!!run.delivery?.counterevidence?.length && <div className="flex flex-wrap gap-x-3 text-sm text-bad">
      <strong className="font-medium">{t('A task failed after reinstall', '重装后业务复测未通过')}</strong>
      {run.delivery.counterevidence.map(({ attempt, sample }) => <span key={attempt + '-' + sample}>
        {t('Delivery attempt ' + attempt + ', sample ' + sample, '第 ' + attempt + ' 次交付，用例 ' + sample)}
      </span>)}
    </div>}
    {run.rejectedGrading && <ScoringMethods grading={run.rejectedGrading} />}
    {controlError && <p role="alert" className="error">{problem(controlError, t('Could not update this run.', '未能更改运行状态。'))}</p>}
  </>;
}

function sourceLink(url: string) {
  try {
    const parsed = new URL(url);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password) return parsed.href;
  } catch {
    // The stored excerpt is still useful if the source cannot be opened.
  }
}

function PluginSources({ run }: { run: Run }) {
  const { t } = useI18n();
  const searches = providers.flatMap(provider => {
    const stats = run.pluginSearches?.[provider];
    return stats ? [{ provider, ...stats }] : [];
  });
  const imports = run.discoveries ?? [];
  if (!searches.length && !imports.length) return null;
  return <details className="customization-goal-details" id="customization-plugin-sources">
    <summary>{t('Plugin sources', '插件来源')} <span className="ms-2 text-xs text-muted">{t('Imported components', '导入的组件')} {imports.length}</span></summary>
    <div className="mt-2 grid max-h-80 gap-3 overflow-auto rounded-lg bg-inset p-3">
      {!!searches.length && <table className="w-full text-start text-xs tabular-nums">
        <thead className="text-muted"><tr>
          <th className="text-start">{t('Source', '来源')}</th>
          <th>{t('Queries', '查询次数')}</th>
          <th>{t('With results', '有结果')}</th>
          <th>{t('With errors', '含错误')}</th>
        </tr></thead>
        <tbody>{searches.map(({ provider, searches, withResults, failures }) =>
          <tr key={provider} className="text-center"><td className="text-start">{providerName(provider, t)}</td>
            <td>{searches}</td><td>{withResults}</td><td>{failures}</td></tr>)}</tbody>
      </table>}
      {imports.map(({ candidate, catalogId, version, subdir, name, source, license }) => {
        const url = source && listingUrl(source);
        return <div key={catalogId} className="grid gap-1 border-t border-line pt-2">
          <strong className="text-ink">{name ?? candidate.name} {version}</strong>
          {url && <a className="text-accent-ink hover:underline" href={url} target="_blank" rel="noopener noreferrer">
            {t('Source of this version', '查看此版本的原始来源')} ↗ {license}
          </a>}
          {subdir && <code>{subdir}</code>}
          <DiscoverySource candidate={candidate} />
          <details className="text-xs text-muted"><summary>{t('Component ID', '组件标识')}</summary><code>{catalogId}</code></details>
        </div>;
      })}
    </div>
  </details>;
}

function Sources({ run }: { run: Run }) {
  const { t, language } = useI18n();
  const { sources = [], evidence = [], researchJobs = [] } = run;
  const time = new Intl.DateTimeFormat(language, { timeStyle: 'medium', hour12: false });
  const jobs = { running: t('Running', '进行中'), done: t('Done', '已完成'), cancelled: t('Cancelled', '已取消'), error: t('Failed', '失败') };
  const running = researchJobs.filter(job => job.status === 'running').length;
  if (!sources.length && !evidence.length && !researchJobs.length) return null;
  return <details className="customization-goal-details" id="customization-sources">
    <summary>{t('Sources and analysis', '资料与分析')}
      {running > 0 && <span className="ms-2 text-accent-ink">{running} {t('running', '项进行中')}</span>}
    </summary>
    <div className="mt-2 grid max-h-80 gap-3 overflow-auto rounded-lg bg-inset p-3 text-sm">
      {!!researchJobs.length && <details>
        <summary>{t('Background tasks', '后台任务')} {researchJobs.length}</summary>
        {researchJobs.map(job => <p key={job.id} className="mt-1 flex flex-wrap gap-3 text-xs">
          <time>{time.format(job.startedAt)}{job.endedAt != null && ' – ' + time.format(job.endedAt)}</time><code>{job.tool}</code>
          <span className={job.status === 'error' ? 'text-bad' : undefined}>{jobs[job.status]}</span>
        </p>)}
      </details>}
      {sources.map(({ url, title, excerpt, id, filename, sha256, passages, mediaType, bytes, accessedAt }, index) => {
        const href = sourceLink(url);
        return <section key={index}>
          {href ? <a href={href} target="_blank" rel="noopener noreferrer">{title || href}</a>
            : <span className="font-medium">{title || url}</span>}
          {title && <p className="text-xs text-muted">{url}</p>}
          {id && filename && <a className="mt-1 inline-block text-xs" data-source-download={id}
            href={runsPath + '/' + encodeURIComponent(run.id) + '/sources/' + encodeURIComponent(id)} download={filename}>
            {t('Download ', '下载 ')}{filename}
          </a>}
          <p className="text-xs text-muted">{[mediaType, bytes != null && bytes.toLocaleString(language) + ' B',
            accessedAt && time.format(accessedAt)].filter(Boolean).join(' / ')}</p>
          <p className="mt-1 whitespace-pre-wrap text-ink">{excerpt}</p>
          {!!passages?.length && <details className="mt-2 text-xs">
            <summary>{t('Passages read', '已阅读片段')} {passages.length}</summary>
            {passages.map((passage, i) => <p className="mt-1 whitespace-pre-wrap" key={i}>
              <code className="me-2">{passage.offset} + {passage.length} B</code>{passage.excerpt}
            </p>)}
          </details>}
          {sha256 && <p className="mt-1 font-mono text-xs">SHA-256 {sha256}</p>}
        </section>;
      })}
      {!!evidence.length && <details id="customization-research-evidence">
        <summary>{t('Evidence records', '依据记录')} {evidence.length}</summary>
        {evidence.map(item => <div key={item.id} className="mt-2 grid gap-1 text-xs">
          <p><time>{time.format(item.at)}</time> <strong>{item.title}</strong></p>
          <p className="whitespace-pre-wrap text-ink">{item.excerpt}</p>
          {item.code && <details>
            <summary>{t('Analysis code', '分析代码')}</summary>
            <pre className="overflow-auto whitespace-pre-wrap">{item.code}</pre>
          </details>}
          {item.kind === 'analysis' && item.sha256 && <code>{t('Code hash', '代码摘要')} SHA-256 {item.sha256}</code>}
        </div>)}
      </details>}
    </div>
  </details>;
}

function Requirements({ run }: { run: Run }) {
  const { t } = useI18n();
  const materials = [
    [t('Goal', '定制需求'), run.goal],
    [t('Reference', '参考资料'), run.reference],
    [t('Criteria', '检查项'), run.criteria?.join('\n')],
  ];
  return <details className="customization-goal-details">
    <summary>{t('Requirements and references', '需求与资料')}</summary>
    <dl className="mt-2 grid max-h-60 grid-cols-[auto_1fr] gap-x-4 gap-y-2 overflow-auto rounded-lg bg-inset p-3 text-sm">
      {materials.map(([name, value]) => value && <div key={name} className="contents">
        <dt>{name}</dt><dd className="whitespace-pre-wrap text-ink">{value}</dd>
      </div>)}
    </dl>
  </details>;
}

function Recommendation({ run }: { run: Run }) {
  const { t } = useI18n();
  const decision = run.decision && {
    ...selectionLabels(t, run),
    recommend: t('Recommended for trial', '推荐试用'),
    review: run.policy === 'trial' ? t('Trial only', '仅供试用') : t('Review before adopting', '采用前需复核'),
    clarify: t('Clarification needed', '需要你确认'),
  }[run.decision];
  if (!decision) return null;
  const deferred = run.decision === 'review' || run.decision === 'no_selection';
  return <h3 className={'text-base font-semibold ' + (deferred ? 'text-warn' : 'text-accent-ink')}>
    {run.decision !== 'clarify' && <span className="me-2 text-xs font-normal text-muted">{t('Recommendation', '采用建议')}</span>}
    {decision}
  </h3>;
}

function Decision({ run }: { run: Run }) {
  const { t } = useI18n();
  const released = reviewComplete(run.stage, run.acceptance);
  const assessed = released || deliveryRetry(run);
  if (!run.question && (!assessed || (!run.decision && !run.conclusion && !run.limitations?.length))) return null;
  return <section id="customization-decision" className="grid gap-2 border-t border-line pt-3">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      {run.conversation?.nextRunId && run.question
        ? <span className="text-xs text-muted">{t('Previous question', '当时的问题')}</span>
        : (assessed || run.decision === 'clarify') && <Recommendation run={run} />}
      {(run.question || run.conclusion) && <p className="flex-[1_1_20rem] text-sm/6 whitespace-pre-wrap">
        {run.question || run.conclusion}
      </p>}
    </div>
    {released && run.question && run.conclusion && run.conclusion !== run.question && <p className="text-muted">{run.conclusion}</p>}
    {released && !!run.limitations?.length && <details className="customization-goal-details text-sm">
      <summary className="text-muted">{t('Scope and limitations', '适用范围与限制')} {run.limitations.length}</summary>
      <ul className="mt-1 grid list-disc gap-1 ps-5 text-muted">
        {run.limitations.map((item, i) => <li key={i}>{item}</li>)}
      </ul>
    </details>}
  </section>;
}

function CaseCounts({ counts, notPlanned, active }: { counts: ReturnType<typeof trialScores>; notPlanned?: number; active: boolean }) {
  const { t } = useI18n();
  return <td className="py-2 align-top">
    <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
      {!!counts.passed && <span className="text-ok">{t('Passed', '通过')} {counts.passed}</span>}
      {!!counts.failed && <span className="text-bad">{t('Failed', '未通过')} {counts.failed}</span>}
      {!!counts.unresolved && <span className="text-warn">{t('Unverified', '未核实')} {counts.unresolved}</span>}
      {!!counts.missing && <span className="text-muted">{active ? t('Awaiting answers', '等待答卷') : t('Not tested', '未测')} {counts.missing}</span>}
      {!!counts.excluded && <span className="text-muted">{t('Excluded', '不计分')} {counts.excluded}</span>}
      {!!notPlanned && <span className="text-muted">{t('Not planned', '未安排')} {notPlanned}</span>}
    </div>
  </td>;
}

function CaseSummary({ run, onCase }: Pick<Inspect, 'run' | 'onCase'>) {
  const { t } = useI18n();
  const rows = visibleCases(run.stage, run.comparisons, run.acceptance);
  if (!rows.length) return null;
  const groups = new Map<ReturnType<typeof caseGroup>, typeof rows>();
  for (const item of rows) {
    const group = caseGroup(item.row, item.number, run.policy, run.coverage);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(item);
  }
  const candidate = !!run.selectedAttempt || !!run.skills || rows.some(({ row }) => row.candidate || row.executionIds?.candidate);
  return <table className="w-full table-fixed text-start text-sm" aria-label={t('Case results by source', '按来源统计用例结果')}>
    <thead className="text-xs text-muted">
      <tr>
        <th className="pb-1 text-start" scope="col">{t('Cases · first answers', '用例 · 首答')}</th>
        <th className="pb-1 text-start" scope="col">{t('Starting version', '起始版')}</th>
        {candidate && <th className="pb-1 text-start" scope="col">{t('Candidate', '候选版')}</th>}
      </tr>
    </thead>
    <tbody>{[...groups].map(([group, items]) => {
      const cases = items.map(item => item.row);
      const baseline = cases.filter(row => !row.candidateOnly || row.original);
      const target = items.find(({ row }) => row.error ||
        (candidate ? row.candidateVerdict : row.originalVerdict)?.status !== 'pass') ?? items[0];
      return <tr key={group} data-case-group={group} className="border-t border-line">
        <th scope="row" className="py-2 pe-2 text-start align-top font-medium">
          <button type="button" onClick={() => onCase(target.number)} className="text-start text-accent-ink hover:underline">
            {caseGroupLabel(group, t)} {items.length}
          </button>
        </th>
        <CaseCounts counts={trialScores(baseline, 'original')} notPlanned={cases.length - baseline.length} active={!finished(run.stage)} />
        {candidate && <CaseCounts counts={trialScores(cases)} active={!finished(run.stage)} />}
      </tr>;
    })}</tbody>
  </table>;
}

function Overview({ run, onCase, onTab, onOpen }: Inspect) {
  const { t } = useI18n();
  const complete = reviewComplete(run.stage, run.acceptance);
  const acceptance = complete ? run.acceptance : undefined;
  const conditions = acceptance?.conditions;
  const concerns = acceptance && conditions?.filter(c => needsReview(acceptance, c));
  const gaps = acceptance?.conditions.filter(c => controlGap(acceptance, c));
  const counts = conditions?.length ? conditionCounts(conditions) : undefined;
  const explanation = run.steps?.find(item => item.understanding)?.understanding;
  return <section className="card grid min-w-0 gap-4 text-sm">
    <RunAssessment run={run} />
    <div className="hg-run-metrics">
      <button type="button" onClick={() => onTab('versions')}>
        {t('Revisions', '候选版本')}<b>{run.attempts?.length ?? 0}</b>
      </button>
      <button type="button" onClick={() => onTab('acceptance')}>
        {counts?.applicable ? t('Conditions passed', '验收条件通过') : t('Acceptance conditions', '验收条件')}
        <b>{counts ? counts.applicable ? counts.passed + ' / ' + counts.applicable : t('Not applicable', '不适用')
          : run.acceptance?.progress?.conditions ?? '—'}</b>
        {!!counts?.excluded && <span className="text-xs">{t('Excluded as not applicable', '不适用项已排除')} {counts.excluded}</span>}
      </button>
      {!!counts?.applicable && <>
        <button type="button" onClick={() => onTab('acceptance')}>
          {t('Conditions failed', '验收条件未通过')}<b>{counts.failed}</b>
        </button>
        <button type="button" onClick={() => onTab('acceptance')}>
          {t('Conditions unresolved', '验收条件待核实')}<b>{counts.unresolved}</b>
        </button>
      </>}
    </div>
    <CaseSummary run={run} onCase={onCase} />
    {run.delivery?.report && <DeliverySummary report={run.delivery.report} open={() => onTab('delivery')} />}
    {!!gaps?.length && <section className="grid gap-1 border-t border-line pt-3">
      <button type="button" className="justify-self-start text-start font-medium text-accent-ink hover:underline"
        onClick={() => onTab('acceptance')}>
        {t('Limits of the control checks', '反例识别仍有限制')} {gaps.length} ↗
      </button>
      <p className="text-xs text-warn">{gaps[0].description || gaps[0].requirement} · {t(
        'Check whether the scoring method can catch the specified error.',
        '需核实评分方法能否识别指定的错误。')}</p>
    </section>}
    {!!concerns?.length && <details className="customization-goal-details">
      <summary className="text-warn">{t('Failures, regressions or evidence gaps', '未通过、出现退步或证据不足的条件')} {concerns.length}</summary>
      <ul className="mt-2 grid list-disc gap-2 ps-5">
        {concerns.map(c => <li key={c.id}>
          <ConditionStatus condition={c} space={acceptance} /> {c.description || c.requirement}
          {c.reason && <p className="text-xs text-muted">{c.reason}</p>}</li>)}
      </ul>
      <button type="button" className="mt-2 text-accent-ink hover:underline" onClick={() => onTab('acceptance')}>
        {t('View supporting evidence', '查看验收依据')}</button>
    </details>}
    <VersionSummary run={run} onCase={onCase} onOpen={onOpen} />
    <section className="grid min-w-0 gap-2 border-t border-line pt-3">
      {complete && run.protocol && <ProtocolDetails protocol={run.protocol} />}
      <details className="customization-goal-details">
        <summary className="font-medium">{t('Full request', '完整定制需求')}</summary>
        <p className="mt-2 whitespace-pre-wrap">{run.goal}</p>
      </details>
      {explanation && explanation !== run.goal && <>
        <h3 className="mt-1 font-medium">{t('How the agent understood the request', '定制 Agent 的理解')}</h3>
        <p className="whitespace-pre-wrap">{explanation}</p>
      </>}
      {!!run.criteria?.length && <ul className="grid list-disc gap-1 ps-5 text-muted">
        {run.criteria.map((item, index) => <li key={index}>{item}</li>)}
      </ul>}
    </section>
    <Resources run={run} />
  </section>;
}

function Delivery({ run, onOpen }: Pick<Inspect, 'run' | 'onOpen'>) {
  const { t } = useI18n();
  const configs = deliveryConfigs(run);
  const skills = components(run);
  return <section className="card grid min-w-0 gap-4 text-sm">
    <RunAssessment run={run} />
    {(run.stage === 'ready' || run.delivery) && <p className="text-muted">
      {t('Target harness', '目标底座')} {runHarnessLabel(run)}
    </p>}
    <PackageOptions run={run} />
    {run.stage === 'unchanged' ? <p>{t('Only the starting version was assessed. No new package was generated.', '本次仅评测起始版本，没有生成新包。')}</p>
      : run.stage === 'ready' ? <>
        <h3 className="font-semibold">{t('Packaged components', '交付组件')} {skills.length}</h3>
        <ul className="grid gap-2">{skills.map(item => <li key={item.name} className="flex flex-wrap items-baseline gap-x-3">
          <strong>{item.name}</strong><span className="text-muted">{componentLabel(item.kind, t)} {item.origin?.version}</span>
          <span>{item.summary}</span>
        </li>)}</ul>
        {!!configs.length && <p>{t('Configuration files', '配置文件')} {configs.join(', ')}</p>}
        {!!skills.length && <button type="button" className="btn btn--sm justify-self-start" onClick={() => onOpen()}>
          {t('Inspect package files', '查看交付文件')}</button>}
      </> : <p className="text-muted">{t('No package available for download yet.', '尚无可下载的交付包。')}</p>}
    <DeliveryChecks run={run} standalone />
  </section>;
}

type FollowUp = { reuseSkill: boolean; clarify?: boolean; omitSkill?: string };

export default function CustomizationRun({ run, initialTab, onCreated, activate, activating, activationError, sendMessage, ...progress }: RunProps) {
  const { t } = useI18n();
  // Manual reports are stored separately and do not advance the run clock.
  // Keep new reports across tab changes until the next complete snapshot.
  const [reports, setReports] = useState<ManualRegrade[]>([]);
  const manualRegrades = [...new Map([...reports, ...(run.manualRegrades ?? [])].map(r => [r.id, r])).values()]
    .sort((a, b) => a.id - b.id);
  const [dialog, setDialog] = useState<{ kind: 'skill'; revision?: number } | FollowUp>();
  const close = () => setDialog(undefined);
  const done = finished(run.stage) && run.stage !== 'paused';
  const skills = components(run);
  const [tab, setTab] = useState<ProcessTab>(initialTab ?? (reviewComplete(run.stage) || run.stage === 'waiting' ? 'overview' : 'process'));
  const [visitedProcess, markVisited] = useState(tab === 'process');
  const [target, setTarget] = useState('');
  function browse(next: ProcessTab) {
    if (next === 'process') markVisited(true);
    setTab(next);
  }
  useEffect(() => {
    const open = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      setTab(id.startsWith('customization-round-') ? 'acceptance' : 'experiments');
      setTarget(id);
    };
    window.addEventListener('customization-go-case', open);
    return () => window.removeEventListener('customization-go-case', open);
  }, []);
  useLayoutEffect(() => {
    if (target) { focusCase(target); setTarget(''); }
  }, [target]);
  useLayoutEffect(() => {
    const button = document.getElementById('hg-tab-' + tab);
    const list = button?.parentElement;
    if (button && list && list.scrollWidth > list.clientWidth)
      list.scrollLeft = button.offsetLeft - (list.clientWidth - button.clientWidth) / 2;
  }, [tab]);
  const tabs: [ProcessTab, string][] = [
    ['overview', t('Overview', '概览')], ['process', t('Process', '定制过程')],
    ['versions', t('Plugins & revisions', '插件与版本')], ['experiments', t('Experiments & results', '实验与评测')],
    ['diagnosis', t('Diagnostics', '诊断')],
    ['acceptance', t('Acceptance', '需求验收')], ['delivery', t('Delivery', '交付')],
  ];
  const inspect: Inspect = {
    run, onTab: browse, onOpen: revision => setDialog({ kind: 'skill', revision }),
    onCase: (number, round) => showCase(caseId(number, round)),
  };
  const retained = run.stage === 'unchanged';
  const count = run.attempts?.length ?? 0;
  const chosen = selectedRevision(run);
  const policy = policyOptions(t).find(item => item.value === run.policy);
  const maySelect = run.stage === 'unchanged' || (run.stage === 'ready' && run.restored);
  const download = run.stage === 'ready' && run.downloadUrl?.startsWith('/api/customization/') ? run.downloadUrl : null;
  const versionHint = t('Select a version in project history to switch back. Your local installation stays unchanged.',
    '可在项目历史中重新选用早期版本。本地安装保持不变。');
  return <section className="customization-run mx-auto grid w-full min-w-0 max-w-[80rem] gap-4 [overflow-wrap:anywhere]">
    <div className="card grid gap-3">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 className="line-clamp-2 min-w-0 flex-[1_1_18rem]">{run.title}</h2>
        <div className="flex flex-wrap items-center gap-2">
          {done && !run.conversation?.nextRunId && run.stage !== 'waiting' && <button className="btn btn--ghost" id="customization-refine" type="button" aria-haspopup="dialog"
            onClick={() => setDialog({ reuseSkill: false })}>{t('Refine requirements', '修改需求')}</button>}
          {done && !run.conversation?.nextRunId && !retained && !deliveryRetry(run) && !!skills.length && run.stage !== 'waiting' && <button id="customization-retry" type="button"
            className="btn" aria-haspopup="dialog" onClick={() => setDialog({ reuseSkill: true })}>
            {run.stage === 'failed' || run.stage === 'cancelled' ? t('Retry comparison', '重新对比') : t('Try another input', '换个输入')}
          </button>}
          {(!!skills.length || !!count) && <button className="btn" id="customization-skill" type="button" aria-haspopup="dialog"
            onClick={() => setDialog({ kind: 'skill' })}>
            {retained && count ? t(`View ${count} trial candidate${count === 1 ? '' : 's'}`, `查看 ${count} 个候选版本`)
              : count ? t('Changes and files', '改动与文件') : t('View components', '查看组件')}
          </button>}
          {run.stage === 'waiting' && !run.conversation?.nextRunId && <button type="button"
            className={needsCriteriaReview(run) ? 'btn btn--primary' : 'btn'} id="customization-clarify" aria-haspopup="dialog"
            onClick={() => setDialog({ reuseSkill: false, clarify: true })}>{needsCriteriaReview(run)
              ? t('Review requirements and cases', '核对需求与用例') : t('Edit requirements and cases', '编辑需求与用例')}</button>}
          {maySelect && <Tooltip description={versionHint} align="end">
            {run.active ? <span tabIndex={0} role="status" className="badge badge--accent" id="customization-active">
              {retained ? t('Project uses the original', '项目当前使用原版') : t('Current project version', '项目当前版本')}
            </span> : <button className="btn" type="button" id="customization-activate" disabled={activating} onClick={activate}>
              {activating ? t('Selecting…', '正在选用…') : retained && run.baselineId ? t('Use baseline', '选用对照版')
                : retained ? t('Use original', '选用原版') : t('Adopt version', '选用此版')}
            </button>}
          </Tooltip>}
          {download && run.delivery?.report && tab !== 'delivery' && <button type="button"
            className="btn btn--primary" onClick={() => browse('delivery')}>{t('Export package', '导出交付包')}</button>}
          {download && !run.delivery?.report && <a className="btn btn--primary" id="customization-download" href={download} download>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
              strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 2v8m-3-3 3 3 3-3M2.5 10.5v2A1 1 0 0 0 3.5 13.5h9a1 1 0 0 0 1-1v-2" />
            </svg>
            {t('Download ZIP', '下载 ZIP')}
          </a>}
        </div>
      </header>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted">
        {(run.harness || run.harnessVersion) && <span>{runHarnessLabel(run)}</span>}
        {policy && !run.omitSkill && !run.variant && <Tooltip description={policy.detail}>
          <span id="customization-policy-result" tabIndex={0}>{t('Goal', '验收目标')} {policy.label}</span>
        </Tooltip>}
        {run.baselineId && <a id="customization-baseline-result" href={runHref(run.baselineId)}>
          {t('Baseline', '对照版')} #{run.baselineId.slice(0, 7)}
        </a>}
        <Models config={run} />
        <Requirements run={run} />
        <Sources run={run} />
        <PluginSources run={run} />
        {chosen && !run.reuseSkill &&
          <button type="button" id="customization-selected-attempt" className="font-medium text-accent-ink hover:underline"
            onClick={() => setDialog({ kind: 'skill' })} aria-haspopup="dialog">
            {t(`Agent selected revision ${chosen} of ${count}`, `主 Agent 选中第 ${chosen} 版，共 ${count} 版`)}
          </button>}
        {run.parentId && run.parentId !== run.baselineId && run.parentId !== run.conversation?.previousRunId &&
          <a className="ms-auto" href={runHref(run.parentId)}>{t('Previous run', '上一次运行')}</a>}
      </div>
      <Decision run={run} />
      {activationError && <p role="alert" className="error">
        {problem(activationError, t('Could not select this version.', '未能选用此版本。'))}
      </p>}
      <div className="grid gap-3 border-t border-line pt-3">
        <Progress run={run} {...progress} />
      </div>
      <CasePlans run={run} />
      <AnswerProgress run={run} />
      <RunConversation key={run.id} run={run} sendMessage={sendMessage} />
    </div>

    <div role="tablist" aria-label={t('Customization details', '定制详情')} className="hg-run-tabs">
      {tabs.map(([key, label], i) => <button type="button" key={key} role="tab" id={'hg-tab-' + key}
        aria-controls={'hg-panel-' + key} aria-selected={tab === key} tabIndex={tab === key ? 0 : -1}
        onClick={() => browse(key)} onKeyDown={event => {
          const ix = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[event.key];
          if (ix == null) return;
          event.preventDefault();
          const next = tabs[(ix + tabs.length) % tabs.length][0];
          browse(next);
          document.getElementById('hg-tab-' + next)?.focus();
        }}>{label}</button>)}
    </div>
    {tabs.map(([key]) => <div key={key} role="tabpanel" id={'hg-panel-' + key} aria-labelledby={'hg-tab-' + key}
      tabIndex={0} hidden={tab !== key} className="hg-run-panel">
      {key === 'overview' && tab === key && <Overview {...inspect} />}
      {key === 'process' && visitedProcess && <>
        <CustomizationProcess {...inspect} active={tab === key} />
        <CustomizationFindings run={run} />
      </>}
      {key === 'versions' && tab === key && <CustomizationVersions {...inspect} />}
      {key === 'diagnosis' && tab === key && <Diagnosis {...inspect} />}
      {key === 'experiments' && tab === key && <>
        <RunAssessment run={run} />
        {!!run.acceptance?.progress?.sealedCases && <p className="text-sm text-muted">
          {t('Sealed answers excluded from results', '密封答卷尚未计入结果')} {run.acceptance.progress.sealedCases}
        </p>}
        <ExecutionHistory run={run} />
        <div className="hg-experiment-tools flex min-w-0 flex-wrap gap-4">
          <CustomizationAnalysis run={run} />
          <CustomizationContrasts run={run} onCreated={onCreated} />
        </div>
        {!visibleCases(run.stage, run.comparisons, run.acceptance).length && (!run.trial || run.comparisons?.length) &&
          <p className="card text-sm text-muted">{t('No visible case results yet.', '尚无可查看的用例结果。')}</p>}
        <CustomizationCases run={{ ...run, manualRegrades }} onRegraded={report => setReports(old => [...old, report])} />
        <UnmeasuredProbes run={run} />
      </>}
      {key === 'acceptance' && tab === key && <div className="card grid min-w-0 gap-4">
        {reviewComplete(run.stage, run.acceptance) && run.protocol && <ProtocolDetails protocol={run.protocol} />}
        {!run.acceptance && !run.evaluationPlan && !run.coverage?.length && !run.rounds?.length &&
          <p className="text-sm text-muted">{t('No acceptance evidence recorded.', '本次运行尚无验收记录。')}</p>}
        <CustomizationCoverage run={run} standalone />
        <ReviewRounds run={run} standalone />
      </div>}
      {key === 'delivery' && tab === key && <Delivery {...inspect} />}
    </div>)}
    {dialog && 'kind' in dialog && <CustomizationSkills run={run} initialRevision={dialog.revision} onClose={close}
      onOmit={omitSkill => setDialog({ reuseSkill: true, omitSkill })} />}
    {dialog && 'reuseSkill' in dialog && <EditDialog parent={run} {...dialog} onClose={close} onCreated={onCreated} />}
  </section>;
}
