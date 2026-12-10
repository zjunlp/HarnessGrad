import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { FieldError, Tooltip } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';
import { useDomainText } from './copy';
import DomainRenameIcon from './DomainRenameIcon';
import { dateOf, failedRun, formatNumber, relativeDate, runHref, stageLabel, type RunDetail } from './model';

const statusTones = {
  running: 'text-accent-ink',
  paused: 'text-(--warn)',
  frozen: 'text-ok',
  failed: 'text-bad',
  waiting: 'text-muted',
};

export type HistoryStatus = keyof typeof statusTones;

export function historyStatus(run: RunDetail): HistoryStatus {
  if (run.command?.status === 'paused') return 'paused';
  if (run.active) return 'running';
  if (run.stage === 'frozen') return 'frozen';
  if (run.stage === 'main_blocked') return 'waiting';
  if (failedRun(run)) return 'failed';
  return 'waiting';
}

export default function DomainHistoryRow({ run, current, close, editing, onEdit, onEndEdit, onRename, calendar, relative, now }: {
  run: RunDetail;
  current: boolean;
  close: () => void;
  editing: boolean;
  onEdit: () => void;
  onEndEdit: (savedTitle?: string) => void;
  onRename: (title: string) => Promise<boolean>;
  calendar: Intl.DateTimeFormat;
  relative: Intl.RelativeTimeFormat;
  now: number;
}) {
  const { language, tx } = useDomainText();
  const { t } = useI18n();
  const nameInput = useRef<HTMLInputElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const issueId = useId();
  const status = historyStatus(run);
  let label = stageLabel(run.stage, language);
  if (status === 'paused') label = tx('paused');
  if (status === 'running' && run.command?.status === 'pausing') label = t('Pausing', '正在暂停');
  if (status === 'failed' && !['initialization_failed', 'incomplete'].includes(run.stage)) label = tx('failed');
  const updated = dateOf(run.updated_at);
  const date = updated ?? dateOf(run.created_at);
  const score = run.validation?.score;
  const validScore = typeof score === 'number' && Number.isFinite(score);
  const title = run.title || t('Untitled run', '未命名运行');
  const shortId = run.title ? null : '#' + run.id.slice(-8);

  useLayoutEffect(() => {
    if (editing) {
      nameInput.current?.focus({ preventScroll: true });
      nameInput.current?.select();
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      renameButton.current?.focus({ preventScroll: true });
    }
  }, [editing]);

  function beginEditing() {
    setDraft(run.title ?? '');
    setError('');
    onEdit();
  }

  function finishEditing(savedTitle?: string) {
    restoreFocus.current = true;
    onEndEdit(savedTitle);
  }

  async function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = draft.trim();
    if (!name || pending.current) return;
    if (Array.from(name).length > 80) {
      setError(t('Use 80 characters or fewer.', '名称最多 80 个字符。'));
      nameInput.current?.focus();
      return;
    }
    if (name === run.title) {
      finishEditing();
      return;
    }
    pending.current = true;
    setSaving(true);
    const saved = await onRename(name).catch(() => false);
    pending.current = false;
    setSaving(false);
    if (saved) finishEditing(name);
    else {
      setError(t('Could not save the run name.', '未能保存运行名称。'));
      nameInput.current?.focus();
    }
  }

  return (
    <li data-run-id={run.id} className={'group grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start rounded-lg'
      + (current ? ' bg-accent-soft' : ' hover:bg-inset focus-within:bg-inset')}>
      {editing ? (
        <form className="col-span-2 grid gap-1.5 p-2.5" onSubmit={event => void saveName(event)}
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            if (!pending.current) finishEditing();
          }}>
          <div className="flex min-w-0 items-center gap-1.5">
            <input ref={nameInput} className="input min-w-0 flex-1 text-sm" value={draft}
              aria-label={t('Run name', '运行名称')} aria-invalid={Boolean(error)}
              aria-describedby={error ? issueId : undefined} readOnly={saving}
              onChange={event => { setDraft(event.currentTarget.value); setError(''); }} />
            <button type="submit" className="btn btn--sm btn--accent" disabled={saving || !draft.trim()}>
              {t('Save', '保存')}
            </button>
            <button type="button" className="btn btn--sm btn--ghost" disabled={saving} onClick={() => finishEditing()}>
              {t('Cancel', '取消')}
            </button>
          </div>
          {error && <FieldError id={issueId}>{error}</FieldError>}
        </form>
      ) : <>
        <a className="grid min-w-0 gap-1 rounded-lg py-2 ps-2.5 text-inherit no-underline [overflow-wrap:anywhere]"
          href={runHref(run.id)} aria-current={current ? 'page' : undefined} onClick={event => {
            if (current && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) close();
          }}>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <strong className="text-sm font-semibold">{title}</strong>
            {shortId && <span className="font-mono text-xs text-muted">{shortId}</span>}
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs tabular-nums">
            <span className={'domain-run-stage inline-flex items-center gap-1.5 ' + statusTones[status]} data-tone={status}>
              <span className="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
              {label}
            </span>
            <span className="flex flex-wrap items-baseline gap-x-2 text-muted">
              {validScore && <span>{tx('scoreAt').replace('{score}', formatNumber(score, language, true))}</span>}
              {date && <Tooltip description={tx(updated ? 'updatedAt' : 'createdAt').replace('{date}', calendar.format(date))}
                align="end">
                <time dateTime={date.toISOString()}>{relativeDate(date, now, relative)}</time>
              </Tooltip>}
            </span>
          </div>
        </a>
        <span className="p-1.5">
          <Tooltip description={t('Rename run', '重命名运行')} align="end">
            <button ref={renameButton} type="button" className="domain-run-rename btn btn--sm btn--ghost size-7 p-0 text-muted
              opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
              aria-label={shortId ? t(`Rename ${title} ${shortId}`, `重命名「${title} ${shortId}」`)
                : t(`Rename ${title}`, `重命名「${title}」`)} disabled={saving} onClick={beginEditing}>
              <DomainRenameIcon />
            </button>
          </Tooltip>
        </span>
      </>}
    </li>
  );
}
