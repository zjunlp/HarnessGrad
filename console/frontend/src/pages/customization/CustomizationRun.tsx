import { useEffect, useState } from 'react';
import { Tooltip } from '../../components/primitives/Feedback';
import { SelectChevron } from '../../components/primitives/Select';
import { Timeline, TimelineItem, TimelineMarker } from '../../components/primitives/Timeline';
import { useI18n } from '../../core/preferences';
import { EditDialog, Models, policyOptions } from './CustomizationComposer';
import type { Activity, AgentStep, Run } from '../../../../../customization/contract';
import { finished, problem, runHref, runsPath, stageLabel, type RunControl } from './service';
import { canResume, runClock } from './customizationState';
import { CustomizationCoverage } from './CustomizationCoverage';
import { CustomizationAnalysis } from './CustomizationAnalysis';
import { CustomizationFindings } from './CustomizationFindings';
import DiscoverySource from './DiscoverySource';
import { listingUrl, providerName } from './discovery';
import { providers } from '../../../../../customization/src/discovery-contract';
import { CustomizationContrasts } from './CustomizationContrasts';
import { revisionScores, trialScores } from './contrastView';
import { reviewComplete } from './caseLinks';
import CustomizationCases, { DeliveryChecks, ReviewRounds } from './CustomizationCases';
import CustomizationSkills, { selectedRevision } from './CustomizationSkills';
import { componentLabel, components } from './componentTypes';
import './results.css';

type RunProps = {
  run: Run;
  control: (action: RunControl) => void;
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

function stepNotes(step: AgentStep) {
  const summary = step.summary.trim();
  const result = step.result?.trim();
  const detail = step.detail?.trim();
  const clean = (text?: string) => text?.replace(/\s+/g, ' ').replace(/[。.！!]+$/u, '');
  const showDetail = detail && clean(detail) !== clean(summary) && clean(detail) !== clean(result);
  const reason = ['propose_candidate', 'compare_without', 'compare_variant', 'add_probe', 'finish', 'ask_user'].includes(step.tool);
  return {
    summary: result && clean(result) === clean(summary) ? '' : summary,
    result,
    reason: showDetail && reason ? detail : undefined,
    detail: showDetail && !reason ? detail : undefined,
  };
}

function ToolResult({ text, failed }: { text: string; failed: boolean }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 220 || text.split('\n', 4).length > 3;
  return <div className={'customization-step-result ' + (failed ? 'text-bad' : 'text-ink')}>
    <p className={long && !expanded ? 'line-clamp-3' : undefined}>
      <span className="me-2 text-xs text-muted">{t('Result', '结果')}</span>{text}
    </p>
    {long && <button type="button" className="text-xs text-accent-ink hover:underline"
      aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t('Collapse', '收起结果') : t('Show full result', '展开完整结果')}
    </button>}
  </div>;
}

