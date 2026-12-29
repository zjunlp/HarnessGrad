import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Run, Work } from '../../../../../customization/contract';
import { useI18n } from '../../core/preferences';
import { TimelineMarker } from '../../components/primitives/Timeline';
import Select from '../../components/primitives/Select';
import { AcceptanceProgress } from './CustomizationAcceptance';
import { ProcessDetails, type Inspect } from './ProcessDetails';
import { busy, executionTotals, processItems, processText, type ProcessItem } from './processView';
import { activityLabels, type ProcessLabels } from './processLabels';
import { finished } from './customizationState';
import { runHarnessLabel } from './answerHarness';
import { diagnosis } from './diagnosisView';

function PublicReview({ run }: { run: Run }) {
  const { t } = useI18n();
  const items = run.collaboration?.exchanges;
  if (!items?.length) return null;
  const current = items.at(-1)!;
  const waiting = !current.reply && !current.error && !finished(run.stage);
  return <details className="customization-goal-details min-w-0">
    <summary>{t('Agent collaboration', '研发与验收 Agent 交流')} ({items.length})
      {waiting && <span className="ms-3 text-muted">{t('Waiting for reviewer', '正在等待验收 Agent 回复')}</span>}
    </summary>
    <p className="mt-2 text-xs text-muted">{t('Autonomous exchanges between the lead agent and acceptance agent during development.',
      '研发过程中主 Agent 与验收 Agent 按需直接交流。若委托了交付版独立意见，交付版核验仍在新独立上下文中进行。')}</p>
    <ol className="grid gap-4 max-h-96 overflow-auto py-3">
      {items.map((item, i) => <li key={item.id} className="grid gap-1.5 whitespace-pre-wrap [overflow-wrap:anywhere]">
        <div className="text-xs text-muted">
          {t('Exchange ', '第 ')}{i + 1}{t('', ' 次')}　{item.candidate ? t('Candidate ', '候选版本 ') + item.candidate : t('Starting version', '起始版本')}
          {item.repliedAt != null && <span className="ms-3">
            {((item.repliedAt - item.requestedAt) / 1000).toFixed(1)} {t('s elapsed', '秒，含暂停时间')}
          </span>}
          {!!item.trialExecutions?.length && <span className="ms-3">
            {t('Trial runs ', '实测执行 ')}{item.trialExecutions.length}
          </span>}
        </div>
        <p><strong>{t('Lead agent', '主 Agent')}</strong>　{item.question}</p>
        {item.focus && <p className="text-xs text-muted"><strong>{t('Focus', '核查重点')}</strong>　{item.focus}</p>}
        {!!item.files?.length && <p className="text-xs text-muted">
          <strong>{t('Files', '关注文件')}</strong>　{item.files.map(f => f.path ? `${f.component}/${f.path}` : f.component).join(', ')}
        </p>}
        {item.reply && <p><strong>{t('Acceptance agent', '验收 Agent')}</strong>　{item.reply}</p>}
        {!!item.findings?.length && <ul className="grid gap-1.5 border-s-2 border-line ps-3 text-xs">
          {item.findings.map((finding, j) => <li key={j} className="grid gap-0.5">
            <span><code>{finding.component}/{finding.path}</code>{finding.example != null ? ` · ${t('Trial', '试用')} ${finding.example}` : ''}</span>
            <span>{finding.risk}</span>
            {finding.evidence && <span className="text-muted">{finding.evidence}</span>}
          </li>)}
        </ul>}
        {item.error && <div className="text-xs text-bad">{item.error}</div>}
      </li>)}
    </ol>
  </details>;
}

