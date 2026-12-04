import { cloneElement, useEffect, useId, useRef, useState, type MouseEvent, type ReactElement, type ReactNode } from 'react';
import { useI18n } from '../core/preferences';
import { useToast } from './Toast';
import './feedback.css';

export function Tooltip({ description, children, align = 'center' }: {
  description: ReactNode;
  children: ReactElement<{ 'aria-describedby'?: string }>;
  align?: 'center' | 'end';
}) {
  const id = useId();
  const [dismissed, setDismissed] = useState(false);
  const [hovered, setHovered] = useState(false);
  useEffect(() => {
    if (!hovered || dismissed) return;
    function hideOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setDismissed(true);
    }
    document.addEventListener('keydown', hideOnEscape);
    return () => document.removeEventListener('keydown', hideOnEscape);
  }, [hovered, dismissed]);

  return (
    <span className="feedback-tooltip" data-align={align} data-dismissed={dismissed}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => { setHovered(false); setDismissed(false); }}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setDismissed(false);
      }}
      onKeyDown={event => { if (event.key === 'Escape') setDismissed(true); }}>
      {cloneElement(children, {
        'aria-describedby': [children.props['aria-describedby'], id].filter(Boolean).join(' '),
      })}
      <span id={id} role="tooltip" className="feedback-tooltip-popup">
        <span className="feedback-tooltip-label">{description}</span>
      </span>
    </span>
  );
}

async function copyText(value: string, trigger: HTMLButtonElement) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }

  // The Console may be opened over plain HTTP from another machine.
  const focused = document.activeElement;
  const selection = window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i)) : [];
  const field = document.createElement('textarea');
  field.className = 'feedback-copy-buffer';
  field.value = value;
  field.readOnly = true;
  field.tabIndex = -1;
  // A modal dialog makes the rest of the document inert.
  (trigger.closest('dialog[open]') ?? document.body).append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    if (selection && ranges.length) {
      selection.removeAllRanges();
      ranges.forEach(range => selection.addRange(range));
    }
  }
}

export function Copyable({ value, label, children }: { value: string; label: string; children?: ReactNode }) {
  const { t } = useI18n();
  const notify = useToast();
  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const reset = useRef<number>(undefined);

  useEffect(() => () => window.clearTimeout(reset.current), []);

  async function copy(event: MouseEvent<HTMLButtonElement>) {
    const button = event.currentTarget;
    try {
      await copyText(value, button);
      if (button.isConnected) {
        setCopiedValue(value);
        window.clearTimeout(reset.current);
        reset.current = window.setTimeout(() => setCopiedValue(null), 1400);
      }
      notify(t('Copied to clipboard', '已复制到剪贴板'), 'ok');
    } catch {
      notify(t('Clipboard unavailable. Select the text to copy it.', '无法访问剪贴板，可以选中文字手动复制。'), 'bad');
    }
  }

  const copied = copiedValue === value;
  return (
    <span className="feedback-copyable">
      <span>{children ?? value}</span>
      <button type="button" aria-label={label} className="feedback-icon-button"
        data-copied={copied} onClick={event => void copy(event)}>
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true" focusable="false">
          {copied
            ? <path d="m3.5 8.2 2.8 2.9 6.2-6.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            : <>
              <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" stroke="currentColor" strokeWidth="1.35" />
              <path d="M10.5 3.5H4.6c-.61 0-1.1.49-1.1 1.1v5.9" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            </>}
        </svg>
      </button>
    </span>
  );
}

export function Skeleton({ label, kind = 'lines', className = '' }: {
  label: string;
  kind?: 'cards' | 'chart' | 'lines';
  className?: string;
}) {
  return (
    <div role="status" className={'feedback-skeleton ' + className} data-kind={kind}>
      {kind === 'cards' ? (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3" aria-hidden="true">
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className="card feedback-skeleton-shape feedback-skeleton-card">
              <div className="flex items-center gap-2.5">
                <i className="size-9 shrink-0 rounded-lg" />
                <div className="grid flex-1 gap-1.5">
                  <i className="h-2.5 w-3/4 rounded-sm" />
                  <i className="h-2 w-1/2 rounded-sm" />
                </div>
                <i className="h-2 w-1/5 rounded-sm" />
              </div>
              <div className="grid gap-1.5">
                <i className="h-2 w-11/12 rounded-sm" />
                <i className="h-2 w-3/4 rounded-sm" />
              </div>
              <div className="flex gap-1.5 border-t border-line pt-2.5">
                <i className="h-4 w-9 rounded-full" />
                <i className="h-4 w-12 rounded-full" />
                <i className="h-4 w-8 rounded-full" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="feedback-skeleton-shape" aria-hidden="true">
          {kind === 'lines' && <><i /><i /><i /></>}
        </div>
      )}
      <span className={kind === 'cards' ? 'sr-only' : undefined}>{label}</span>
    </div>
  );
}

export function EmptyState({ title, detail, actions, illustrated = false, className = '' }: {
  title: string;
  detail?: string;
  actions?: ReactNode;
  illustrated?: boolean;
  className?: string;
}) {
  return (
    <div className={'empty-state feedback-empty ' + className} data-illustrated={illustrated}>
      {illustrated && <svg viewBox="0 0 52 36" width="52" height="36" fill="none" aria-hidden="true" focusable="false">
        <path d="M9 5v25h35M9 13h4m-4 8h4m9 9v-4m9 4v-4m9 4v-4" stroke="var(--n-400)" strokeWidth="1.25" strokeLinecap="round" />
        <path d="M19 23c6-1 12-5 17-13m-13 11c-.5-6 3.3-9 8.2-10.5m-3 7.5c6.2.3 10.1-3.8 11.3-9.8-3.2.7-6.2 2.2-8.6 4.7" stroke="var(--accent-ink)" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>}
      <div>
        <p className="empty-title font-semibold">{title}</p>
        {detail && <p className="empty-sub field__hint mt-1">{detail}</p>}
        {actions && <div className="mt-3 flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </div>
  );
}
