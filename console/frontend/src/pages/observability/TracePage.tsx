import { useEffect, useState, type CSSProperties } from 'react';
import { FilterBar } from '../../components/patterns/FilterBar';
import PageHeader from '../../components/primitives/PageHeader';
import SearchInput from '../../components/primitives/SearchInput';
import SegmentedControl from '../../components/primitives/SegmentedControl';
import Select from '../../components/primitives/Select';
import { SplitPaneHandle, usePaneSize, usePaneWorkspace } from '../../components/primitives/SplitPane';
import { navigate, useConsoleLocation } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useQueryState } from '../../core/query-state';
import {
  asRound, roundPath, runPath, scoreText, useGet, usePanelHeight,
  type RunDetail, type RunList, type TraceList, type TraceRecord,
} from './model';
import { TraceSummary, TraceTimeline } from './TraceTimeline';
import './observability.css';

type Filter = 'all' | 'fail' | 'pass';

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
  const [choice, setChoice] = useState<{ key: string; name: string }>();
  const [comparison, setComparison] = useState<{ key: string; round: number }>();
  const catalogue = useGet<RunList>('/api/runs');
  const runs = (catalogue.data?.rows ?? []).filter(row => (row.rounds ?? 0) > 0 || row.id === requestedRun);
  const run = requestedRun || runs[0]?.id || '';
  const detail = useGet<RunDetail>(run ? runPath(run) : null);
  const rounds = (detail.data?.rounds ?? []).filter(round => (round.traces ?? 0) > 0 || round.has_traces === true);
  const round = requestedRound ?? rounds.at(-1)?.round ?? null;
  const activeRound = round !== null && rounds.some(item => item.round === round) ? round : null;
  const key = run + '/' + (activeRound ?? '');

  useEffect(() => {
    if (!run || activeRound === null || (requestedRun === run && requestedRound === activeRound)) return;
    navigate(hrefForTrace(url, run, activeRound), { replace: true });
  }, [url, requestedRun, requestedRound, run, activeRound]);

  const path = run && activeRound !== null ? roundPath(run, activeRound) : null;
  const list = useGet<TraceList>(path && path + '/traces');
  const tasks = list.data?.tasks ?? [];
  const search = query.trim().toLowerCase();
  const visible = tasks.filter(task => {
    if (filter === 'fail' && task.score !== 0) return false;
    if (filter === 'pass' && task.score !== 1) return false;
    return !search || task.task_id.toLowerCase().includes(search);
  });
  const active = (choice?.key === key ? visible.find(task => task.name === choice.name) : null) ?? visible[0];
  const record = useGet<TraceRecord>(path && active
    ? path + '/trace?' + new URLSearchParams({ name: active.name }) : null);

  const compareRound = comparison?.key === key ? comparison.round : null;
  const comparePath = run && compareRound !== null ? roundPath(run, compareRound) : null;
  const compareList = useGet<TraceList>(comparePath && active ? comparePath + '/traces' : null);
  const peer = active && compareList.data?.tasks?.find(task => task.task_id === active.task_id && task.trial === active.trial);
  const compareRecord = useGet<TraceRecord>(peer && comparePath
    ? comparePath + '/trace?' + new URLSearchParams({ name: peer.name }) : null);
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
  const listError = (!run && catalogue.error) || detail.error || list.error;
  const selectedRound = activeRound ?? (detail.loading ? requestedRound : null);
  const alternatives = rounds.filter(item => item.round !== activeRound);
  const runOptions = runs.map(item => ({ value: item.id, label: item.pretty || item.id }));
  if (!run) runOptions.unshift({ value: '', label: catalogue.loading
    ? t('Loading runs…', '读取实验…') : t('No runs with traces', '没有带轨迹的实验') });
  else if (!runs.some(item => item.id === run)) runOptions.unshift({ value: run, label: detail.data?.row?.pretty || run });

  const roundOptions = rounds.map(item => ({
    value: String(item.round),
    label: `r${item.round} (${scoreText(item.score)}, ${item.traces ?? '—'} ${t('traces', '条')})`,
  }));
  if (selectedRound === null) roundOptions.unshift({ value: '', label: detail.loading
    ? t('Loading rounds…', '读取轮次…') : t('Select round', '选择轮次') });
  else if (detail.loading) roundOptions.unshift({ value: String(selectedRound), label: `r${selectedRound}` });

  function selectRun(id: string) { navigate(hrefForTrace(url, id, null)); }
  function selectRound(value: string) { navigate(hrefForTrace(url, run, asRound(value))); }

  return <section className="page obs-workspace trace-root" id="trace-root">
    <PageHeader title={t('Trace', '轨迹')} subtitle={list.data
      ? <span id="st">{t(`${tasks.length} traces`, `${tasks.length} 条轨迹`)}</span>
      : listPending ? <span aria-hidden="true">&nbsp;</span> : undefined} />
    <FilterBar className="obs-toolbar" label={t('Trace filters', '轨迹筛选')}>
      <Select id="run" aria-label={t('Run', '实验')} className="input obs-selector" value={run}
        disabled={catalogue.loading && !requestedRun} onValueChange={selectRun} options={runOptions} />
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
          : activeRound === null ? <p className="load">{requestedRound === null
            ? t('This run has no retained traces.', '这个 run 没有保留轨迹。')
            : t('This round has no retained traces.', '此轮没有保存轨迹。')}</p>
          : !visible.length ? <p className="load">{t('No traces match the filter.', '没有符合筛选的轨迹。')}</p>
          : visible.map(task => <button key={task.name} type="button" className="task obs-task" data-name={task.name}
            aria-current={active?.name === task.name ? 'true' : 'false'}
            onClick={() => setChoice({ key, name: task.name })}>
            <span className="tid truncate" aria-hidden="true">{shortTaskId(task.task_id)}</span>
            <span className="sr-only">{task.task_id}</span>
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
              : <p className="empty-title">{t('Select a trace on the left', '左边选一条轨迹')}</p>}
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
                </> : <p className="field__hint">{t('No trace for this task and trial was retained in the selected round.', '对照轮次未保存该任务同一 trial 的轨迹。')}</p>}
            </div>
          </>}
        </div>
      </article>
    </div>
  </section>;
}