function LiveStatus({ run, items, labels, onSelect }: {
  run: Run; items: ProcessItem[]; labels: ProcessLabels; onSelect: (item: ProcessItem) => void;
}) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!busy(run)) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [run.stage]);
  if (!busy(run)) return null;
  const running = items.filter(item => item.state === 'live');
  const nested = new Set(running.map(item => item.parent));
  const foreground = running.filter(item => !nested.has(item.id));
  const last = run.activities.at(-1);
  return <div className="hg-current grid gap-2" aria-label={t('In progress', '当前工作')}>
    {foreground.map(item => {
      const waiting = item.tool === 'model' || item.events[0]?.trace?.request != null;
      const lastState = item.events.at(-1)?.trace?.state;
      const age = Math.max(0, now - item.at);
      const seconds = Math.floor(age / 1000);
      return <button key={item.id} type="button" className="hg-live-job" onClick={() => onSelect(item)}>
        <span className="font-medium">{labels.owner(item)}</span>
        {item.caseNo != null && <span>{t('Case ', '用例 ')}{item.caseNo}</span>}
        {!!item.candidate && item.role !== 'original' && <span>{t('Rev. ' + item.candidate, '第 ' + item.candidate + ' 版')}</span>}
        <span className="min-w-0 flex-1 truncate" id={waiting && item.role === 'planner' ? 'customization-model-wait' : undefined}>
          {waiting ? lastState === 'receiving' ? t('Receiving model response', '正在接收模型回复')
            : t(`Waiting for a model response (${seconds}s)`, `正在等待模型回复，已等 ${seconds} 秒`)
            : labels.title(item)}
        </span>
        {(!waiting || lastState === 'receiving') && <span className="text-xs tabular-nums text-muted">{labels.duration(age)}</span>}
      </button>;
    })}
    {last && last.role !== 'planner' && !foreground.some(item => item.events.includes(last)) &&
      <div id="customization-current-activity" className="flex min-w-0 flex-wrap items-baseline gap-2 text-sm">
        <span className="text-muted">{t('Last update', '最近更新')}</span>
        <span className="min-w-0 flex-[1_1_15rem]">{labels.activityText(last)}</span>
        <span className="text-xs tabular-nums text-muted">{now - last.at < 1000 ? t('Just now', '刚刚') :
          t('Last seen ', '') + labels.duration(now - last.at) + t(' ago', '前')}</span>
      </div>}
    <AcceptanceProgress run={run} />
  </div>;
}