function AgentActions({ steps, active, time }: {
  steps: AgentStep[]; active: boolean; time: Intl.DateTimeFormat;
}) {
  const { t, language } = useI18n();
  const labels: Record<string, string> = {
    list_plugins: t('List plugin releases', '查看插件版本'),
    search_plugins: t('Search public plugins', '搜索公开插件'),
    inspect_plugin: t('Inspect a public plugin', '检查公开插件'),
    import_plugin: t('Import plugin components', '导入插件组件'),
    compare_variant: t('Compare component sets', '比较组件组合'),
    review_implementation: t('Review implementation', '独立审查实现'),
    prepare_trial: t('Prepare a trial', '准备试用'),
    propose_candidate: t('Propose a revision', '提出改动'),
    inspect_skill: t('Inspect a component', '查看组件'),
    search_skills: t('Search components', '查找组件'),
    recall_project: t('Review project history', '查阅项目经验'),
    search_knowledge: t('Find methods and experience', '检索方法与经验'),
    read_knowledge: t('Read an entry', '查看知识条目'),
    apply_method: t('Use a method', '引用方法'),
    save_knowledge: t('Save an entry', '保存知识条目'),
    revise_knowledge: t('Revise an entry', '修订知识条目'),
    delete_knowledge: t('Delete an entry', '删除知识条目'),
    add_probe: t('Add a public case', '补充公开试用'),
    analyze_python: t('Analyze data', '分析数据'),
    search_web: t('Search literature', '检索文献'),
    search_public_web: t('Search the web', '搜索公开网页'),
    download_source: t('Download source', '下载资料'),
    list_evidence: t('Review evidence', '查看资料与计算依据'),
    list_research_jobs: t('List background tasks', '查看后台任务'),
    wait_research_job: t('Wait for results', '等待后台任务'),
    cancel_research_job: t('Cancel a task', '取消后台任务'),
    list_sources: t('List sources', '查看资料清单'),
    read_source: t('Read source', '阅读资料'),
    prepare_acceptance: t('Prepare acceptance checks', '准备独立验收'),
    acceptance_status: t('Check review progress', '查看验收进度'),
    check_evidence: t('Check evidence', '核对研究依据'),
    record_finding: t('Record a finding', '记录研究判断'),
    review_findings: t('Check conflicting findings', '核对矛盾与更正'),
    fetch_source: t('Read an abstract', '查阅摘要'),
    compare_without: t('Test without a component', '移除组件做对照'),
    finish: t('Select a version', '确定版本'),
    ask_user: t('Ask for clarification', '请求补充'),
    check_candidate: t('Retest a candidate', '复测已有版本'),
  };
  return <Timeline className="customization-timeline">
    {steps.slice().reverse().map((step, index) => {
      const running = active && !step.outcome && step.endedAt == null;
      const duration = step.endedAt == null ? null : (step.endedAt - step.startedAt) / 1000;
      const status = running ? t('Running', '进行中') : step.outcome === 'done' ? t('Done', '已完成')
        : step.outcome === 'waiting' ? t('Waiting', '等待补充') : step.outcome === 'error' ? t('Failed', '失败') : t('Incomplete', '未完成');
      const label = Object.hasOwn(labels, step.tool) ? labels[step.tool] : step.tool;
      const { summary, result, reason, detail } = stepNotes(step);
      return <TimelineItem key={steps.length - index} data-tool={step.tool}
        tone={running ? 'live' : step.outcome === 'error' ? 'bad' : 'muted'}>
        <div className="customization-step">
          <time className="text-xs text-muted tabular-nums">{time.format(step.startedAt)}</time>
          <strong className="font-medium">{label}</strong>
          <div className="grid min-w-0 gap-1">
            {summary && summary !== label && <span className="whitespace-pre-wrap">{summary}</span>}
            {reason && <p className="whitespace-pre-wrap text-muted">{reason}</p>}
            {result && result !== label && <ToolResult text={result} failed={step.outcome === 'error'} />}
            {detail && <details className="text-xs text-muted">
              {step.tool === 'analyze_python' ? <>
                <summary>{t('Python code', '查看 Python 代码')}</summary>
                <pre className="mt-1 whitespace-pre-wrap font-mono leading-relaxed">{detail}</pre>
              </> : <>
                <summary>{t('Details', '查看详情')}</summary>
                <p className="mt-1 whitespace-pre-wrap leading-relaxed">{detail}</p>
              </>}
            </details>}
          </div>
          <span className={'text-xs tabular-nums ' + (step.outcome === 'error' ? 'text-bad' : 'text-muted')}>
            {status}
            {duration !== null && <span className="ms-2">
              {duration.toLocaleString(language, { maximumFractionDigits: 2 })}{t('s', ' 秒')}
            </span>}
          </span>
        </div>
      </TimelineItem>;
    })}
  </Timeline>;
}

// Background research and review can report progress while the main request is still in flight.
function currentModelWait(run: Run) {
  if (finished(run.stage) || run.stage === 'queued' || run.stage === 'pausing') return;
  for (let i = run.activities.length - 1; i >= 0; i--) {
    const item = run.activities[i];
    if (item.role === 'service') return;
    if (item.role === 'planner' && item.model) return item.model.phase === 'started' ? item : undefined;
  }
}

