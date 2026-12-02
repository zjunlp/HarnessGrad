import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getJson } from '../../core/http';
import { useConsoleLocation } from '../../core/navigation';
import { finalStates, useDomainText } from './copy';
import type { DomainCopyKey } from './copy';
import { dateOf, failedRun, formatNumber, runHref, stageLabel } from './model';
import type { RunDetail } from './model';
import DomainComposer from './DomainComposer';
import DomainRun from './DomainRun';

const cataloguePath = '/api/domain';
const newRunHref = '/domain.html';
const toneStyles = {
  running: 'text-accent-ink',
  failed: 'text-bad',
  frozen: 'text-ok',
  '': 'text-muted',
};

function HistoryRow({ run, current, close, calendar }: {
  run: RunDetail;
  current: boolean;
  close: () => void;
  calendar: Intl.DateTimeFormat;
}) {
  const { language, tx } = useDomainText();
  const failed = failedRun(run);
  const tone = run.active ? 'running' : failed ? 'failed' : run.stage === 'frozen' ? 'frozen' : '';
  let stage = stageLabel(run.stage, language);
  if (run.active) {
    stage = run.final_test === 'running' ? finalStates.running[language === 'zh' ? 1 : 0] : tx('running') + ' · ' + stage;
  } else if (failed && !['initialization_failed', 'incomplete'].includes(run.stage)) {
    stage = tx('failed') + ' · ' + stage;
  }
  const created = dateOf(run.created_at);
  const updated = dateOf(run.updated_at);
  const date = updated ?? created;
  const score = run.validation?.score;
  const validScore = typeof score === 'number' && Number.isFinite(score);
  const href = runHref(run.id);

  return (
    <li data-run-id={run.id}>
      <a className={'grid min-w-0 gap-1 rounded-lg border border-line px-2.5 py-2 text-inherit no-underline [overflow-wrap:anywhere] hover:bg-inset'
        + (current ? ' bg-accent-soft font-medium' : '')}
        href={href} aria-current={current ? 'page' : undefined} onClick={(event) => {
          if (current && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) close();
        }}>
        <strong className="text-sm font-semibold">{run.title || run.id}</strong>
        <small className={'domain-run-stage text-xs ' + toneStyles[tone]} data-tone={tone}>{stage}</small>
        {(date || validScore) && (
          <small className="flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-muted tabular-nums">
            {date && (
              <time dateTime={date.toISOString()} title={created ? tx('createdAt').replace('{date}', calendar.format(created)) : undefined}>
                {tx(updated ? 'updatedAt' : 'createdAt').replace('{date}', calendar.format(date))}
              </time>
            )}
            {validScore && <span>{tx('scoreAt').replace('{score}', formatNumber(score, language, true))}</span>}
          </small>
        )}
      </a>
    </li>
  );
}

export default function DomainPage() {
  const { language, tx } = useDomainText();
  const location = useConsoleLocation();
  const selectedId = location.searchParams.get('run');
  const page = useRef<HTMLDivElement>(null);
  const historyPanel = useRef<HTMLDetailsElement>(null);
  const historyToggle = useRef<HTMLElement>(null);
  const pendingList = useRef<AbortController | null>(null);
  const [{ runs, latest }, setHistory] = useState<{ runs: RunDetail[]; latest?: RunDetail }>({ runs: [] });
  const [listStatus, setListStatus] = useState<DomainCopyKey | null>('loading');
  const visibleListStatus = listStatus === 'loading' && runs.length ? null : listStatus;
  const initialDetail = selectedId && selectedId === latest?.id ? latest : runs.find((row) => row.id === selectedId);
  const calendar = useMemo(() => new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }), [language]);
  const heading = language === 'zh' ? '领域定制流程' : 'Domain workflow';

  const close = useCallback(() => {
    if (historyPanel.current) historyPanel.current.open = false;
  }, []);

  useEffect(() => {
    document.title = 'HarnessGrad · ' + heading;
  }, [heading]);
  useLayoutEffect(() => {
    close();
    const main = page.current?.closest('main');
    if (main) main.scrollTop = 0;
  }, [close, selectedId]);

  useEffect(() => {
    function dismissOutside(event: PointerEvent) {
      const panel = historyPanel.current;
      if (panel?.open && event.target instanceof Node && !panel.contains(event.target)) close();
    }
    document.addEventListener('pointerdown', dismissOutside);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      pendingList.current?.abort();
      pendingList.current = null;
    };
  }, [close]);

  const updateRun = useCallback((detail: RunDetail) => {
    setHistory((current) => ({
      latest: detail,
      runs: current.runs.map((row) => row.id === detail.id ? detail : row),
    }));
  }, []);

  async function loadHistory() {
    if (pendingList.current) return;
    const request = new AbortController();
    pendingList.current = request;
    setListStatus('loading');
    try {
      const result = await getJson<{ runs: RunDetail[] }>(cataloguePath, { signal: request.signal });
      if (pendingList.current !== request) return;
      setHistory((current) => ({
        ...current,
        runs: result.runs.map((row) => row.id === current.latest?.id ? current.latest : row),
      }));
      setListStatus(result.runs.length ? null : 'noRuns');
    } catch {
      if (pendingList.current === request) setListStatus('requestFailed');
    } finally {
      if (pendingList.current === request) pendingList.current = null;
    }
  }

  return (
    <div ref={page}>
      <header className="topbar border-b border-line bg-panel px-5 py-4">
        <h1 className="me-auto text-lg font-semibold">{heading}</h1>
        <a className="text-sm" href="https://github.com/zjunlp/HarnessGrad/blob/main/docs/domain-customization.md">
          {language === 'zh' ? '定制指南' : 'Customization guide'}
        </a>
        <a className="btn" href={newRunHref} id="domain-new" hidden={!selectedId}>{tx('newRun')}</a>
        <details className="relative" id="domain-run-list-panel" ref={historyPanel}
          onToggle={(event) => { if (event.currentTarget.open) void loadHistory(); }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !event.currentTarget.open) return;
            close();
            historyToggle.current?.focus();
          }}>
          <summary className="btn cursor-pointer list-none [&::-webkit-details-marker]:hidden" ref={historyToggle}>
            {tx('runHistory')} <span aria-hidden="true">▾</span>
          </summary>
          <div className="card absolute end-0 top-[calc(100%+6px)] z-20 w-[min(21rem,calc(100vw-28px))] rounded-xl p-2 shadow-lg">
            <ul className="grid max-h-[min(56vh,480px)] gap-1 overflow-y-auto" id="domain-runs" aria-busy={listStatus === 'loading'}>
              {runs.map((run) => <HistoryRow key={run.id} run={run} current={selectedId === run.id} close={close} calendar={calendar} />)}
            </ul>
            <p className="px-1 py-1.5 text-xs text-muted" id="domain-list-status" role="status" hidden={!visibleListStatus}>
              {visibleListStatus && tx(visibleListStatus)}
            </p>
          </div>
        </details>
      </header>
      <div className={'px-5 pb-10 pt-4' + (selectedId ? ' max-w-[1180px]' : '')}>
        {selectedId
          ? <DomainRun key={selectedId} runId={selectedId} initialDetail={initialDetail} onRunChange={updateRun} />
          : <DomainComposer onCreated={updateRun} />}
      </div>
    </div>
  );
}