export function Resources({ run }: { run: Run }) {
  const { t, language } = useI18n();
  const labels = activityLabels(t, run);
  const items = useMemo(() => processItems(run), [run]);
  const totals = executionTotals(items);
  const planner = run.plannerMetrics;
  const actor = run.actorUsage;
  const requests = items.filter(i => i.events[0]?.trace?.request != null);
  const measured = !!actor?.reportedAttempts && !!actor.reportedRequests;
  const partial = actor && (actor.reportedRequests < actor.requests || actor.reportedAttempts < actor.attempts);
  const issues = useMemo(() => diagnosis(run, items), [run, items]);
  const recovered = issues.filter(issue => issue.state === 'recovered').length;
  const rejected = items.filter(i => i.state === 'rejected');
  const fmt = (value?: number) => value == null ? '—' : value.toLocaleString(language);
  const usageCells = (usage: Run['usage']) => <>
    <td>{fmt(usage?.calls)}</td><td>{fmt(usage?.calls ? usage.input : undefined)}</td>
    <td>{fmt(usage?.calls ? usage.output : undefined)}</td><td>{fmt(usage?.requests)}</td>
    <td>{fmt(usage?.retries)}</td><td className={usage?.missingUsage ? 'text-warn' : undefined}>{fmt(usage?.missingUsage)}</td>
  </>;
  return <details className="customization-goal-details min-w-0 text-sm">
    <summary className="text-accent-ink">{t('Time and usage', '耗时与用量')}</summary>
    <div className="mt-3 overflow-x-auto">
      <table className="hg-usage w-full text-end text-xs tabular-nums">
        <thead><tr><th>{t('Work', '工作')}</th><th>{t('Recorded time', '已记录用时')}</th>
          <th>{t('Customization model calls with usage', '有用量的定制模型调用')}</th><th>{t('Input tokens', '输入 token')}</th><th>{t('Output tokens', '输出 token')}</th>
          <th>{t('Requests', '请求次数')}</th><th>{t('Retries', '重试')}</th><th>{t('Missing usage reports', '未上报用量')}</th>
        </tr></thead>
        <tbody>{(Object.keys(labels.works) as Work[]).map(work => {
          const usage = run.usageByWork?.[work];
          const timing = totals.get(work);
          if (!timing && !usage) return null;
          return <tr key={work}><td>{labels.works[work]}</td>
            <td>{timing ? labels.duration(timing.ms) : '—'}</td>
            {usageCells(usage)}</tr>;
        })}
        {run.usage && <tr><th>{t('Customization total', '定制模型合计')}</th><td>—</td>{usageCells(run.usage)}</tr>}
        </tbody>
      </table>
    </div>
    <p className="mt-2 text-xs text-muted">{t(
      'Requests include retries. Token totals cover reported usage only, including input cache reads and writes.',
      '请求次数包含重试，token 仅合计已上报用量，输入含缓存读写。')}</p>
    {planner && <section className="mt-3 grid gap-1.5 text-xs tabular-nums">
      <h4 className="font-medium">{t('Customization model requests', '定制模型请求')}</h4>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>{t('Requests', '请求次数')} {fmt(planner.requests)}</span>
        <span>{t('Request bytes', '请求总字节数')} {fmt(planner.requestBytes)}</span>
        <span>{t('Retries', '重试')} {fmt(planner.retries)}</span>
        <span>{t('Request failures', '请求失败')} {fmt(planner.failures)}</span>
        {!!planner.missingUsage && <span className="text-warn">{t('Missing usage reports', '缺失用量记录')} {fmt(planner.missingUsage)}</span>}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>{t('Cache read tokens', '缓存读取 token')} {fmt(planner.cacheRead)}</span>
        <span>{t('Cache write tokens', '缓存写入 token')} {fmt(planner.cacheWrite)}</span>
        <span>{t('Tool argument corrections', '工具参数格式纠正')} {fmt(planner.corrections)}</span>
        <span>{t('Local context compactions', '本地上下文压缩')} {fmt(planner.compactions)}</span>
        {!!planner.compactionFailures && <span className="text-warn">{t('Compaction failures', '压缩失败')} {fmt(planner.compactionFailures)}</span>}
      </div>
    </section>}
    <section className="mt-3 grid gap-1.5 border-t border-line pt-3 text-xs tabular-nums">
      <h4 className="font-medium">{t('Answer model', '答题模型')} · {runHarnessLabel(run)}</h4>
      {measured ? <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>{t('Input tokens', '输入 token')} {fmt(actor.input)}</span>
        <span>{t('Output tokens', '输出 token')} {fmt(actor.output)}</span>
        {partial && <span className="text-warn">{t('Partial usage', '用量上报不完整')}</span>}
      </div> : <span className="text-muted">{t('Token usage not reported', '未上报 token 用量')}</span>}
      {actor ? <>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <span>{t('Attempts reporting usage', '已上报用量的执行')} {fmt(actor.reportedAttempts)}/{fmt(actor.attempts)}</span>
          <span>{t('Requests reporting usage', '已上报用量的请求')} {fmt(actor.reportedRequests)}/{fmt(actor.requests)}</span>
        </div>
        <p className="text-muted">{t(
          'Counts completed and failed attempts. Host-observed requests count even without token usage. Reused answers add no requests.',
          '统计已结束的实际执行，包括失败尝试。未上报 token 的请求仍按宿主记录计数，复用答卷不重复计入。')}</p>
      </> : !!requests.length && <span>{t('Recorded requests', '已记录请求')} {fmt(requests.length)}</span>}
    </section>
    <p className="mt-2 flex flex-wrap gap-4 text-xs">
      {!!run.steps?.length && <span>{t('Main agent tools', '主 Agent 工具调用')} {run.steps.length}</span>}
      {!!issues.length && <span>{t('Issues', '异常')} {issues.length} · {t('Recovered', '已恢复')} {recovered}</span>}
      {!!rejected.length && <span>{t('Checks returned', '退回核对')} {rejected.length}</span>}
    </p>
    <p className="mt-2 text-xs text-muted">{t('Operations can overlap. Dashes mean no measurement.',
      '不同操作可以并行，横线表示未记录。')}</p>
  </details>;
}

