import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { FilterBar } from '../../components/patterns/FilterBar';
import PageHeader from '../../components/primitives/PageHeader';
import SearchInput from '../../components/primitives/SearchInput';
import SegmentedControl from '../../components/primitives/SegmentedControl';
import Select from '../../components/primitives/Select';
import { SplitPaneHandle, usePaneSize, usePaneWorkspace } from '../../components/primitives/SplitPane';
import { navigate, useConsoleLocation } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useQueryState } from '../../core/query-state';
import { usePollingResource, useResource } from '../../core/resources';
import {
  asRound, errorText, roundPath, runPath, scoreText, usePanelHeight,
  type RoundPoint, type RunDetail, type RunList, type TraceList, type TraceRecord,
} from './model';
import { TraceSummary, TraceTimeline } from './TraceTimeline';
import RunPicker from './RunPicker';
import './observability.css';

type Filter = 'all' | 'fail' | 'pass';

// The detail poll counts files. Only reread the event summaries when a
// trace arrives or the round switches from progress files to the archive.
function useTraceResource<T>(url: string | null, revision?: number | null) {
  const { data, error, loading, refresh } = useResource<T>(url);
  const previous = useRef({ url, revision });
  useEffect(() => {
    if (url && previous.current.url === url && previous.current.revision !== revision) refresh();
    previous.current = { url, revision };
  }, [url, revision, refresh]);
  return { data, loading, error: error ? errorText(error) : undefined };
}

function shortTaskId(taskId: string) {
  const head = taskId.split('__trial_')[0];
  const parts = head.split('-').filter(Boolean);
  if (parts.length < 3) return head;
  const last = parts[parts.length - 1];
  const number = /^\d+$/.test(last) ? last : '';
  const tail = parts.slice(-2, number ? -1 : undefined).filter(part => !/^\d+$/.test(part));
  return [parts[0].replace(/_/g, ' '), parts[1], ...tail, number].filter(Boolean).join(' · ');
}

function hrefForTrace(url: URL, run: string, round: number | null) {
  const standalone = url.pathname === '/trace.html';
  const params = new URLSearchParams(standalone ? url.search : url.hash.split('?')[1]);
  if (run) params.set('run', run);
  else params.delete('run');
  if (round === null) params.delete('round');
  else params.set('round', String(round));
  const tail = params.size ? '?' + String(params) : '';
  return (standalone ? '/trace.html' : '/' + url.search + '#/trace') + tail;
}

