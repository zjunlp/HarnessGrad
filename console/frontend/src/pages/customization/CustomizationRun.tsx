import { comparisonVersion } from '../../../../../customization/src/baseline';
import { useEffect, useLayoutEffect, useState } from 'react';
import { Tooltip } from '../../components/primitives/Feedback';
import { TimelineMarker } from '../../components/primitives/Timeline';
import { useI18n } from '../../core/preferences';
import { EditDialog, Models, policyOptions } from './CustomizationComposer';
import type { ManualRegrade, Run } from '../../../../../customization/contract';
import type { FieldAction } from '../../../../../customization/src/field/choice-contract';
import type { OpinionAuthor, OpinionValidity } from '../../../../../customization/src/field/types';
import type { OpinionRevision } from '../../../../../customization/src/material-groups';
import { finished, problem, runHref, runsPath, stageLabel, type ActivateOptions, type RunControl } from './service';
import { canResume, needsCriteriaReview, runClock } from './customizationState';
import { CustomizationCoverage } from './CustomizationCoverage';
import { assessedConditions, caseGroup, conditionCounts, needsReview } from './acceptanceView';
import { trialScores } from './contrastView';
import { Methods as ScoringMethods } from './ScoringDetails';
import { ProtocolDetails } from './EvaluationDetails';
import { ConditionStatus, RiskSummary } from './CustomizationAcceptance';
import { CustomizationAnalysis } from './CustomizationAnalysis';
import { CustomizationFindings } from './CustomizationFindings';
import { RunConversation, type SendMessage } from './RunConversation';
import { AnswerProgress, CasePlans } from './CasePlans';
import { deliveryRetry, ExecutionHistory, NextAction, RunAssessment, selectionLabels } from './RunAssessment';
import { FieldObservations, OutcomeSummary, PairedResults } from './EvidenceReport';
import { FieldDecision, FieldReview } from './FieldReview';
import { DeliveryStatus, DeliverySummary, PackageOptions, SupplementChecks, useSupplementChecks, useVerifiedDownload } from './DeliveryReport';
import { DeliveryWorkbench } from './DeliveryWorkbench';
import { Diagnosis } from './Diagnosis';
import DiscoverySource from './DiscoverySource';
import { listingUrl, providerName } from './discovery';
import { providers } from '../../../../../customization/src/discovery-contract';
import { CustomizationContrasts } from './CustomizationContrasts';
import CustomizationProcess, { Resources } from './CustomizationProcess';
import { CustomizationVersions, VersionSummary } from './CustomizationVersions';
import type { ProcessTab } from './processView';
import type { Inspect } from './ProcessDetails';
import { caseId, focusCase, showCase, reviewComplete, visibleCases, publicObservations, type CaseTarget } from './caseLinks';
import { PublicObservations } from './PublicObservations';
import CustomizationCases, { caseGroupLabel, DeliveryChecks, ReviewRounds, UnmeasuredProbes } from './CustomizationCases';
import { TrialScopeLinks } from './TrialScope';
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
  activate: (options?: ActivateOptions) => void;
  activating: boolean;
  activationError?: Error;
  applyDirectControl?: (body: Record<string, unknown>) => void;
  runUserVerification?: () => void;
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
    [t('Everyday request', '日常请求'), run.dailyRequest],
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
  const recommendation = run.assessment?.recommendation;
  const status = run.policy !== 'trial' && run.decision !== 'clarify' && recommendation && {
    pending: t('No recommendation submitted', '尚未提交选版建议'),
    abstained: t('Reviewer declined to recommend a version', '验收方明确不作推荐'),
    stale: t('Previous recommendation needs reassessment', '原建议已失效，需重新评审'),
    proposed: undefined,
  }[recommendation];
  const decision = status || run.decision && {
    ...selectionLabels(t, run),
    recommend: t('Recommended for trial', '推荐试用'),
    review: run.policy === 'trial' ? t('Trial only', '仅供试用') : t('Review before adopting', '采用前需复核'),
    clarify: t('Clarification needed', '需要你确认'),
  }[run.decision];
  if (!decision) return null;
  const deferred = status || run.decision === 'review' || run.decision === 'no_selection';
  return <h3 data-recommendation={recommendation} className={'text-base font-semibold ' + (deferred ? 'text-warn' : 'text-accent-ink')}>
    {run.decision !== 'clarify' && <span className="me-2 text-xs font-normal text-muted">{t('Recommendation', '选版建议')}</span>}
    {decision}
  </h3>;
}