type Props = Inspect & { active: boolean };
export default function CustomizationProcess(props: Props) {
  const { run, active } = props;
  const { t, language } = useI18n();
  const labels = useMemo(() => activityLabels(t, run), [t, run]);
  const time = useMemo(() => new Intl.DateTimeFormat(language, { timeStyle: 'medium', hour12: false }), [language]);
  const items = useMemo(() => processItems(run), [run]);
  const [selection, select] = useState<string>();
  const [filter, setFilter] = useState('');
  const [role, setRole] = useState('');
  const [tool, setTool] = useState('');
  const [revision, setRevision] = useState('');
  const [problems, setProblems] = useState(false);
  const [all, setAll] = useState(false);
  const snapshot = () => new Set(items.map(item => item.id));
  const [pausedAt, setPausedAt] = useState<Set<string> | null>(() => finished(run.stage) ? snapshot() : null);
  const follow = pausedAt === null;
  const list = useRef<HTMLDivElement>(null);
  const query = filter.trim().toLocaleLowerCase();
  const filtered = useMemo(() => items.filter(item =>
    (all || !!query || !!role || !!tool || !!revision || !item.lowLevel || item.state !== 'done' || item.id === selection) &&
    (!role || item.role === role || item.work === role) && (!tool || item.tool === tool) &&
    (!revision || String(item.candidate) === revision) &&
    (!problems || ['rejected', 'error', 'interrupted', 'waiting'].includes(item.state)) &&
    (!query || [labels.title(item), labels.owner(item), processText(item)].join(' ').toLocaleLowerCase().includes(query))
  ), [all, query, role, tool, revision, items, problems, labels, selection]);
  // A completed request can disappear from the filtered list as a new activity arrives.
  const newCount = pausedAt ? filtered.filter(item => !pausedAt.has(item.id)).length : 0;
  const focus = filtered.find(item => item.id === selection)
    ?? (follow ? filtered.at(-1) : filtered.slice().reverse().find(item => item.step) ?? filtered.at(-1));
  function pause(item = focus) {
    if (follow) setPausedAt(snapshot());
    select(item?.id);
  }
  function pick(item: ProcessItem) {
    if (!filtered.includes(item)) {
      setRole(''); setTool(''); setRevision(''); setProblems(false); setFilter(''); setAll(true);
    }
    pause(item);
  }
  const tools = new Map(items.filter(item => item.tool).map(item => [item.tool!, labels.title(item)]));
  const availableRoles = Object.entries({ ...labels.roles, acceptance: labels.works.acceptance, review: labels.works.review,
    authoring: labels.works.authoring, grading: labels.works.grading })
    .filter(([key]) => items.some(i => i.role === key || i.work === key));
  const revisions = [...new Set(items.flatMap(item => item.candidate != null ? [item.candidate] : []))].sort((a, b) => a - b);
  const trials = run.trialJobs ?? [];
  useLayoutEffect(() => {
    const el = list.current;
    if (active && el && follow) el.scrollTop = el.scrollHeight;
  }, [active, follow, filtered.length, run.updatedAt]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!active || !el || follow) return;
    const row = el.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (row && (row.offsetTop < el.scrollTop || row.offsetTop + row.offsetHeight > el.scrollTop + el.clientHeight))
      el.scrollTop = row.offsetTop - el.clientHeight / 3;
  }, [active, focus?.id]);
  return <section className="card grid min-w-0 gap-4 text-sm" id="customization-process">
    {active && <LiveStatus run={run} items={items} labels={labels} onSelect={pick} />}
    <PublicReview run={run} />
    {trials.length > 0 && <section className="grid min-w-0 gap-1.5 text-xs">
      <h3 className="font-medium">{t('Background trials', '后台试用')} {trials.length}</h3>
      <ul className="grid max-h-44 gap-1.5 overflow-auto">
        {trials.map(job => {
          const step = items.find(item => item.id === job.stepId);
          return <li key={job.id} data-trial-status={job.status} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            {step ? <button type="button" className="text-accent-ink hover:underline" onClick={() => pick(step)}>
              {labels.title(step)} · <code>{job.id.slice(0, 8)}</code>
            </button> : <code>{job.tool} · {job.id.slice(0, 8)}</code>}
            <span className={job.status === 'failed' ? 'text-bad' : job.status === 'interrupted' ? 'text-warn' : undefined}>
              {labels.trials[job.status]}
            </span>
            {job.endedAt != null && <span className="text-muted">{labels.duration(job.endedAt - job.startedAt)}</span>}
            <span>{t('Executions', '执行记录')} {job.executions.length}</span>
            {job.summary && <span className="min-w-0 flex-[1_1_16rem] text-muted">{job.summary}</span>}
          </li>;
        })}
      </ul>
    </section>}
    <div className="hg-process-filters">
      <button type="button" className="btn btn--sm" onClick={() => props.onTab('diagnosis')}>
        {t('Issues and retries', '异常与重试')}</button>
      <input type="search" className="input text-sm" aria-label={t('Search activity', '搜索定制过程')}
        placeholder={t('Search activity', '搜索定制过程')} value={filter} onChange={event => setFilter(event.target.value)} />
      {availableRoles.length > 1 && <Select aria-label={t('Agent', '执行者')} className="input text-sm" value={role} onValueChange={setRole}
        options={[{ value:'', label:t('All roles','所有角色') }, ...availableRoles.map(([value,label]) => ({value,label}))]} />}
      {!!tools.size && <Select aria-label={t('Tool','工具')} className="input text-sm" value={tool} onValueChange={setTool}
        options={[{ value:'', label:t('All tools','所有工具') }, ...Array.from(tools, ([value,label]) => ({value,label}))]} />}
      {!!revisions.length && <Select aria-label={t('Revision','版本')} className="input text-sm" value={revision} onValueChange={setRevision}
        options={[{value:'',label:t('All versions','所有版本')}, ...revisions.map(v => ({
          value:String(v),label:v ? t('Revision '+v,'第 '+v+' 版') : t('Baseline','起始版'),
        }))]} />}
      <button type="button" aria-pressed={problems} className="btn btn--ghost btn--sm" onClick={() => setProblems(!problems)}>
        {t('Issues only', '只看异常')}</button>
      <button type="button" aria-pressed={all} className="btn btn--ghost btn--sm" onClick={() => setAll(!all)}>
        {t('Model requests', '模型请求')}</button>
      {(!finished(run.stage) || newCount > 0) && <button type="button" aria-pressed={follow} className="btn btn--ghost btn--sm"
        onClick={() => { if (follow) pause(); else { select(undefined); setPausedAt(null); } }}>
        {t('Follow latest', '跟随最新')}
        <span aria-live="polite" className="text-accent-ink tabular-nums">{newCount > 0 &&
          t(newCount === 1 ? '1 new activity' : newCount + ' new activities', newCount + ' 条新活动')}</span>
      </button>}
    </div>
    {focus ? <div className="hg-process-grid">
      <div className="hg-process-list" ref={list} role="group" aria-label={t('Process timeline','过程时间线')}
        onScroll={e => { const el = e.currentTarget; if (follow && el.scrollTop + el.clientHeight + 1 < el.scrollHeight) pause(); }}
        onWheel={event => { if (follow && event.deltaY < 0) pause(); }}>
        {filtered.map(item => {
          const title = labels.title(item);
          const note = item.step?.result || item.step?.query || item.step?.detail || item.step?.summary
            || (item.state === 'recorded' && item.events.length > 1 ? labels.activityText(item.events.at(-1)!) : undefined);
          return <button type="button" key={item.id} data-tool={item.tool} data-status={item.state}
            aria-pressed={focus.id === item.id} onClick={() => pick(item)}>
            <TimelineMarker tone={item.state === 'error' ? 'bad' : item.state === 'rejected' || item.state === 'interrupted'
              ? 'warn' : item.state === 'live' ? 'live' : 'muted'} compact={item.state === 'done' || item.state === 'recorded'} />
            <span className="grid min-w-0 gap-1">
              <span className="flex flex-wrap items-baseline gap-x-3 text-xs text-muted">
                <time className="tabular-nums">{time.format(item.at)}</time>
                <span>{labels.owner(item)}</span>
                {item.candidate != null && <span>{item.candidate ? t('Rev. '+item.candidate,'第 '+item.candidate+' 版') : t('Baseline','起始版')}</span>}
                {item.caseNo != null && <span>{t('Case ', '用例 ')}{item.caseNo}</span>}
                <span className="hg-operation-status ms-auto">{item.state === 'done' && item.end != null
                  ? labels.duration(item.end - item.at) : item.state !== 'recorded' && labels.states[item.state]}</span>
              </span>
              <span className="line-clamp-2 font-medium">{title}</span>
              {note && note !== title && <span className="line-clamp-1 text-xs text-muted">{note}</span>}
            </span>
          </button>;
        })}
      </div>
      <ProcessDetails key={focus.id} {...props} item={focus} items={items} onSelect={pick} labels={labels} time={time} />
    </div> : <p className="py-6 text-center text-muted">{items.length ? t('No matching activities','没有符合条件的活动') : t('Waiting for activity','等待开始')}</p>}
    <div className="flex flex-wrap items-start gap-x-6 gap-y-3 border-t border-line pt-3">
      <Resources run={run} />
      <details className="customization-goal-details min-w-0">
        <summary className="text-accent-ink">{t('Activity log','运行记录')} {run.activities.length}</summary>
        <ol className="mt-2 max-h-96 overflow-auto text-xs">
          {run.activities.map((e, i) => <li key={i} className="flex items-baseline gap-4 border-b border-line py-2">
            <time className="tabular-nums text-muted">{time.format(e.at)}</time>
            <span className="min-w-16 text-muted">{labels.roles[e.role]}</span>
            <span className="min-w-0 whitespace-pre-wrap">{labels.activityText(e)}</span>
          </li>)}
        </ol>
      </details>
    </div>
  </section>;
}
