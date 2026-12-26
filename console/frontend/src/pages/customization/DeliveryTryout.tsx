import { useEffect, useRef, useState } from 'react';
import { FieldError } from '../../components/primitives/Feedback';
import SegmentedControl from '../../components/primitives/SegmentedControl';
import { ApiError, asRecord, getJson, postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { usePollingResource } from '../../core/resources';
import { closeOnBackdrop, useDialog } from '../../shell/useDialog';
import { runsPath } from './service';
import { TryoutHistory, type TryoutStatus } from './TryoutHistory';
import { AnswerConfiguration } from './AnswerConfiguration';
import { TryoutEditor, type PrepareTryout } from './TryoutEditor';
import { tryoutMutationPath } from './tryoutInput';

export { TryoutHistory };

type Props = { id: string; archiveSha256: string; name: string; diagnostic: (code: unknown) => string };
type Action = { action: 'start'; prepare: PrepareTryout } | { action: 'cancel'; id: string };

export function DeliveryTryout({ id, archiveSha256, name, diagnostic }: Props) {
  const { t, language } = useI18n();
  const [open, setOpen] = useState<boolean>();
  const dialog = useDialog(!!open);
  const content = useRef<HTMLDivElement>(null);
  const [history, setHistory] = useState(false);
  const [attempt, setAttempt] = useState('');
  const [pending, setPending] = useState<Action['action']>();
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (open && error) dialog.current?.querySelector('#tryout-error')?.scrollIntoView({ block: 'center' });
  }, [open, error, dialog]);
  const path = runsPath + '/' + encodeURIComponent(id) + '/tryout';
  const query = usePollingResource<TryoutStatus>(path + (attempt ? '?attempt=' + encodeURIComponent(attempt) : ''), 1000, {
    enabled: !!open && !pending,
    shouldPoll: (data, failure) => !failure && !!data?.active,
    load: (url, signal) => getJson(url, { signal, cache: 'no-store', redirect: 'error' }),
  });
  const data = query.data?.archiveSha256 === archiveSha256 ? query.data : undefined;
  const active = data?.active;
  const activePair = !!active && !!data?.attempts.find(item => item.id === active)?.pair;
  const viewingActive = history && !!active && (data?.selected?.id === active || data?.selected?.pair?.other === active);
  const canStart = !pending && !query.refreshing && !query.error && data?.state === 'ready' && !active;
  const title = t('Simulate a business task', '模拟业务试用');

  function explain(code: unknown) {
    if (code === 'model_changed') return t('The answer settings or comparisons changed. Check the model and simulation history before retrying.',
      '答题配置已更改，或对照记录已更新。请先核对模型和试用记录。');
    if (code === 'unsupported') return t('This delivery cannot run simulations.', '此交付版本无法模拟业务试用。');
    if (code === 'changed') return t('Check the package, installed components and dependencies for changes.',
      '请核对交付包、已安装的组件和依赖是否变化。');
    if (code === 'startup_failed') return t('Check the local sandbox and try again.', '请检查本机隔离环境后重试。');
    return diagnostic(code);
  }

  function problem(reason: unknown) {
    if (!(reason instanceof ApiError)) return explain(undefined);
    if (reason.status === 413) return t('Request too large. Reduce file sizes or the amount of data.',
      '请求过大，请缩小文件或减少数据量。');
    const payload = asRecord(reason.payload);
    if (reason.status === 409 && !payload?.code) return language === 'zh' && typeof payload?.message === 'string' ? payload.message
      : t('Check the current delivery and simulation status before retrying.', '请核对当前交付版本和试用状态后重试。');
    if (reason.status === 400) return language === 'zh' && typeof payload?.message === 'string' ? payload.message
      : t('Check the file names and simulation settings. Remove any credentials.', '请检查文件名和模拟环境设置，并移除凭据。');
    return explain(payload?.code);
  }

  function view(showHistory: boolean) {
    setHistory(showHistory);
    setError('');
    content.current?.scrollTo(0, 0);
  }

  async function change(action: Action) {
    if (request.current || (action.action === 'start' ? !canStart : action.id !== active)) return;
    const controller = request.current = new AbortController();
    const { signal } = controller;
    setPending(action.action);
    setError('');
    try {
      let fields: Awaited<ReturnType<PrepareTryout>> | { id: string };
      if (action.action === 'start') {
        try { fields = await action.prepare(); }
        catch (reason) {
          if (!signal.aborted && reason instanceof Error) setError(reason.message);
          return;
        }
      } else fields = { id: action.id };
      signal.throwIfAborted();
      const target = tryoutMutationPath(path, action.action, data?.modelRevision);
      const result = await postJson<{ id: string }>(target, { action: action.action, archiveSha256, ...fields },
        { signal, cache: 'no-store', redirect: 'error' });
      signal.throwIfAborted();
      if (typeof result?.id !== 'string' || !result.id || (action.action === 'cancel' && result.id !== action.id)) {
        setError(t('Could not confirm the action. Check simulation history before retrying.', '操作未确认，请先查看试用记录后再重试。'));
        return;
      }
      setAttempt(result.id);
      view(true);
    } catch (reason) {
      if (!signal.aborted) setError(problem(reason));
    } finally {
      request.current = null;
      if (!signal.aborted) {
        setPending(undefined);
        query.refresh();
      }
    }
  }

  function close() { setOpen(false); }

  return <>
    <button type="button" id="tryout-open" className="btn btn--sm" aria-haspopup="dialog"
      onClick={() => { query.refresh(); setOpen(true); }}>{title}</button>
    {open !== undefined && <dialog id="tryout" ref={dialog} aria-labelledby="tryout-heading"
      className="dialog tryout-dialog text-sm [overflow-wrap:anywhere]"
      onClick={event => closeOnBackdrop(event, close)} onCancel={event => {
        event.preventDefault(); event.stopPropagation(); close();
      }}>
      <header className="grid shrink-0 grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2 border-b border-line px-4 py-3 sm:grid-cols-[1fr_auto_auto] sm:px-7 sm:py-4">
        <h2 className="flex flex-wrap items-baseline gap-x-3 text-lg font-semibold" id="tryout-heading">
          {title}<span className="text-sm font-normal text-muted">{name}</span>
        </h2>
        <SegmentedControl label={title} selection={history ? 'history' : 'task'}
          className="col-span-2 row-start-2 sm:col-span-1 sm:col-start-2 sm:row-start-1">
          <button type="button" className="btn btn--sm" id="tryout-task-tab" disabled={!!pending}
            aria-pressed={!history} onClick={() => view(false)}>{t('Set up task', '编辑任务')}</button>
          <button type="button" className="btn btn--sm" id="tryout-history-tab" disabled={!!pending}
            aria-pressed={history} onClick={() => view(true)}>{t('Simulation history', '试用记录')}</button>
        </SegmentedControl>
        <button type="button" className="btn btn--ghost col-start-2 row-start-1 size-8 min-h-0 p-0 text-lg sm:col-start-3"
          id="tryout-close" aria-label={t('Close', '关闭')} onClick={close}>×</button>
      </header>
      <div ref={content} id="tryout-content" data-view={history ? 'history' : 'task'} className="min-h-0 overflow-auto overscroll-contain p-4 sm:px-7 sm:py-6">
        {active && <div className="mb-4 flex flex-wrap items-center justify-end gap-2 text-xs">
          {!viewingActive && <button type="button" className="btn btn--sm" disabled={!!pending}
            onClick={() => { setAttempt(active); view(true); }}>{t('View running task', '查看运行中任务')}</button>}
          <span className="text-muted">{t('Closing keeps the task running.', '关闭窗口后任务继续运行。')}</span>
          <button type="button" id="tryout-cancel" className="btn btn--sm text-bad" disabled={!!pending}
            onClick={() => void change({ action: 'cancel', id: active })}>
            {pending === 'cancel' ? t('Stopping…', '正在中断…') : activePair ? t('Stop comparison', '中断整组试用') : t('Interrupt', '中断试用')}
          </button>
        </div>}
        {query.loading ? <p role="status" className="text-xs text-muted">{t('Checking…', '正在检查…')}</p>
          : (query.error || !data || data.state === 'unavailable') && <div className="mb-3 flex flex-wrap items-center gap-2">
            <FieldError>{query.error ? problem(query.error) : !data
              ? t('Reload the delivery to verify the package.', '请刷新交付页，重新核对交付包。') : explain(data.code)}</FieldError>
            <button type="button" className="btn btn--sm" disabled={!!pending || query.refreshing}
              onClick={() => { setError(''); setAttempt(''); query.refresh(); }}>{t('Retry', '重试')}</button>
          </div>}
        <div id="tryout-editor" hidden={history} onChangeCapture={() => setError('')}>
          {data?.comparison && <AnswerConfiguration comparison={data.comparison} />}
          <TryoutEditor canStart={canStart} starting={pending === 'start'} model={data?.model}
            modelRevision={open && !history ? data?.modelRevision : undefined}
            modelEndpoint={data?.modelEndpoint} error={history ? undefined : error}
            browserAvailable={data?.browserAvailable} start={prepare => void change({ action: 'start', prepare })} />
        </div>
        {history && data && <TryoutHistory data={data} path={path} busy={!!pending} select={setAttempt} />}
        {history && <FieldError id="tryout-error" className="mt-2">{error}</FieldError>}
      </div>
    </dialog>}
  </>;
}
