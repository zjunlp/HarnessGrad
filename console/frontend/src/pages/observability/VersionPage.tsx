import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { FilterBar } from '../../components/patterns/FilterBar';
import PageHeader from '../../components/primitives/PageHeader';
import SegmentedControl from '../../components/primitives/SegmentedControl';
import Select from '../../components/primitives/Select';
import { SplitPaneHandle, usePaneSize, usePaneWorkspace } from '../../components/primitives/SplitPane';
import { postJson } from '../../core/http';
import { navigate, useConsoleLocation } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import {
  asRound, errorText, roundPath, runPath, scoreText, traceHref, useGet, usePanelHeight,
  type Baseline, type Explanation, type FileContents, type RangeDiff, type RoundState,
  type RunDetail, type RunList,
} from './model';
import { BaselineFacts, DiffPane, EmptyState, ExplanationPanel, NoRoundFacts, RoundFacts, SourcePane, versionHref } from './VersionDetails';
import HarnessLibrary from './HarnessLibrary';
import VersionPicker, { BASE } from './VersionPicker';
import './observability.css';

function routeSelection(url: URL) {
  const [route, query] = url.hash.replace(/^#\/?/, '').split('?');
  if (new URLSearchParams(query).get('start') === 'base') return { run: BASE, round: null };
  const [, id, rawRound] = route.split('/');
  let run = id ?? '';
  if (id) {
    try { run = decodeURIComponent(id); } catch { /* Leave invalid IDs for the API's normal lookup. */ }
  }
  return { run, round: asRound(rawRound) };
}

type View = 'diff' | 'file';
type Operation = { scope: object; pending?: boolean; error?: string; result?: Explanation };

const filesMinWidth = 160;
const factsMinWidth = 192;
const previewMinWidth = 320;
const dividerWidth = 12;

export default function VersionPage() {
  const location = useConsoleLocation();
  const [route, query] = location.hash.split('?');
  const params = new URLSearchParams(query);
  if (route === '#/version' && !params.has('start') && params.get('view') !== 'history') return <HarnessLibrary />;
  return <VersionHistory />;
}

function VersionHistory() {
  const { t } = useI18n();
  const url = useConsoleLocation();
  const requested = routeSelection(url);
  const catalogue = useGet<RunList>('/api/runs');
  const rows = catalogue.data?.rows ?? [];
  const rowDefault = rows.find(row => row.has_curve && (row.rounds ?? 0) > 1)
    ?? rows.find(row => row.has_curve) ?? rows[0];
  const run = requested.run || rowDefault?.id || (catalogue.data && !rows.length ? BASE : '');
  const baseline = run === BASE;
  const base = useGet<Baseline>(baseline ? '/api/base' : null);
  const detail = useGet<RunDetail>(run && !baseline ? runPath(run) : null);
  const row = detail.data?.row ?? rows.find(item => item.id === run);
  const rounds = detail.data?.rounds ?? [];
  const point = requested.round === null ? rounds.at(-1) : rounds.find(item => item.round === requested.round);
  const round = point?.round ?? null;
  const loadingRounds = detail.loading || (!run && catalogue.loading);
  const selectedRound = round ?? (loadingRounds ? requested.round : null);
  const href = run && round !== null ? traceHref(run, round) : '';
  const path = run && round !== null ? roundPath(run, round) : null;
  const saved = useGet<RoundState>(path);

  useEffect(() => {
    if (!run || round === null || (requested.run === run && requested.round === round)) return;
    navigate(versionHref(run, round), { replace: true });
  }, [run, round, requested.run, requested.round]);

  const files = (baseline ? base.data?.files : saved.data?.files) ?? [];
  const snapshot = saved.data?.has_state === true || point?.has_state === true;
  const canRead = baseline || snapshot;
  const [selection, setSelection] = useState<{ run: string; mode: View; path?: string }>();
  const select = selection?.run === run ? selection : undefined;
  const view = baseline ? 'file' : select?.mode === 'file' && canRead ? 'file' : 'diff';
  const preferredFile = files.find(item => item.path === select?.path);
  const file = view === 'file'
    ? preferredFile ?? (baseline ? files.find(item => item.path === 'agent.py') ?? files[0] : undefined)
    : undefined;
  const contentPath = file && (baseline ? '/api/base/file' : path && path + '/file');
  const contents = useGet<FileContents>(file && contentPath
    ? contentPath + '?' + new URLSearchParams({ path: file.path }) : null);
  const loading = detail.loading || base.loading || saved.loading || !run && catalogue.loading;
  const fault = detail.error || base.error || saved.error || catalogue.error && !run;

  const scope = useMemo(() => ({}), [run, round]);
  const activeScope = useRef<object | null>(null);
  useLayoutEffect(() => {
    activeScope.current = scope;
    return () => { activeScope.current = null; };
  }, [scope]);
  const [copy, setCopy] = useState<Operation>();
  const [explain, setExplain] = useState<Operation>();
  const copying = copy?.scope === scope ? copy : undefined;
  const explanation = explain?.scope === scope ? explain : undefined;
  const copyRequest = useRef<object | null>(null);
  const explainRequest = useRef<object | null>(null);

  const [rangeForm, setRangeForm] = useState<{ scope: object; from: number }>();
  const [appliedRange, setAppliedRange] = useState<{ scope: object; from: number }>();
  const rangeStart = appliedRange?.scope === scope ? appliedRange.from : null;
  const range = useGet<RangeDiff>(path && rangeStart !== null && round !== null
    ? runPath(run) + '/range-diff?' + new URLSearchParams({ from: String(rangeStart), to: String(round) }) : null);
  const earlier = round === null ? [] : rounds.filter(item => item.round < round);
  const roundOptions = rounds.map(item => ({ value: String(item.round), label: `r${item.round} (${scoreText(item.score)})` }));
  if (selectedRound === null) roundOptions.unshift({ value: '', label: loadingRounds ? t('Loading rounds…', '读取轮次…')
    : rounds.length > 0 ? t('Select a round', '选择一轮') : '—' });
  else if (loadingRounds) roundOptions.unshift({ value: String(selectedRound), label: `r${selectedRound}` });
  const previewPending = loading || (view === 'file' ? contents.loading : range.loading);
  const factsPending = loading || Boolean(explanation?.pending);
  const treePanel = usePanelHeight<HTMLElement>(loading);
  const previewPanel = usePanelHeight<HTMLElement>(previewPending);
  const factsPanel = usePanelHeight<HTMLElement>(factsPending);
  const layout = usePaneWorkspace<HTMLDivElement>();
  const sidePaneBudget = Math.max(filesMinWidth + factsMinWidth, layout.width - previewMinWidth - 2 * dividerWidth);
  const filesWidth = usePaneSize('hg.versions.files-width', layout.width * .19, filesMinWidth,
    Math.min(360, sidePaneBudget - factsMinWidth));
  const factsWidth = usePaneSize('hg.versions.facts-width', layout.width * .25, factsMinWidth,
    Math.min(480, sidePaneBudget - filesWidth.size));

  const chooseRun = (id: string) => {
    if (id !== run) navigate(versionHref(id));
  };
  const chooseRound = (value: number) => navigate(versionHref(run, value));

  async function copyRound() {
    if (baseline || round === null || !row || copyRequest.current === scope) return;
    if (!snapshot && !row.snapshot_rounds?.includes(round)) {
      if (saved.loading) {
        setCopy({ scope, error: t('Round records are still loading.', '正在加载轮次记录。') });
        return;
      }
      setCopy({ scope, error: t('Round ' + round + ' has no recoverable state or snapshot; patches cannot be used for recovery.',
        '第 ' + round + ' 轮缺少可恢复的 state 或 snapshot；补丁不能用于恢复。') });
      return;
    }
    copyRequest.current = scope;
    setCopy({ scope, pending: true });
    try {
      const result = await postJson<{ candidate?: string }>('/api/harness/from-round', { run, round });
      if (activeScope.current !== scope) return;
      if (!result.candidate) throw new Error(t('The server did not return a candidate.', '服务端未返回候选。'));
      setCopy({ scope });
      navigate('/harness.html?' + new URLSearchParams({ candidate: result.candidate }));
    } catch (error) {
      if (activeScope.current === scope) setCopy({ scope, error: errorText(error) });
    } finally {
      if (copyRequest.current === scope) copyRequest.current = null;
    }
  }

  async function explainRound(useRange: boolean) {
    if (baseline || round === null || explainRequest.current === scope) return;
    explainRequest.current = scope;
    setExplain({ scope, pending: true });
    try {
      const result = await postJson<Explanation>('/api/explain', useRange ? { run, from: 0, to: round } : { run, round });
      if (activeScope.current === scope) setExplain({ scope, result });
    } catch (error) {
      if (activeScope.current === scope) setExplain({ scope, error: errorText(error) });
    } finally {
      if (explainRequest.current === scope) explainRequest.current = null;
    }
  }

  const roundHint = loadingRounds ? t('Loading rounds…', '读取轮次…') : round === null
    ? t('No recorded round', '无已记录轮次') : 'state_after_round' + round + '/';
  const ordinaryDiff = saved.data ? { patch: saved.data.patch ?? '', hasPatch: saved.data.has_patch === true || !!saved.data.patch, stat: saved.data.stat } : undefined;
  const betweenRounds = range.data && !range.data.error ? {
    patch: range.data.diff ?? '', hasPatch: true,
    stat: { files: range.data.files, added: range.data.added, removed: range.data.removed },
  } : undefined;

  return <section className="page obs-workspace" id="view-harness">
    <PageHeader title={t('Versions', '版本')} actions={<a className="btn" href={run && round !== null && !baseline
      ? '/#/version?' + new URLSearchParams({fromRun:run,round:String(round)}) : '/#/version'}>{t('Harness library','Harness 库')}</a>} subtitle={
      <p className={copying?.error ? 'error' : 'flex flex-wrap items-baseline gap-x-2'} id="h-start-hint" aria-live="polite">
        {copying?.error || (baseline ? <code>base_harness/loop</code> : run && <>
          <span className="font-medium text-ink">{row?.pretty || run}</span>
          <span className="text-xs">{roundHint}</span>
        </>)}
      </p>
    } />
    <FilterBar className="obs-toolbar" label={t('Version controls', '版本筛选与操作')}>
      <VersionPicker run={run} round={round} rows={row && !rows.some(item => item.id === row.id) ? [row, ...rows] : rows}
        rounds={rounds} loadingRounds={loadingRounds} roundsUnavailable={Boolean(detail.error)}
        chooseRun={chooseRun} chooseRound={chooseRound} t={t} />
      <Select id="h-round" className="input obs-round-selector" value={selectedRound ?? ''} disabled={!rounds.length}
        aria-label={t('Round', '轮次')} onValueChange={value => {
          const candidate = asRound(value);
          if (candidate !== null) chooseRound(candidate);
        }} options={roundOptions} />
      <SegmentedControl id="h-mode" label={t('View', '查看方式')} selection={view}>
        <button type="button" className="btn btn--sm" data-mode="diff" aria-pressed={view === 'diff'} disabled={baseline || round === null}
          onClick={() => setSelection({ run, mode: 'diff', path: select?.path })}>{t('Changes', '改动')}</button>
        <button type="button" className="btn btn--sm" data-mode="file" aria-pressed={view === 'file'} disabled={!canRead}
          onClick={() => setSelection({ run, mode: 'file', path: select?.path })}>{t('Files', '文件')}</button>
      </SegmentedControl>
      <span className="max-w-full rounded-md border border-line bg-inset px-2 py-1 font-mono text-xs text-muted [overflow-wrap:anywhere]"
        id="h-current">{run || '—'}{selectedRound !== null && ' · r' + selectedRound}</span>
      <div className="flex flex-wrap gap-2 lg:ml-auto">
        <button type="button" className="btn btn--sm" id="h-explain-btn"
          disabled={baseline || round === null || explanation?.pending} onClick={() => void explainRound(false)}>
          {explanation?.pending ? t('Requesting…', '请求中…') : t('Explain this round', '解释这一轮')}
        </button>
        <button type="button" className="btn btn--sm" id="h-edit-btn"
          disabled={baseline || round === null || !row || copying?.pending} onClick={() => void copyRound()}>
          {copying?.pending ? t('Copying…', '复制中…') : t('Edit this version', '编辑这一版')}
        </button>
      </div>
    </FilterBar>
    <div ref={layout.workspace} className="obs-version-layout"
      style={{ '--version-files-width': `${filesWidth.size}px`, '--version-facts-width': `${factsWidth.size}px`,
        '--version-divider-width': `${dividerWidth}px` } as CSSProperties}>
      <aside className="card obs-tree" id="h-tree" ref={treePanel}
        aria-label={t('Saved version files', '已保存的版本文件')} aria-busy={loading}>
        <div className="tree-group-label obs-group-title">
          <span>{t('Harness files', 'Harness 文件')}</span>
          <small className="field__hint">{baseline ? 'base_harness/loop' : round === null ? '—' : 'state_after_round' + round + '/'}</small>
        </div>
        {loading && <p className="load px-3 py-2" role="status">{t('Loading files…', '读取文件清单…')}</p>}
        {!loading && !fault && !files.length && <p className="field__hint px-3 py-2">{canRead ? t('No files are listed.', '没有列出文件。')
          : t('No saved file state for this round.', '这一轮没有已保存的文件状态。')}</p>}
        {files.map(item => <button className="tree-item obs-tree-item" type="button" key={item.path}
          data-file={baseline ? undefined : item.path} data-base-file={baseline ? item.path : undefined}
          data-active={item.path === file?.path} onClick={() => setSelection({ run, mode: 'file', path: item.path })}>
          <span className="break-all">{item.path}</span>
        </button>)}
        {!baseline && round !== null && <div className="mt-3">
          <div className="tree-group-label obs-group-title">{t('Round records', '轮次记录')}</div>
          <button type="button" className="tree-item obs-tree-item" data-action="patch" data-active={view === 'diff'}
            onClick={() => { setAppliedRange(undefined); setSelection({ run, mode: 'diff', path: select?.path }); }}>
            diffs/round-{round}.patch
          </button>
          {href && <a className="tree-item obs-tree-item justify-between" href={href}>
            <span>round{round}_traces/</span>
            {saved.data?.traces != null && <span className="text-xs tabular-nums text-muted">{saved.data.traces}</span>}
          </a>}
          <span className="tree-item obs-tree-item field__hint">verdicts/round-{round}/</span>
        </div>}
      </aside>
      <SplitPaneHandle {...filesWidth} max={Math.min(filesWidth.max, sidePaneBudget - factsWidth.size)}
        direction="horizontal" controls="h-tree" label={t('Resize version files', '调整版本文件栏宽度')} />
      <article className="card min-w-0" id="h-editor" ref={previewPanel}
        aria-label={t('Version preview', '版本内容预览')} aria-busy={previewPending}>
        {view === 'diff' && earlier.length > 0 && <form className="obs-pane-header" onSubmit={event => {
          event.preventDefault();
          const from = rangeForm?.scope === scope ? rangeForm.from : earlier[0].round;
          setAppliedRange({ scope, from });
        }}>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="version-compare">{t('Compare with', '对照轮次')}</label>
            <Select id="version-compare" className="input" value={rangeForm?.scope === scope ? rangeForm.from : earlier[0].round}
              onValueChange={value => {
                const from = asRound(value);
                if (from !== null) setRangeForm({ scope, from });
              }} options={earlier.map(item => ({ value: item.round, label: `r${item.round}` }))} />
          </div>
          <button type="submit" className="btn btn--sm" disabled={loading || range.loading}>{t('Compare snapshots', '对比快照')}</button>
          {rangeStart !== null && <button className="btn btn--sm" type="button" onClick={() => setAppliedRange(undefined)}>
            {t('Back to patch', '回到本轮补丁')}
          </button>}
        </form>}
        {fault ? <p className="obs-error m-4" role="alert">{fault}</p>
          : loading ? <div className="load p-4" role="status">{t('Loading version…', '读取版本…')}</div>
          : view === 'file' ? <>
            {contents.error ? <p className="obs-error m-4" role="alert">{contents.error}</p>
              : contents.loading ? <p className="load p-4" role="status">{t('Loading file…', '读取文件…')}</p>
              : contents.data ? <SourcePane file={contents.data} t={t} label={baseline ? 'base_harness/loop' : 'round-' + round} />
              : <EmptyState title={t('Select a file', '选择一个文件')} />}
          </> : round === null ? <EmptyState title={t('There is no selected recorded round', '没有选中已记录的轮次')} />
            : <>
              {rangeStart !== null ? range.loading ? <p className="load p-4" role="status">{t('Comparing snapshots…', '正在对比快照…')}</p>
                : betweenRounds ? <>
                  <DiffPane key={run + '/range/' + rangeStart + '-' + round} data={betweenRounds}
                    label={'r' + rangeStart + ' → r' + round} t={t} />
                  <p className="field__hint p-3">{t('Comparison preview is limited to 60,000 characters.', '对比预览最多显示 60,000 个字符。')}</p>
                </> : <p className="obs-error m-4" role="alert">{range.error || range.data?.detail || range.data?.error}</p>
                : ordinaryDiff ? <DiffPane key={run + '/r' + round} data={ordinaryDiff} label={'round-' + round + '.patch'} t={t} />
                  : <EmptyState title={t('No saved round patch was returned', '没有返回已保存的轮次补丁')} />}
            </>}
      </article>
      <SplitPaneHandle {...factsWidth} className="obs-version-facts-divider" direction="horizontal"
        reverse controls="h-explain" label={t('Resize version facts', '调整版本详情栏宽度')} />
      <aside className="card min-w-0" id="h-explain" ref={factsPanel}
        aria-label={t('Version facts and explanation', '版本事实与解释')} aria-busy={factsPending}>
        {explanation?.pending ? <p className="load p-4" role="status">{t('Requesting explanation…', '正在请求解释…')}</p>
          : explanation?.error ? <p className="obs-error m-4" role="alert">{explanation.error}</p>
          : explanation?.result ? <ExplanationPanel data={explanation.result} canExplainRange={rounds.some(item => item.round === 0) && (round ?? 0) > 0}
            onRange={() => void explainRound(true)} t={t} />
          : loading ? <p className="load p-4" role="status">{t('Loading recorded facts…', '读取已记录的事实…')}</p>
            : baseline ? base.data && <BaselineFacts data={base.data} t={t} />
            : row && round !== null && saved.data
              ? <RoundFacts data={saved.data} row={row} round={round} traceLink={href} t={t} />
              : row && !fault && <NoRoundFacts row={row} t={t} />}
      </aside>
    </div>
  </section>;
}