function ModelWait({ since }: { since: number }) {
  const { t } = useI18n();
  const seconds = Math.max(0, Math.floor((useNow(true) - since) / 1000));
  return <span id="customization-model-wait" className="tabular-nums">
    {t(`Waiting for a model response (${seconds}s)`, `正在等待模型回复，已等 ${seconds} 秒`)}
  </span>;
}

function Progress({ run, control, pending, controlError }: Pick<RunProps, 'run' | 'control' | 'pending' | 'controlError'>) {
  const { language, t } = useI18n();
  const active = !finished(run.stage);
  const steps = run.steps ?? [];
  const latest = steps.at(-1);
  const notes = latest && stepNotes(latest);
  const completed = run.stage === 'ready' || run.stage === 'unchanged';
  const highlight = latest?.outcome === 'error'
    ? completed ? undefined : notes?.result
    : notes?.reason || notes?.result || notes?.summary;
  const [panel, setPanel] = useState<'steps' | 'activity' | 'closed'>();
  const expanded = panel ?? (active ? latest ? 'steps' : 'activity' : 'closed');
  const time = new Intl.DateTimeFormat(language, { timeStyle: 'medium', hour12: false });
  const activity = run.activities.at(-1);
  const waiting = currentModelWait(run);
  function activityText({ model, text }: Activity) {
    if (!model) return text;
    if (model.phase === 'started') return t('Requested a model response', '已请求模型回复');
    const seconds = (model.durationMs / 1000).toLocaleString(language, { maximumFractionDigits: 1 });
    return model.phase === 'completed'
      ? t(`Model replied after ${seconds}s`, `已收到模型回复，耗时 ${seconds} 秒`)
      : t(`Model request failed after ${seconds}s`, `模型请求失败，耗时 ${seconds} 秒`);
  }
  const roles = {
    service: t('Service', '系统'), planner: t('Planner', '定制'), reviewer: t('Reviewer', '核对'),
    original: run.omitSkill || run.variant ? t('Full set', '完整组合') : run.baselineId ? t('Baseline', '对照版') : t('Before', '定制前'),
    candidate: run.variant ? t('Modified set','调整后') : run.omitSkill ? t('Reduced set', '移除组件后') : t('After', '定制后'),
  };
  return <>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <div className="flex items-center gap-2" role="status" id="customization-stage" data-stage={run.stage}>
        <TimelineMarker tone={active ? 'live' : run.stage === 'failed' ? 'bad' : run.stage === 'waiting' || run.stage === 'paused' ? 'warn' : run.stage === 'cancelled' ? 'muted' : 'ok'} />
        <span className="text-sm font-semibold">
          {run.baselineId && run.stage === 'unchanged' ? t('Baseline retained', '保留对照版')
            : run.baselineId && run.stage === 'baseline' ? t('Testing baseline', '正在试用对照版') : stageLabel(run.stage, t)}
        </span>
      </div>
      <Elapsed run={run} />
      {latest && <button type="button" id="customization-agent-toggle" className="btn btn--ghost btn--sm text-accent-ink"
        aria-expanded={expanded === 'steps'} aria-controls="customization-agent-steps"
        onClick={() => setPanel(expanded === 'steps' ? 'closed' : 'steps')}>
        {t('Agent actions', '主 Agent 操作')} {steps.length} <SelectChevron />
      </button>}
      {run.activities.length > 0 && <button type="button" className="btn btn--ghost btn--sm text-muted"
        aria-expanded={expanded === 'activity'} aria-controls="customization-activities"
        onClick={() => setPanel(expanded === 'activity' ? 'closed' : 'activity')}>
        {t('Activity', '运行记录')} <SelectChevron />
      </button>}
      {run.usage && <span className="text-xs text-muted tabular-nums">
        {t('Pi calls', 'Pi 调用')} {run.usage.calls.toLocaleString(language)}
        <span className="ms-3">{t('Input', '输入')} {run.usage.input.toLocaleString(language)} tokens</span>
        <span className="ms-3">{t('Output', '输出')} {run.usage.output.toLocaleString(language)} tokens</span>
      </span>}
      {!run.delivery && run.restored !== undefined && run.mode === 'live' && <span className="ms-auto text-xs text-muted">
        {run.restored ? t('Fresh install verified', '已通过新项目重装检查') : t('Fresh install not verified', '新项目重装未通过检查')}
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
      {canResume(run) && <button type="button" className="btn btn--primary ms-auto" id="customization-resume"
        onClick={() => control('resume')} disabled={!!pending}>
        {pending === 'resume' ? t('Resuming…', '正在继续…') : t('Resume from checkpoint', '从断点继续')}
      </button>}
    </div>
    {waiting && expanded !== 'activity' &&
      <div className="flex items-baseline gap-2 text-sm">
        <time className="text-xs tabular-nums text-muted">{time.format(waiting.at)}</time>
        <span className="text-muted">{roles.planner}</span>
        <ModelWait since={waiting.at} />
      </div>}
    {active && expanded !== 'activity' && activity && activity.role !== 'planner' &&
      <div id="customization-current-activity" className="flex min-w-0 items-baseline gap-2 text-sm">
        <time className="text-xs tabular-nums text-muted">{time.format(activity.at)}</time>
        <span className="text-muted">{roles[activity.role]}</span>
        <span className="min-w-0 [overflow-wrap:anywhere]">{activity.text}</span>
      </div>}
    {latest && <div id="customization-agent-steps" hidden={expanded !== 'steps'}
      className="max-h-60 overflow-auto rounded-xl bg-inset p-3">
      {expanded === 'steps' && <AgentActions steps={steps} time={time} active={active} />}
    </div>}
    {expanded === 'closed' && highlight && highlight !== run.conclusion && highlight !== run.question &&
      <p className="line-clamp-3 border-s-2 border-[var(--accent-line)] ps-3 text-sm/6 whitespace-pre-wrap">
        <span className="me-2 font-medium text-accent-ink">{t('Agent', '主 Agent')}</span>{highlight}
      </p>}
    {run.activities.length > 0 && <div hidden={expanded !== 'activity'} id="customization-activities"
      className="max-h-40 overflow-auto rounded-xl bg-inset p-3">
      <Timeline className="customization-timeline">
        {run.activities.slice().reverse().map((activity, index) => <TimelineItem key={run.activities.length - index}
          tone={index === 0 && active ? 'live' : 'muted'}>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <time className="text-xs text-muted tabular-nums">{time.format(activity.at)}</time>
            <span className="min-w-16 text-xs font-medium text-muted">{roles[activity.role]}</span>
            <span className="flex-[1_1_16rem] whitespace-pre-wrap">
              {activity === waiting && expanded === 'activity'
                ? <ModelWait since={activity.at} /> : activityText(activity)}
            </span>
          </div>
        </TimelineItem>)}
      </Timeline>
    </div>}
    {run.error && <p role="alert" className="error">{run.error}</p>}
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
          <time>{time.format(job.startedAt)}</time><code>{job.tool}</code>
          <span className={job.status === 'error' ? 'text-bad' : undefined}>{jobs[job.status]}</span>
        </p>)}
      </details>}
      {sources.map(({ url, title, excerpt, id, filename, sha256, passages }, index) => {
        const href = sourceLink(url);
        return <section key={index}>
          {href ? <a href={href} target="_blank" rel="noopener noreferrer">{title || href}</a>
            : <span className="font-medium">{title || url}</span>}
          {title && <p className="text-xs text-muted">{url}</p>}
          {id && filename && <a className="mt-1 inline-block text-xs" data-source-download={id}
            href={runsPath + '/' + encodeURIComponent(run.id) + '/sources/' + encodeURIComponent(id)} download={filename}>
            {t('Download ', '下载 ')}{filename}
          </a>}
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

function RevisionEvidence({ run, onOpen }: { run: Run; onOpen: (revision: number) => void }) {
  const { t } = useI18n();
  const chosen = selectedRevision(run);
  const attempts = run.attempts ?? [];
  if (!reviewComplete(run.stage) || attempts.length < 2 || !attempts.some(item => item.comparisons?.length)) return null;
  const reviews = (candidate: number) => (candidate === chosen ? run.comparisons ?? []
    : (run.rounds ?? []).filter(row => row.candidate === candidate).flatMap(row => row.comparisons))
    .filter(item => item.kind === 'validation');
  const score = ({ passed, failed, unresolved, missing }: ReturnType<typeof trialScores>) => {
    const measured = passed + failed;
    if (!measured && !unresolved && !missing) return <span className="text-muted">{t('Not tested', '未测')}</span>;
    return <>
      {measured > 0 && <span>{passed} / {measured}</span>}
      {unresolved > 0 && <span className="block text-xs text-warn">{t('Inconclusive', '未判定')} {unresolved}</span>}
      {missing > 0 && <span className="block text-xs text-muted">{t('Missing', '缺少结果')} {missing}</span>}
    </>;
  };
  return <details id="customization-evidence" className="customization-goal-details text-sm">
    <summary className="cursor-pointer text-accent-ink">{t('Compare revisions', '对比各版结果')}</summary>
    <p className="mt-2 text-xs text-muted">{t('Counts show passed cases out of graded cases. Select a revision to inspect its files and trial answers.',
      '分数为通过数 / 已判定数。点击版本可查看改动、文件和试用回答。')}</p>
    <table className="mt-2 w-full table-fixed text-start text-sm">
      <thead className="text-muted"><tr>
        <th className="w-[18%] text-start">{t('Revision', '版本')}</th>
        <th className="w-[42%] text-start">{t('Changes and components', '改动与组件')}</th>
        <th>{t('Trials passed', '公开试用通过')}</th>
        <th>{t('Review cases passed', '复核通过')}</th>
      </tr></thead>
      <tbody>{attempts.map((attempt, i) => <tr key={i} data-revision={i + 1} className="border-t border-line">
        <td className="py-2"><button className="text-accent-ink hover:underline" type="button" aria-haspopup="dialog"
          onClick={() => onOpen(i + 1)}>{t(`Revision ${i + 1}`, `第 ${i + 1} 版`)}</button>
          {chosen === i + 1 && <span className="ms-2 text-accent-ink">{t('Selected', '选中')}</span>}</td>
        <td className="py-2 pe-3">
          <span className="line-clamp-2">{attempt.changes.join(t(', ', '、')) || attempt.reason}</span>
          <details className="text-xs text-muted">
            <summary>{t('Components', '组件')} {attempt.skills.length}</summary>
            {attempt.skills.map(skill => <div key={skill.name}>
              {skill.name} {componentLabel(skill.kind, t)} {skill.origin?.version}
            </div>)}
          </details>
        </td>
        <td className="text-center tabular-nums">{score(revisionScores(run, attempt))}</td>
        <td className="text-center tabular-nums">{score(trialScores(reviews(i + 1)))}</td>
      </tr>)}</tbody>
    </table>
  </details>;
}

function Decision({ run }: { run: Run }) {
  const { t } = useI18n();
  const decision = run.decision && {
    recommend: t('Recommended for trial', '推荐试用'),
    keep: run.baselineId ? t('Keep the baseline', '建议保留对照版') : t('Keep the original', '建议保留原版'),
    review: run.policy === 'trial' ? t('Trial only', '仅供试用') : t('Review before adopting', '需要你复核'),
    clarify: t('Clarification needed', '需要你确认'),
  }[run.decision];
  if (!decision && !run.question && !run.conclusion && !run.limitations?.length) return null;
  return <section id="customization-decision" className="grid gap-2 border-t border-line pt-3">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      {decision && <h3 className={'text-base font-semibold ' + (run.decision === 'review' ? 'text-warn' : 'text-accent-ink')}>
        {decision}
      </h3>}
      {(run.question || run.conclusion) && <p className="flex-[1_1_20rem] text-sm/6 whitespace-pre-wrap">
        {run.question || run.conclusion}
      </p>}
    </div>
    {run.question && run.conclusion && run.conclusion !== run.question && <p className="text-muted">{run.conclusion}</p>}
    {!!run.limitations?.length && <ul className="grid list-disc gap-1 ps-5 text-muted">
      {run.limitations.map((item, i) => <li key={i}>{item}</li>)}
    </ul>}
  </section>;
}

type FollowUp = { reuseSkill: boolean; clarify?: boolean; omitSkill?: string };

export default function CustomizationRun({ run, onCreated, activate, activating, activationError, ...progress }: RunProps) {
  const { t } = useI18n();
  const [dialog, setDialog] = useState<{ kind: 'skill'; revision?: number } | FollowUp>();
  const close = () => setDialog(undefined);
  const done = finished(run.stage) && run.stage !== 'paused';
  const skills = components(run);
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
          {done && run.stage !== 'waiting' && <button className="btn btn--ghost" id="customization-refine" type="button" aria-haspopup="dialog"
            onClick={() => setDialog({ reuseSkill: false })}>{t('Refine requirements', '修改需求')}</button>}
          {done && !retained && !!skills.length && run.stage !== 'waiting' && <button id="customization-retry" type="button"
            className="btn" aria-haspopup="dialog" onClick={() => setDialog({ reuseSkill: true })}>
            {run.stage === 'failed' || run.stage === 'cancelled' ? t('Retry comparison', '重新对比') : t('Try another input', '换个输入')}
          </button>}
          {(!!skills.length || !!count) && <button className="btn" id="customization-skill" type="button" aria-haspopup="dialog"
            onClick={() => setDialog({ kind: 'skill' })}>
            {retained && count ? t(`View ${count} trial candidate${count === 1 ? '' : 's'}`, `查看 ${count} 个候选版本`)
              : count ? t('Changes and files', '改动与文件') : t('View components', '查看组件')}
          </button>}
          {run.stage === 'waiting' && <button type="button" className="btn btn--primary" id="customization-clarify" aria-haspopup="dialog"
            onClick={() => setDialog({ reuseSkill: false, clarify: true })}>{t('Reply', '补充信息')}</button>}
          {maySelect && <Tooltip description={versionHint} align="end">
            {run.active ? <span tabIndex={0} role="status" className="badge badge--accent" id="customization-active">
              {retained ? t('Project uses the original', '项目当前使用原版') : t('Current project version', '项目当前版本')}
            </span> : <button className="btn" type="button" id="customization-activate" disabled={activating} onClick={activate}>
              {activating ? t('Selecting…', '正在选用…') : retained && run.baselineId ? t('Use baseline', '选用对照版')
                : retained ? t('Use original', '选用原版') : t('Adopt version', '选用此版')}
            </button>}
          </Tooltip>}
          {download && <a className="btn btn--primary" id="customization-download" href={download} download>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
              strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 2v8m-3-3 3 3 3-3M2.5 10.5v2A1 1 0 0 0 3.5 13.5h9a1 1 0 0 0 1-1v-2" />
            </svg>
            {t('Download ZIP', '下载 ZIP')}
          </a>}
        </div>
      </header>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted">
        {run.harnessVersion && <span>{run.harness === 'pi' ? 'Pi' : 'Codex'} {run.harnessVersion}</span>}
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
        {run.parentId && run.parentId !== run.baselineId && <a className="ms-auto" href={runHref(run.parentId)}>{t('Previous run', '上一次运行')}</a>}
      </div>
      <Decision run={run} />
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-2">
        <CustomizationCoverage run={run} />
        <CustomizationAnalysis run={run} />
        <CustomizationFindings run={run} />
        <CustomizationContrasts run={run} onCreated={onCreated} />
        <RevisionEvidence run={run} onOpen={revision => setDialog({ kind: 'skill', revision })} />
        <ReviewRounds run={run} />
        <DeliveryChecks run={run} />
      </div>
      {activationError && <p role="alert" className="error">
        {problem(activationError, t('Could not select this version.', '未能选用此版本。'))}
      </p>}
      <div className="grid gap-3 border-t border-line pt-3">
        <Progress run={run} {...progress} />
      </div>
    </div>

    <CustomizationCases run={run} />
    {dialog && 'kind' in dialog && <CustomizationSkills run={run} initialRevision={dialog.revision} onClose={close}
      onOmit={omitSkill => setDialog({ reuseSkill: true, omitSkill })} />}
    {dialog && 'reuseSkill' in dialog && <EditDialog parent={run} {...dialog} onClose={close} onCreated={onCreated} />}
  </section>;
}