function Decision({ run }: { run: Run }) {
  const { t } = useI18n();
  const released = reviewComplete(run.stage, run.acceptance);
  if (run.fieldReview && (released || !run.question)) return <FieldDecision run={run} />;
  const assessed = released || deliveryRetry(run);
  if (!run.question && (!assessed || (!run.decision && !run.assessment?.recommendation && !run.conclusion && !run.limitations?.length))) return null;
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
        <th className="pb-1 text-start" scope="col">{t('First answers by case type', '各类用例首答')}</th>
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

type Rechecks = { rechecks: ReturnType<typeof useSupplementChecks> };

function Overview({ run, onCase, onTab, onOpen, rechecks }: Inspect & Rechecks) {
  const { t } = useI18n();
  const complete = reviewComplete(run.stage, run.acceptance);
  const acceptance = complete && !run.fieldReview ? run.acceptance : undefined;
  const conditions = acceptance && assessedConditions(acceptance.conditions, run.evidenceReport);
  const concerns = conditions?.filter(needsReview);
  const counts = conditions?.length ? conditionCounts(conditions) : undefined;
  const groups = complete && run.coverage?.length ? conditionCounts(run.coverage) : undefined;
  const report = complete && run.evidenceReport;
  const explanation = run.steps?.find(item => item.understanding)?.understanding;
  const observations = publicObservations(run);
  return <section className="card grid min-w-0 gap-4 text-sm">
    {run.fieldReview ? <>
      <FieldReview run={run} />
      {complete && run.assessment?.observations
        ? <FieldObservations run={run} onTab={onTab} />
        : <CaseSummary run={run} onCase={onCase} />}
    </> : report ? <OutcomeSummary run={run} report={report} onTab={onTab} /> : <>
      <RunAssessment run={run} />
      <div className="hg-run-metrics">
        {groups ? <button type="button" onClick={() => onTab('acceptance')}>
          {t('Requirement groups passed', '要求组通过')}
          <b>{groups.applicable ? groups.passed + ' / ' + groups.applicable : t('Not applicable', '不适用')}</b>
          <span className="text-xs">{t('Grouped by source wording', '按要求原文分组')}</span>
        </button> : <button type="button" onClick={() => onTab('versions')}>
          {t('Revisions', '候选版本')}<b>{run.attempts?.length ?? 0}</b>
        </button>}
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
    </>}
    <TrialScopeLinks run={run} onCase={onCase} />
    {!!observations.length && <button type="button" className="justify-self-start text-start text-accent-ink hover:underline"
      onClick={() => showCase('customization-observations-heading')}>
      {t('Public observations', '公开观察')} {observations.length} · {t('Ungraded', '未评分')}
    </button>}
    {run.delivery?.report && <DeliverySummary report={run.delivery.report} supplements={rechecks.receipts} open={() => onTab('delivery')} />}
    {acceptance && !report && <RiskSummary space={acceptance} open={() => onTab('acceptance')} />}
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

function Delivery({ run, onOpen, rechecks }: Pick<Inspect, 'run' | 'onOpen'> & Rechecks) {
  const { t } = useI18n();
  const configs = deliveryConfigs(run);
  const skills = components(run);
  return <section className="card grid min-w-0 gap-4 text-sm">
    {!run.fieldReview && !run.evidenceReport && <RunAssessment run={run} />}
    {(run.stage === 'ready' || run.delivery) && <p className="text-muted">
      {t('Target harness', '目标底座')} {runHarnessLabel(run)}
    </p>}
    <DeliveryWorkbench run={run} />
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
    <SupplementChecks key={run.id + run.delivery?.archiveSha256} run={run} rechecks={rechecks} />
  </section>;
}

type FollowUp = { reuseSkill: boolean; clarify?: boolean; omitSkill?: string };

function opinionAuthorLabel(author: OpinionAuthor, t: ReturnType<typeof useI18n>['t']) {
  return {
    planner: t('Lead agent (planner)', '定制主 Agent (planner)'),
    reviewer: t('Reviewer', '验收方 (reviewer)'),
    user: t('User', '用户 (user)'),
    service: t('Service', '服务 (service)'),
  }[author];
}

function opinionDecisionLabel(decision: NonNullable<OpinionRevision['decision']>, run: Run, t: ReturnType<typeof useI18n>['t']) {
  if (decision === 'clarify') return t('Clarification needed', '需要确认');
  return selectionLabels(t, run)[decision];
}

function opinionActionLabel(action: FieldAction, t: ReturnType<typeof useI18n>['t']) {
  return {
    trial: t('Try on a limited basis', '有限试用'),
    use: t('Use under the stated conditions', '按所述条件使用'),
    avoid: t('Do not use for now', '暂不使用'),
    replace: t('Switch to the candidate', '建议换用候选版'),
    retain: t('Keep the starting version', '建议保留起始版'),
    split: t('Choose by use case', '根据用途分别使用两版'),
    defer: t('Undecided', '尚未决定'),
  }[action];
}

function opinionValidityLabel(validity: OpinionValidity, t: ReturnType<typeof useI18n>['t']) {
  return {
    valid: t('Valid', '有效'),
    superseded: t('Superseded', '已替代'),
    invalidated: t('Invalidated', '已失效'),
    pending_review: t('Pending review', '待复核'),
    withheld_access: t('Conditions omitted by access boundary', '适用条件受授权边界限制未展示'),
  }[validity];
}

function reportDownloadHref(baseUrl: string) {
  const path = new URL(baseUrl, 'https://console.invalid');
  path.searchParams.set('format', 'report');
  return path.pathname + path.search;
}

export default function CustomizationRun({ run, initialTab, onCreated, activate, activating, activationError, sendMessage, applyDirectControl, runUserVerification, ...progress }: RunProps) {
  const { t } = useI18n();
  // Manual reports are stored separately and do not advance the run clock.
  // Keep new reports across tab changes until the next complete snapshot.
  const rechecks = useSupplementChecks(run);
  const directDownload = useVerifiedDownload(run);
  const [reports, setReports] = useState<ManualRegrade[]>([]);
  const manualRegrades = [...new Map([...reports, ...(run.manualRegrades ?? [])].map(r => [r.id, r])).values()]
    .sort((a, b) => a.id - b.id);
  const [dialog, setDialog] = useState<{ kind: 'skill'; revision?: number } | FollowUp>();
  const close = () => setDialog(undefined);
  const done = finished(run.stage) && run.stage !== 'paused';
  const skills = components(run);
  const [tab, setTab] = useState<ProcessTab>(initialTab ?? (reviewComplete(run.stage) || run.stage === 'waiting' ? 'overview' : 'process'));
  const [visitedProcess, markVisited] = useState(tab === 'process');
  const [target, setTarget] = useState<CaseTarget>();
  function browse(next: ProcessTab) {
    if (next === 'process') markVisited(true);
    setTab(next);
  }
  useEffect(() => {
    const open = (event: Event) => {
      const destination = (event as CustomEvent<CaseTarget>).detail;
      setTab(destination.id.startsWith('customization-round-') ? 'acceptance' : 'experiments');
      setTarget(destination);
    };
    window.addEventListener('customization-go-case', open);
    return () => window.removeEventListener('customization-go-case', open);
  }, []);
  useLayoutEffect(() => {
    if (target) { focusCase(target); setTarget(undefined); }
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
  const comparison = comparisonVersion(run);
  const retained = run.stage === 'unchanged';
  const count = run.attempts?.length ?? 0;
  const chosen = selectedRevision(run);
  const policy = policyOptions(t).find(item => item.value === run.policy);
  const releasedReport = reviewComplete(run.stage, run.acceptance) && (run.fieldReview || run.evidenceReport);
  const selectPerm = run.operationPermissions?.selectForProject;
  const selectAllowed = selectPerm ? selectPerm.allowed : !run.selectionRestriction;
  const maySelect = selectAllowed && (run.stage === 'unchanged' || (run.stage === 'ready' && (selectPerm ? true : Boolean(run.restored))));
  const selectionBlockReason = !selectAllowed && (run.stage === 'ready' || run.stage === 'unchanged')
    ? (selectPerm?.reason ?? run.selectionRestriction)
    : (!selectPerm ? run.selectionRestriction : undefined);
  const safeDownloadUrl = run.downloadUrl?.startsWith('/api/customization/') ? run.downloadUrl : null;
  const selfDownloadAllowed = run.operationPermissions?.selfDownload.allowed ?? Boolean(safeDownloadUrl);
  const download = run.stage === 'ready' && selfDownloadAllowed
    ? (safeDownloadUrl ?? (run.operationPermissions?.selfDownload.allowed ? runsPath + '/' + encodeURIComponent(run.id) + '/download' : null))
    : null;
  const reportDownloadAllowed = run.operationPermissions?.reportDownload.allowed ?? false;
  const reportHref = reportDownloadHref(download || safeDownloadUrl || runsPath + '/' + encodeURIComponent(run.id) + '/download');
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
          {selectionBlockReason && <span className="text-xs text-warn">{selectionBlockReason}</span>}
          {maySelect && <Tooltip description={versionHint} align="end">
            {run.active ? <span tabIndex={0} role="status" className="badge badge--accent" id="customization-active">
              {run.versionKind === 'bare' ? t('Project uses bare harness', '项目当前使用裸底座')
                : retained ? t('Project uses the original', '项目当前使用原版') : t('Current project version', '项目当前版本')}
            </span> : <button className="btn" type="button" id="customization-activate" disabled={activating}
              onClick={() => activate(run.versionKind === 'bare' ? { bare: true } : undefined)}>
              {activating ? t('Selecting…', '正在选用…')
                : run.versionKind === 'bare' ? t('Use bare harness', '选用裸底座')
                : retained && run.baselineId ? t('Use baseline', '选用对照版')
                : retained ? t('Use original', '选用原版') : t('Use this version', '选用此版')}
            </button>}
          </Tooltip>}
          {download && run.delivery?.report && tab !== 'delivery' && <button type="button"
            className="btn btn--primary" onClick={() => browse('delivery')}>{t('Export package', '导出交付包')}</button>}
          {download && !run.delivery?.report && <a className="btn btn--primary" id="customization-download" href={download} download
            onClick={event => {
              event.preventDefault();
              void directDownload.save(download, 'lightweight', (run.skill?.name || run.skills?.[0]?.name || run.id) + '.zip');
            }}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
              strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 2v8m-3-3 3 3 3-3M2.5 10.5v2A1 1 0 0 0 3.5 13.5h9a1 1 0 0 0 1-1v-2" />
            </svg>
            {directDownload.downloading ? t('Verifying…', '正在核验…') : t('Download ZIP', '下载 ZIP')}
          </a>}
          {reportDownloadAllowed && (!download || !run.delivery?.report) && <a className="btn btn--ghost" id="customization-report-download" href={reportHref} download
            onClick={event => {
              event.preventDefault();
              void directDownload.save(reportHref, 'report', 'delivery-report.json');
            }}>
            {directDownload.downloading === 'report' ? t('Verifying report…', '正在核验报告…') : t('Download report (JSON)', '下载报告（JSON）')}
          </a>}
        </div>
      </header>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted">
        {(run.harness || run.harnessVersion) && <span>{runHarnessLabel(run)}</span>}
        {run.fieldReview && <span id="customization-field-mode">{t('Independent trial enabled', '已开启独立试用')}</span>}
        {policy && !run.omitSkill && !run.variant && <Tooltip description={policy.detail}>
          <span id="customization-policy-result" tabIndex={0}>{t('Goal', '验收目标')} {policy.label}</span>
        </Tooltip>}
        {comparison.id ? <a id="customization-baseline-result" href={runHref(comparison.id)}>
          {t('Baseline', '对照版')} #{comparison.id.slice(0, 7)}
        </a> : <span>{t('Starting version without components', '起始版为无组件底座')}</span>}
        {comparison.differs && run.projectSelection && <span className="text-warn">
          {t('This comparison does not use the current project selection as its baseline.',
            '本次对照不是项目当前选用版，换版建议仅针对受测起始版。')}
          <a className="ms-1" href={runHref(run.projectSelection.id)}>
            {t('Project selection', '当前选用')} #{run.projectSelection.id.slice(0, 7)}
          </a>
        </span>}
        <Models config={run} />
        <Requirements run={run} />
        <Sources run={run} />
        <PluginSources run={run} />
        {chosen && !run.reuseSkill &&
          <button type="button" id="customization-selected-attempt" className="font-medium text-accent-ink hover:underline"
            onClick={() => setDialog({ kind: 'skill' })} aria-haspopup="dialog">
            {t(`Revision under evaluation: ${chosen} of ${count}`, `本次评测第 ${chosen} 版，共 ${count} 版`)}
          </button>}
        {run.parentId && run.parentId !== run.baselineId && run.parentId !== run.conversation?.previousRunId &&
          <a className="ms-auto" href={runHref(run.parentId)}>{t('Previous run', '上一次运行')}</a>}
      </div>
      {directDownload.error && <p role="alert" className="error text-xs">{directDownload.error}</p>}
      {directDownload.receipt && <div role="status" className="grid gap-1 rounded-lg border border-line bg-inset p-2.5 text-xs">
        <p className="font-medium text-ok">
          {t('Verified SHA-256 before save', '保存前已核验 SHA-256')} · {directDownload.receipt.filename}
        </p>
        <p className="font-mono text-muted">
          SHA-256 <code className="break-all text-ink">{directDownload.receipt.sha256}</code>
        </p>
      </div>}
      <Decision run={run} />
      {run.priorDeliveryReview && <section className="grid gap-1 rounded-lg border border-line bg-inset p-3 text-xs" role="status">
        <strong className="text-warn">
          {t('This new version has not commissioned a delivery-version independent review.',
            '本新版本尚未另行委托交付版独立意见。')}
        </strong>
        <p className="text-muted">
          {t(`Prior reviewed version: #${run.priorDeliveryReview.runId.slice(0, 7)}. `,
            `此前已独立评审旧版：#${run.priorDeliveryReview.runId.slice(0, 7)}。`)}
          {run.priorDeliveryReview.note}
        </p>
      </section>}
      {run.restoreContinuity && <section className="grid gap-1 rounded-lg border border-line bg-inset p-3 text-xs" role="status">
        <strong className="text-warn">
          {run.restoreContinuity.mode === 'snapshot' || run.restoreContinuity.archived
            ? t('Read-only snapshot archive — excluded from automatic resume, outbound search, knowledge recall, and default baseline inheritance. Select explicitly when reusing under current permissions.',
              '只读快照归档（snapshot）：允许按权限只读查阅历史，已排除自动续跑、外发、知识召回和默认基线继承；如需复用请显式选择并核对当前许可。')
            : t('Restored from continuous migration. Evidence with unverified independence is not treated as unseen.',
              '连续迁移恢复记录。独立性未核实的证据不自动视作未见证据。')}
        </strong>
        {run.restoreContinuity.unverifiedIndependence && <p className="text-muted">
          {t('Evidence with unverified independence from this snapshot is not treated as unseen.',
            '该快照中独立性未核实的证据不自动证明未见表现。')}
        </p>}
        {run.restoreContinuity.reason && <p className="text-muted">{run.restoreContinuity.reason}</p>}
      </section>}
      {run.userVerification && <section id="customization-user-verification" className="grid gap-1.5 rounded-lg border border-line bg-inset p-3 text-xs">
        <div className="flex flex-wrap items-baseline gap-2">
          <strong className="font-semibold text-ink">{t('User-only verification (isolated)', '仅供用户核验结果（已与研发和交付包隔离）')}</strong>
          <span className={run.userVerification.status === 'passed' ? 'text-ok' : run.userVerification.status === 'failed' ? 'text-bad' : 'text-warn'}>
            {run.userVerification.status}
          </span>
          <span className="text-muted">
            {t(`Mandatory passed ${run.userVerification.mandatoryPassed}, failed ${run.userVerification.mandatoryFailed}, unmeasured ${run.userVerification.mandatoryUnmeasured}`,
              `必检通过 ${run.userVerification.mandatoryPassed}，未通过 ${run.userVerification.mandatoryFailed}，未测 ${run.userVerification.mandatoryUnmeasured}`)}
          </span>
        </div>
        {run.userVerification.constraintReason && <p className="text-warn">{run.userVerification.constraintReason}</p>}
        {applyDirectControl && !!run.userVerification.results.length && <ul className="grid gap-1 pt-1">
          {run.userVerification.results.map(item => {
            const shared = run.sharedUserMaterials?.some(entry => entry.caseId === item.caseId);
            return <li key={item.caseId} className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{item.caseId}</span>
              <span className="text-muted">{item.status}</span>
              <span className="text-muted">{item.reason}</span>
              {shared ? <span className="text-accent-ink">{t('Explicitly shared', '已显式分享给研发')}</span>
                : <button type="button" className="btn btn--sm btn--ghost"
                  onClick={() => applyDirectControl({ action: 'share_user_cases', caseIds: [item.caseId], includeResult: true })}>
                  {t('Share this case', '仅分享此条给研发')}
                </button>}
            </li>;
          })}
        </ul>}
      </section>}
      {run.developmentOpinion && <section id="customization-development-opinion" className="grid gap-1 rounded-lg border border-line bg-inset p-3 text-xs">
        <div className="flex flex-wrap items-baseline gap-2">
          <strong className="font-semibold text-ink">
            {t('Original development opinion (preserved)', '原研发意见（原样保留）')}
          </strong>
          {run.developmentOpinion.decision && <span className="font-medium text-muted">
            {run.developmentOpinion.decision === 'recommend' ? t('Recommended for trial', '推荐试用')
              : run.developmentOpinion.decision === 'review' ? t('Review before adopting', '采用前需复核')
              : opinionDecisionLabel(run.developmentOpinion.decision, run, t)}
          </span>}
        </div>
        {run.developmentOpinion.conclusion && <p className="whitespace-pre-wrap text-muted">{run.developmentOpinion.conclusion}</p>}
      </section>}
      {run.regradeSuspension && <section className="grid gap-1 rounded-lg border border-line bg-inset p-3 text-xs" role="status">
        <strong className="text-warn">
          {t('Recommendation suspended after partial scoped regrade failure (old and new scores are not mixed).',
            '范围重判出现部分失败，已挂起原选版推荐（未混用旧分与新分）。')}
        </strong>
        <p className="text-muted">
          {t('Failed comparisons: ', '失败案例：')}
          {run.regradeSuspension.failedComparisons.map(item => `#${item.comparison} (${item.reason})`).join(', ')} · {run.regradeSuspension.reason}
        </p>
      </section>}
      {(run.materialReceipt || run.outboundPolicy || applyDirectControl) && <details className="customization-goal-details text-xs">
        <summary>{t('Material permissions & live controls', '材料用途回执与实时直接控制')}</summary>
        <div className="mt-2 grid gap-2 rounded-lg bg-inset p-3">
          {run.materialReceipt && <ul className="grid gap-1.5">
            {run.materialReceipt.groups.map(group => {
              const policy = run.materialGroups?.find(item => item.id === group.groupId);
              const revoked = Boolean(policy?.revokedAt);
              const sharedCount = policy?.sharedCaseIds?.length ?? 0;
              return <li key={group.groupId} className="flex flex-wrap items-center gap-2">
                <strong className="text-ink">{group.label}</strong>
                <span className="text-muted">({group.purpose} / {group.releaseTiming})</span>
                {policy?.caseCount !== undefined && <span className="text-muted">{t(`${policy.caseCount} case(s)`, `${policy.caseCount} 条`)}</span>}
                {sharedCount > 0 && <span className="text-accent-ink">{t(`Shared ${sharedCount}`, `已显式分享 ${sharedCount} 条`)}</span>}
                {revoked && <span className="text-bad">{t('Revoked', '已撤权')}</span>}
                <span className="text-muted">{group.notes}</span>
                {applyDirectControl && policy && !revoked && <button type="button" className="btn btn--sm btn--ghost"
                  onClick={() => applyDirectControl({ action: 'revoke_material', groupId: policy.id, reason: '用户通过控制台撤回该组材料权限' })}>
                  {t('Revoke', '撤权')}
                </button>}
              </li>;
            })}
          </ul>}
          {!!run.developmentCases?.length && <p className="text-muted">
            {t(`Active development extra cases: ${run.developmentCases.length}`, `当前有效研发附加用例：${run.developmentCases.length} 条`)}
          </p>}
          {run.outboundPolicy && <p className="text-muted">
            {t('Outbound policy: ', '当前外发策略：')}
            {t('Remote model', '远端模型')}={run.outboundPolicy.remoteModel ? t('on', '允许') : t('off', '禁止')} ·{' '}
            {t('Tool network', '联网检索')}={run.outboundPolicy.toolNetwork ? t('on', '允许') : t('off', '禁止')} ·{' '}
            {t('Hosted search', '托管搜索')}={run.outboundPolicy.hostedSearch ? t('on', '允许') : t('off', '禁止')}
          </p>}
          {applyDirectControl && <div className="flex flex-wrap gap-2 pt-1">
            {run.outboundPolicy?.toolNetwork !== false && <button type="button" className="btn btn--sm"
              onClick={() => applyDirectControl({ action: 'restrict_outbound', outboundPolicy: { toolNetwork: false, hostedSearch: false } })}>
              {t('Stop network search now', '立即停用联网检索')}
            </button>}
            {run.outboundPolicy?.remoteModel !== false && <button type="button" className="btn btn--sm"
              onClick={() => applyDirectControl({ action: 'restrict_outbound', outboundPolicy: { remoteModel: false } })}>
              {t('Stop remote model calls', '立即禁止远端模型')}
            </button>}
            {!run.publicationBlocked && <button type="button" className="btn btn--sm btn--ghost"
              onClick={() => applyDirectControl({ action: 'block_publication', reason: '用户通过控制台直接控制禁止发布' })}>
              {t('Block publication', '禁止对外发布')}
            </button>}
            {runUserVerification && (run.stage === 'ready' || run.stage === 'unchanged') &&
              run.materialGroups?.some(g => g.purpose === 'user_only' && !g.revokedAt) && <button type="button" className="btn btn--sm"
                onClick={runUserVerification}>
                {t('Run user verification', '执行用户核验')}
              </button>}
          </div>}
        </div>
      </details>}
      {!!run.opinionRevisions?.length && <details className="customization-goal-details text-xs" id="customization-opinion-revisions">
        <summary>{t('Formal opinion revisions', '正式意见更正记录')} {run.opinionRevisions.length}</summary>
        <ul className="mt-2 grid gap-2 rounded-lg bg-inset p-3">
          {run.opinionRevisions.map(rev => <li key={rev.id} className="grid gap-0.5">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <code>{rev.id}</code>
              <strong className="text-ink">{opinionAuthorLabel(rev.author, t)}</strong>
              {rev.supersedes && <span className="text-warn">{t('Supersedes', '更正原意见')} <code>{rev.supersedes}</code></span>}
              {rev.rebuts && <span className="text-accent-ink">{t('Rebuts', '反驳意见')} <code>{rev.rebuts}</code></span>}
              {rev.decision && <span className="font-medium">{opinionDecisionLabel(rev.decision, run, t)}</span>}
              {rev.action && <span className="font-medium">{opinionActionLabel(rev.action, t)}</span>}
              {rev.condition && <span className="text-muted">({rev.condition})</span>}
            </div>
            <p className="whitespace-pre-wrap">{rev.basis}</p>
            {!!rev.limitations.length && <ul className="list-disc ps-4 text-muted">
              {rev.limitations.map((item, i) => <li key={i}>{item}</li>)}
            </ul>}
          </li>)}
        </ul>
      </details>}
      {!!run.opinions?.length && <details className="customization-goal-details text-xs" id="customization-opinions">
        <summary>{t('Signed opinions & validity', '署名意见与当前有效性')} {run.opinions.length}</summary>
        <ul className="mt-2 grid gap-2 rounded-lg bg-inset p-3">
          {run.opinions.map(op => {
            const withheld = op.validity === 'withheld_access';
            const inactive = op.validity !== 'valid' && !withheld;
            return <li key={op.id} data-opinion-validity={op.validity} className="grid gap-0.5 border-t border-line pt-1.5 first:border-t-0 first:pt-0">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <code>{op.id}</code>
                <strong className="text-ink">{opinionAuthorLabel(op.author, t)}</strong>
                <span className={op.validity === 'valid' ? 'text-ok' : 'text-warn'}>
                  {opinionValidityLabel(op.validity, t)}
                  {op.supersededBy ? ` (${op.supersededBy})` : ''}
                </span>
                {op.supersedes && <span className="text-muted">{t('Supersedes', '更正')} <code>{op.supersedes}</code></span>}
                {op.rebuts && <span className="text-muted">{t('Rebuts', '反驳')} <code>{op.rebuts}</code></span>}
                {!withheld && op.decision && <span className="font-medium">{opinionDecisionLabel(op.decision, run, t)}</span>}
                {!withheld && op.action && <span className="font-medium">{opinionActionLabel(op.action, t)}</span>}
                {!withheld && op.condition && <span className="text-muted">({op.condition})</span>}
              </div>
              {withheld ? <p className="text-muted">
                {op.validityReason || t('Conditions omitted by access boundary', '适用条件受授权边界限制未展示')}
              </p> : <>
                {op.text && <p className="whitespace-pre-wrap">{op.text}</p>}
                {inactive && op.validityReason && <p className="whitespace-pre-wrap text-warn">{op.validityReason}</p>}
              </>}
            </li>;
          })}
        </ul>
      </details>}
      {activationError && <p role="alert" className="error">
        {problem(activationError, t('Could not select this version.', '未能选用此版本。'))}
      </p>}
      <div className="grid gap-3 border-t border-line pt-3">
        <Progress run={run} {...progress} />
      </div>
      {!releasedReport && <><CasePlans run={run} /><AnswerProgress run={run} /></>}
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
      {key === 'overview' && tab === key && <Overview {...inspect} rechecks={rechecks} />}
      {key === 'process' && visitedProcess && <>
        <CustomizationProcess {...inspect} active={tab === key} />
        <CustomizationFindings run={run} />
      </>}
      {key === 'versions' && tab === key && <CustomizationVersions {...inspect} />}
      {key === 'diagnosis' && tab === key && <Diagnosis {...inspect} />}
      {key === 'experiments' && tab === key && <>
        {!run.fieldReview && <RunAssessment run={run} />}
        <PairedResults run={run} />
        {releasedReport && <><CasePlans run={run} /><AnswerProgress run={run} /></>}
        <PublicObservations run={run} />
        <ExecutionHistory run={run} />
        <div className="hg-experiment-tools flex min-w-0 flex-wrap gap-4">
          <CustomizationAnalysis run={run} />
          <CustomizationContrasts run={run} onCreated={onCreated} />
        </div>
        {!visibleCases(run.stage, run.comparisons, run.acceptance).length && (!run.trial || !!run.comparisons?.length) &&
          <p className="card text-sm text-muted">{t('No visible case results yet.', '尚无可查看的用例结果。')}</p>}
        <CustomizationCases run={{ ...run, manualRegrades }} onRegraded={report => setReports(old => [...old, report])} />
        <UnmeasuredProbes run={run} />
      </>}
      {key === 'acceptance' && tab === key && <div className="card grid min-w-0 gap-4">
        {reviewComplete(run.stage, run.acceptance) && run.protocol && <ProtocolDetails protocol={run.protocol} />}
        {!run.acceptance && !run.coverage?.length && !run.rounds?.length &&
          <p className="text-sm text-muted">{t('No acceptance evidence recorded.', '本次运行尚无验收记录。')}</p>}
        <CustomizationCoverage run={run} standalone />
        <ReviewRounds run={run} standalone />
      </div>}
      {key === 'delivery' && tab === key && <Delivery {...inspect} rechecks={rechecks} />}
    </div>)}
    {dialog && 'kind' in dialog && <CustomizationSkills run={run} initialRevision={dialog.revision} onClose={close}
      onOmit={omitSkill => setDialog({ reuseSkill: true, omitSkill })} />}
    {dialog && 'reuseSkill' in dialog && <EditDialog parent={run} {...dialog} onClose={close} onCreated={onCreated} />}
  </section>;
}
