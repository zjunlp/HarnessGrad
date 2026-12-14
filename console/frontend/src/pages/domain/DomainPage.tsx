import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import PageHeader from '../../components/primitives/PageHeader';
import Popover from '../../components/primitives/Popover';
import SearchInput from '../../components/primitives/SearchInput';
import Select, { SelectChevron } from '../../components/primitives/Select';
import { postJson } from '../../core/http';
import { useConsoleLocation } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { useDomainText } from './copy';
import type { DomainCopyKey } from './copy';
import { apiRunPath, formatNumber } from './model';
import type { RunDetail } from './model';
import DomainComposer from './DomainComposer';
import DomainHistoryRow, { historyStatus, type HistoryStatus } from './DomainHistoryRow';
import DomainRun from './DomainRun';

const cataloguePath = '/api/domain';
const newRunHref = '/domain.html';
type RenameRun = (title: string) => Promise<boolean>;

export default function DomainPage() {
  const { language, tx } = useDomainText();
  const { t } = useI18n();
  const location = useConsoleLocation();
  const selectedId = location.searchParams.get('run');
  const page = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<HistoryStatus | 'all'>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [{ runs, latest }, setHistory] = useState<{ runs: RunDetail[]; latest?: RunDetail }>({ runs: [] });
  const list = useResource<{ runs: RunDetail[] }>(cataloguePath, { enabled: historyOpen, cache: true });
  const fetchedRuns = list.data?.runs;
  const listStatus: DomainCopyKey | null = list.loading || list.refreshing ? 'loading'
    : list.error || (list.data && !Array.isArray(fetchedRuns)) ? 'requestFailed'
    : !fetchedRuns?.length ? 'noRuns' : null;
  const visibleListStatus = listStatus === 'loading' && runs.length ? null : listStatus;
  const initialDetail = selectedId && selectedId === latest?.id ? latest : runs.find((row) => row.id === selectedId);
  const calendar = useMemo(() => new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }), [language]);
  const relative = useMemo(() => new Intl.RelativeTimeFormat(language, { numeric: 'auto' }), [language]);
  const heading = language === 'zh' ? '领域定制流程' : 'Domain workflow';

  useLayoutEffect(() => {
    setHistoryOpen(false);
    setEditingId(null);
    const main = page.current?.closest('main');
    if (main) main.scrollTop = 0;
  }, [selectedId]);

  const updateRun = useCallback((detail: RunDetail) => {
    setHistory((current) => ({
      latest: detail,
      runs: current.runs.map((row) => row.id === detail.id ? detail : row),
    }));
  }, []);

  useEffect(() => {
    if (!Array.isArray(fetchedRuns)) return;
    setHistory((current) => ({
      ...current,
      runs: fetchedRuns.map((row) => row.id === current.latest?.id ? current.latest : row),
    }));
  }, [fetchedRuns]);

  const changeHistoryOpen = useCallback((open: boolean) => {
    setHistoryOpen(open);
    if (!open) setEditingId(null);
  }, []);

  async function renameRun(runId: string, title: string, renameCurrent?: RenameRun) {
    if (runId === selectedId && renameCurrent) return renameCurrent(title);
    const detail = await postJson<RunDetail>(apiRunPath(runId) + '/rename', { title });
    if (detail?.id !== runId || typeof detail.title !== 'string') return false;
    setHistory(current => ({
      latest: current.latest?.id === runId ? { ...current.latest, title: detail.title } : current.latest,
      runs: current.runs.map(run => run.id === runId ? { ...run, title: detail.title } : run),
    }));
    list.refresh();
    return true;
  }

  const filters = [
    ['all', t('All', '全部')], ['running', tx('running')], ['paused', tx('paused')],
    ['frozen', t('Frozen', '已冻结')], ['failed', tx('failed')], ['waiting', t('Waiting', '待运行')],
  ] as const;
  const searchLabel = t('Search runs', '搜索运行');
  const term = query.trim().toLocaleLowerCase(language);
  const matchesQuery = (id: string, title?: string | null) =>
    !term || title?.toLocaleLowerCase(language).includes(term) || id.toLowerCase().includes(term);
  const matchingRuns = runs.filter(run => matchesQuery(run.id, run.title));
  const statusCounts = { all: matchingRuns.length, running: 0, paused: 0, frozen: 0, failed: 0, waiting: 0 };
  for (const run of matchingRuns) statusCounts[historyStatus(run)] += 1;
  const filteredRuns = runs.filter(run => run.id === editingId ||
    (statusFilter === 'all' || statusFilter === historyStatus(run)) && matchesQuery(run.id, run.title));
  const loadFailed = listStatus === 'requestFailed';
  const historyMessage = loadFailed ? t('Could not load run history.', '无法读取运行历史')
    : visibleListStatus ? tx(visibleListStatus)
      : !filteredRuns.length ? t('No matching runs.', '没有匹配的运行。') : null;
  const now = Date.now();
  const history = (renameCurrent?: RenameRun) => (
    <Popover containerId="domain-run-list-panel" anchorId="domain-run-list-button" id="domain-run-list"
      label={<>{tx('runHistory')} <SelectChevron /></>}
      panelClassName="flex flex-col gap-2 p-2" width={392} align="end" open={historyOpen}
      onOpenChange={changeHistoryOpen} initialFocus={search}>
      {close => <>
        <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] gap-2">
          <SearchInput id="domain-run-search" inputRef={search} label={searchLabel} placeholder={searchLabel}
            value={query} onChange={value => { setQuery(value); setEditingId(null); }} disabled={!historyOpen} />
          <Select id="domain-run-status" aria-label={t('Run status', '运行状态')} detailsInMenu
            className="input min-w-24 max-w-40 text-xs" value={statusFilter} disabled={!historyOpen}
            onValueChange={value => { setStatusFilter(value as HistoryStatus | 'all'); setEditingId(null); }}
            options={filters.map(([value, label]) => ({
              value, label, detail: formatNumber(statusCounts[value], language),
              disabled: value !== 'all' && value !== statusFilter && statusCounts[value] === 0,
            }))} />
        </div>
        <ul className="grid min-h-0 gap-1 overflow-y-auto" id="domain-runs" aria-busy={listStatus === 'loading'}>
          {filteredRuns.map(run => (
            <DomainHistoryRow key={run.id} run={run} current={selectedId === run.id} close={close}
              editing={editingId === run.id} onEdit={() => setEditingId(run.id)}
              onEndEdit={savedTitle => {
                setEditingId(id => id === run.id ? null : id);
                if (savedTitle && !matchesQuery(run.id, savedTitle)) search.current?.focus({ preventScroll: true });
              }}
              onRename={title => renameRun(run.id, title, renameCurrent)} calendar={calendar} relative={relative} now={now} />
          ))}
        </ul>
        <div className="flex items-center justify-between gap-2 px-1 text-xs text-muted" hidden={!historyMessage}>
          <p className="py-1.5" id="domain-list-status" role="status">{historyMessage}</p>
          {loadFailed && <button type="button" id="domain-history-retry" className="btn btn--sm"
            onClick={() => { search.current?.focus({ preventScroll: true }); list.refresh(); }}>{t('Retry', '重试')}</button>}
        </div>
      </>}
    </Popover>
  );

  if (selectedId) {
    return <div className="page page--centered" ref={page}>
      <DomainRun key={selectedId} runId={selectedId} initialDetail={initialDetail} onRunChange={updateRun}
        actions={rename => <>
          <a className="btn" href={newRunHref} id="domain-new">{t('New run', '新建运行')}</a>
          {history(rename)}
        </>} />
    </div>;
  }

  return (
    <div className="page page--centered flex min-h-full flex-col" ref={page}>
      <PageHeader title={heading} actions={<>
        <a className="btn" href="/domain.html?preview=1">{t('Quick customization', '快速定制')}</a>
        <a className="text-sm" href="https://github.com/zjunlp/HarnessGrad/blob/main/docs/domain-customization.md">
          {t('Customization guide', '定制指南')}
        </a>
        {history()}
      </>} />
      <div className="flex min-w-0 flex-1 flex-col">
        <DomainComposer onCreated={updateRun} />
      </div>
    </div>
  );
}