export default function TracePage() {
  const { t } = useI18n();
  const url = useConsoleLocation();
  const selection = new URLSearchParams(url.pathname === '/trace.html' ? url.search : url.hash.split('?')[1]);
  const requestedRun = selection.get('run') ?? '';
  const requestedRound = asRound(selection.get('round'));

  const { query: address, setQuery: setAddress } = useQueryState();
  const result = address.get('traceResult');
  const filter: Filter = result === 'fail' || result === 'pass' ? result : 'all';
  const query = address.get('traceQ') ?? '';
  function setFilter(value: Filter) {
    void setAddress(params => {
      if (value === 'all') params.delete('traceResult');
      else params.set('traceResult', value);
    });
  }
  function setQuery(value: string) {
    void setAddress(params => {
      if (value) params.set('traceQ', value);
      else params.delete('traceQ');
    }, { replace: true });
  }
  const [choice, setChoice] = useState<{ key: string; task: string; trial?: string | number }>();
  const [comparison, setComparison] = useState<{ key: string; round: number }>();
  const catalogue = usePollingResource<RunList>('/api/runs', 6000, {
    shouldPoll: data => Boolean(data?.rows?.some(item => item.status === 'running')),
  });
  const runs = (catalogue.data?.rows ?? []).filter(row => (row.rounds ?? 0) > 0 || row.has_pending_traces
    || row.status === 'running' || row.id === requestedRun);
  const run = requestedRun || runs[0]?.id || '';
  const detail = usePollingResource<RunDetail>(run ? runPath(run) : null, 3000, {
    shouldPoll: data => data?.row?.status === 'running',
  });
  const pending = detail.data?.pending_trace_rounds ?? [];
  const live = pending.find(item => item.live);
  const progress = detail.data?.row?.progress;
  const rounds: RoundPoint[] = [
    ...(detail.data?.rounds ?? []).filter(round => (round.traces ?? 0) > 0 || round.has_traces === true),
    ...pending,
  ].sort((a, b) => a.round - b.round);
  const round = requestedRound ?? rounds.at(-1)?.round ?? null;
  const activeRound = round !== null && rounds.some(item => item.round === round) ? round : null;
  const key = run + '/' + (activeRound ?? '');

  useEffect(() => {
    if (!run || activeRound === null || (requestedRun === run && requestedRound === activeRound)) return;
    navigate(hrefForTrace(url, run, activeRound), { replace: true });
  }, [url, requestedRun, requestedRound, run, activeRound]);

  const path = run && activeRound !== null ? roundPath(run, activeRound) : null;
  const provisional = pending.find(item => item.round === activeRound);
  // The editor may finish between the detail poll and the first trace write.
  // Wait for a reported file before requesting a live list. Historical errors stay visible.
  const waitForTrace = provisional?.live && provisional.traces === 0;
  const list = useTraceResource<TraceList>(path && !waitForTrace ? path + '/traces' : null, provisional?.traces);
  const tasks = list.data?.tasks ?? [];
  const repeated = new Set(tasks.filter(task => Number(task.trial) > 1).map(task => task.task_id));
  const search = query.trim().toLowerCase();
  const visible = tasks.filter(task => {
    if (filter === 'fail' && task.score !== 0) return false;
    if (filter === 'pass' && task.score !== 1) return false;
    return !search || task.task_id.toLowerCase().includes(search);
  });
  const active = (choice?.key === key ? visible.find(task => task.task_id === choice.task
    && task.trial === choice.trial) : null) ?? visible[0];
  useEffect(() => {
    if (provisional && active && choice?.key !== key) {
      setChoice({ key, task: active.task_id, trial: active.trial });
    }
  }, [key, provisional, active, choice]);
  const record = useTraceResource<TraceRecord>(path && active
    ? path + '/trace?' + new URLSearchParams({ name: active.name }) : null, active?.score);

  const compareRound = comparison?.key === key ? comparison.round : null;
  const comparePath = run && compareRound !== null ? roundPath(run, compareRound) : null;
  const compareList = useTraceResource<TraceList>(active && comparePath ? comparePath + '/traces' : null,
    pending.find(item => item.round === compareRound)?.traces);
  const peer = active && compareList.data?.tasks?.find(task => task.task_id === active.task_id && task.trial === active.trial);
  const compareRecord = useTraceResource<TraceRecord>(peer && comparePath
    ? comparePath + '/trace?' + new URLSearchParams({ name: peer.name }) : null, peer?.score);
  const listPending = (!run && catalogue.loading) || detail.loading || list.loading;
  const comparing = compareList.loading || compareRecord.loading;
  const tracePending = listPending || record.loading;
  const tasksPanel = usePanelHeight<HTMLElement>(listPending);
  const tracePanel = usePanelHeight<HTMLElement>(tracePending || comparing);
  const layout = usePaneWorkspace<HTMLDivElement>();
  const comparisonLayout = usePaneWorkspace<HTMLDivElement>();
  const taskWidth = usePaneSize('hg.trace.tasks-width', layout.width / 4, 224,
    Math.max(224, Math.min(480, Math.floor(layout.width * .45))));
  const recordWidth = usePaneSize('hg.trace.record-width', (comparisonLayout.width - 12) / 2, 240,
    Math.max(240, comparisonLayout.width - 252));

  const filters: { key: Filter; caption: string; hint?: string }[] = [
    { key: 'all', caption: t('All', '全部') },
    { key: 'fail', caption: t('Failed only', '只看失败'), hint: t('Score 0', '得分为 0') },
    { key: 'pass', caption: t('Passed only', '只看通过'), hint: t('Score 1', '得分为 1') },
  ];
  const listError = (!run && catalogue.error && errorText(catalogue.error))
    || (detail.error && !detail.data && errorText(detail.error)) || list.error;
  const selectedRound = activeRound ?? (detail.loading ? requestedRound : null);
  const alternatives = rounds.filter(item => item.round !== activeRound);
  const currentRun = runs.find(row => row.id === run) ?? (run ? detail.data?.row ?? { id: run } : undefined);
  const choices = currentRun && !runs.some(row => row.id === run) ? [currentRun, ...runs] : runs;

  const improving = progress?.phase === 'improving';
  const phase = improving ? t('Improving Harness', '改进中') : t('Evaluating', '评测中');
  const taskProgress = improving || progress?.tasks_done == null ? '' : progress.tasks_total != null
    ? t(`${progress.tasks_done}/${progress.tasks_total} tasks`, `${progress.tasks_done}/${progress.tasks_total} 题`)
    : t(`${progress.tasks_done} tasks completed`, `已完成 ${progress.tasks_done} 题`);
  const transitioning = detail.data?.row?.status === 'running' && activeRound === null
    && requestedRound !== null && requestedRound === (rounds.at(-1)?.round ?? -1) + 1;
  const waiting = provisional?.live && !tasks.length && !listPending
    ? improving ? t('Improving Harness. Traces will appear once evaluation starts.', '正在改进 Harness，开始评测后会自动显示轨迹。')
      : t('Evaluating. Waiting for the first saved trace…', '正在评测，等待第一条轨迹写入…') : null;
  const roundOptions = rounds.map(item => {
    const incomplete = pending.find(p => p.round === item.round);
    const count = `${item.traces ?? '—'} ${t('traces', '条')}`;
    const label = incomplete
      ? `r${item.round} · ${incomplete.live ? phase : t('Partial', '未完成')} · ${count}`
      : `r${item.round} (${scoreText(item.score)}, ${count})`;
    return { value: String(item.round), label };
  });
  if (selectedRound === null) roundOptions.unshift({ value: '', label: detail.loading
    ? t('Loading rounds…', '读取轮次…') : t('Select round', '选择轮次') });
  else if (detail.loading) roundOptions.unshift({ value: String(selectedRound), label: `r${selectedRound}` });

  function selectRun(id: string) { navigate(hrefForTrace(url, id, null)); }
  function selectRound(value: string) { navigate(hrefForTrace(url, run, asRound(value))); }

  return <section className="page obs-workspace trace-root" id="trace-root">
    <PageHeader title={t('Trace', '轨迹')} subtitle={live
      ? <span id="st" className="flex flex-wrap items-center gap-2">
          <span className="badge badge--accent">R{live.round} · {phase}</span>
          {taskProgress && <span className="tabular-nums">{taskProgress}</span>}
          {live.round !== activeRound && <button type="button" className="btn btn--sm" onClick={() => selectRound(String(live.round))}>
            {t('View live round', '查看当前轮次')}
          </button>}
        </span>
      : list.data ? <span id="st">{t(`${tasks.length} traces`, `${tasks.length} 条轨迹`)}</span>
      : listPending ? <span aria-hidden="true">&nbsp;</span> : undefined} />
    <FilterBar className="obs-toolbar" label={t('Trace filters', '轨迹筛选')}>
      <RunPicker runs={choices} current={currentRun} select={selectRun} loading={catalogue.loading} />
      <Select id="round" aria-label={t('Round', '轮次')} className="input obs-round-selector" value={selectedRound ?? ''}
        disabled={!rounds.length} onValueChange={selectRound} options={roundOptions} />
      <span id="count" className="flex items-baseline gap-2 whitespace-nowrap text-xs tabular-nums" aria-live="polite">
        {list.data ? <>
          <span>{visible.length} / {tasks.length}</span>
          <span className="font-mono text-muted">r{activeRound}</span>
        </> : '—'}
      </span>
      {list.data && <span className="sr-only" id="total">{t(`${tasks.length} traces, round ${activeRound}`, `第 ${activeRound} 轮共 ${tasks.length} 条轨迹`)}</span>}
      <div className="flex min-w-0 flex-wrap items-center gap-2 lg:ml-auto">
        <SegmentedControl label={t('Task result', '任务结果')} selection={filter}>
          {filters.map(item => <button type="button" className="btn btn--sm" data-filter={item.key} key={item.key}
            aria-pressed={filter === item.key} aria-description={item.hint} onClick={() => setFilter(item.key)}>{item.caption}</button>)}
        </SegmentedControl>
        <SearchInput id="q" className="w-full sm:w-48" value={query} onChange={setQuery}
          placeholder={t('Filter task ID', '过滤 task id')} label={t('Filter task ID', '过滤 task id')} />
      </div>
    </FilterBar>
    <div ref={layout.workspace} className="obs-trace-layout"
      style={{ '--trace-tasks-width': `${taskWidth.size}px` } as CSSProperties}>
      <aside id="tasks" ref={tasksPanel} className="card obs-task-list" aria-label={t('Traces', '轨迹清单')} aria-busy={listPending}>
        {listError ? <p className="obs-error" role="alert">{listError}</p>
          : listPending ? <p className="load" role="status">{t('Loading list…', '读清单…')}</p>
          : !run ? <p className="load">{t('No runs with traces.', '没有带轨迹的 run。')}</p>
          : transitioning ? <p className="load" role="status">{t('Waiting for the next round…', '等待下一轮轨迹…')}</p>
          : activeRound === null ? <p className="load">{requestedRound === null
            ? t('This run has no retained traces.', '这个 run 没有保留轨迹。')
            : t('This round has no retained traces.', '此轮没有保存轨迹。')}</p>
          : waiting ? <p className="load" role="status">{waiting}</p>
          : !visible.length ? <p className="load">{t('No traces match the filter.', '没有符合筛选的轨迹。')}</p>
          : visible.map(task => <button key={task.name} type="button" className="task obs-task" data-name={task.name}
            aria-current={active?.name === task.name ? 'true' : 'false'}
            onClick={() => setChoice({ key, task: task.task_id, trial: task.trial })}>
            <span className="tid truncate" aria-hidden="true">{shortTaskId(task.task_id)}</span>
            <span className="sr-only">{task.task_id}</span>
            {repeated.has(task.task_id) && <span className="shrink-0 text-xs text-muted">
              {t(`Trial ${task.trial}`, `第 ${task.trial} 次`)}</span>}
            <span className={'chip sc ' + (task.score === 1 ? 'obs-good' : task.score === 0 ? 'obs-bad' : '')}
              data-v={task.score ?? ''}><span className="sr-only">{t('Score', '得分')} </span>
              {scoreText(task.score, Number.isInteger(task.score) ? 0 : 3)}</span>
            <span className="chip sc">{task.steps ?? '—'} {t('steps', '步')}</span>
          </button>)}
      </aside>
      <SplitPaneHandle {...taskWidth} direction="horizontal" controls="tasks" label={t('Resize task list', '调整任务清单宽度')} />
      <article ref={tracePanel} className="card obs-trace-main p-4" aria-busy={tracePending || comparing}>
        {alternatives.length > 0 && <div className="flex flex-wrap items-center gap-2 pb-3 text-sm">
          <label htmlFor="trace-compare">{t('Compare this task with', '对照此任务')}</label>
          <Select id="trace-compare" className="input" value={compareRound ?? ''} disabled={!active}
            onValueChange={value => {
              const other = asRound(value);
              setComparison(other === null ? undefined : { key, round: other });
            }}
            options={[
              { value: '', label: t('No comparison', '不比较') },
              ...alternatives.map(item => ({ value: item.round, label: `r${item.round}` })),
            ]} />
        </div>}
        <div ref={comparisonLayout.workspace} className={comparePath ? 'obs-trace-compare' : ''}
          style={comparePath ? { '--trace-record-width': `${recordWidth.size}px` } as CSSProperties : undefined}>
          <div id="tl" className="space-y-3">
            {comparePath && <h2 className="text-base font-semibold">r{activeRound}</h2>}
            {active && <TraceSummary record={record.data ?? active} t={t} id={record.data ? 'vhead' : undefined} />}
            {record.error ? <p className="obs-error" role="alert">{record.error}</p>
              : tracePending ? <p className="load" role="status">{t('Loading trace…', '读轨迹…')}</p>
              : record.data ? <TraceTimeline key={key + '/' + active?.name} record={record.data} t={t} />
              : <p className="empty-title">{waiting ? t('Traces will refresh automatically', '轨迹将自动刷新')
                : t('Select a trace on the left', '左边选一条轨迹')}</p>}
          </div>
          {comparePath && <>
            <SplitPaneHandle {...recordWidth} direction="horizontal" controls="tl" label={t('Resize trace comparison', '调整对照轨迹宽度')} />
            <div className="space-y-3">
              <h2 className="text-base font-semibold">r{compareRound}</h2>
              {compareList.error || compareRecord.error ? <p role="alert" className="obs-error">{compareList.error || compareRecord.error}</p>
                : comparing ? <p className="load" role="status">{t('Loading comparison…', '读取对照轨迹…')}</p>
                : compareRecord.data ? <>
                  <TraceSummary record={compareRecord.data} t={t} />
                  <TraceTimeline key={comparePath + '/' + peer?.name} record={compareRecord.data} t={t} />
                </> : <p className="field__hint">{compareRound === live?.round
                  ? t('Waiting for this task and trial in the live round…', '等待当前轮次写入这道题同一次试跑的轨迹…')
                  : t('No trace for this task and trial was retained in the selected round.', '对照轮次未保存该任务同一 trial 的轨迹。')}</p>}
            </div>
          </>}
        </div>
      </article>
    </div>
  </section>;
}
