import { cloneElement, useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../core/preferences';
import { useToast } from './Toast';
import './feedback.css';

export function FieldLabel({ children, id, required = false }: { children: ReactNode; id?: string; required?: boolean }) {
  return <span className="field__label" id={id}>
    {children}{required && <span aria-hidden="true" className="field__required"> *</span>}
  </span>;
}

export function FieldError({ children, id, className = '' }: { children: ReactNode; id?: string; className?: string }) {
  if (!children) return null;
  return <span id={id} role="alert" className={`field__error ${className}`}>
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.3" strokeLinecap="round"><circle cx="8" cy="8" r="6" /><path d="M8 5v3.5M8 11h.01" /></svg>
    <span>{children}</span>
  </span>;
}

type TooltipIntent = { anchor: HTMLElement; source: 'hover' | 'focus' };

function isTruncated(anchor: HTMLElement) {
  return anchor.scrollWidth > anchor.clientWidth || anchor.scrollHeight > anchor.clientHeight;
}

function placeTooltip(anchor: HTMLElement, popup: HTMLElement, align: 'center' | 'end', side: 'top' | 'bottom') {
  const gap = 6;
  const inset = 8;
  const viewport = document.documentElement;
  const bounds = anchor.getBoundingClientRect();
  const { width, height } = popup.getBoundingClientRect();
  const above = bounds.top - gap - inset;
  const below = viewport.clientHeight - bounds.bottom - gap - inset;
  const top = side === 'top' ? height <= above || above > below : height > below && above > below;
  const preferredTop = top ? bounds.top - height - gap : bounds.bottom + gap;
  const preferredLeft = align === 'end' ? bounds.right - width : (bounds.left + bounds.right - width) / 2;
  popup.style.top = `${Math.max(inset, Math.min(preferredTop, viewport.clientHeight - height - inset))}px`;
  popup.style.left = `${Math.max(inset, Math.min(preferredLeft, viewport.clientWidth - width - inset))}px`;
  popup.style.visibility = 'visible';
}

export function Tooltip({ description, children, align = 'center', side = 'top',
  whenTruncated = false, anchorSelector, disabled = false }: {
  description: ReactNode;
  children: ReactElement<{ 'aria-describedby'?: string }>;
  align?: 'center' | 'end';
  side?: 'top' | 'bottom';
  whenTruncated?: boolean;
  anchorSelector?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const popup = useRef<HTMLSpanElement>(null);
  const pointerAnchor = useRef<HTMLElement | null>(null);
  const suppressFocus = useRef(false);
  const [intent, setIntent] = useState<TooltipIntent | null>(null);
  const [shown, setShown] = useState<TooltipIntent | null>(null);
  const visible = intent !== null && shown === intent && !disabled;

  function anchorOf(wrapper: HTMLElement) {
    if (anchorSelector) return wrapper.querySelector<HTMLElement>(anchorSelector);
    if (whenTruncated) return wrapper.firstElementChild instanceof HTMLElement ? wrapper.firstElementChild : null;
    return wrapper;
  }

  useLayoutEffect(() => {
    if (disabled) {
      suppressFocus.current = true;
      setIntent(null);
    }
  }, [disabled]);

  useEffect(() => {
    if (!intent || disabled) return;
    const { anchor, source } = intent;
    const dismiss = () => setIntent(null);
    const show = () => {
      const modal = document.querySelector('dialog:modal');
      if (!anchor.isConnected || source === 'hover' && !anchor.matches(':hover') ||
          modal && !modal.contains(anchor) || whenTruncated && !isTruncated(anchor)) {
        dismiss();
      } else {
        setShown(intent);
      }
    };
    const timer = window.setTimeout(show, source === 'hover' ? 220 : 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Element) {
        const modal = event.target.closest('dialog:modal');
        if (modal && !modal.contains(anchor)) dismiss();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', dismiss);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', dismiss);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [intent, disabled, whenTruncated]);

  useLayoutEffect(() => {
    if (!visible || !intent || !popup.current) return;
    const floating = popup.current;
    const anchor = intent.anchor;
    if (floating.hasAttribute('popover') && !floating.matches(':popover-open')) floating.showPopover();
    const reposition = () => {
      if (intent.source === 'hover' && !anchor.matches(':hover') || whenTruncated && !isTruncated(anchor)) setIntent(null);
      else placeTooltip(anchor, floating, align, side);
    };
    reposition();
    const sizes = new ResizeObserver(reposition);
    sizes.observe(anchor);
    sizes.observe(floating);
    const intersection = new IntersectionObserver(([entry]) => {
      if (entry && !entry.isIntersecting) setIntent(null);
    });
    intersection.observe(anchor);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      sizes.disconnect();
      intersection.disconnect();
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      if (floating.isConnected && floating.hasAttribute('popover')) floating.hidePopover();
    };
  }, [visible, intent, align, side, whenTruncated]);

  const host = visible && intent ? intent.anchor.closest('dialog[open], [popover]') ?? document.body : null;
  const nestedLayer = host && host !== document.body && typeof HTMLElement.prototype.showPopover === 'function';
  const describedBy = [children.props['aria-describedby'], (!whenTruncated || visible) && id].filter(Boolean).join(' ');

  return (
    <span className="feedback-tooltip"
      onPointerMove={event => {
        if (disabled || event.pointerType === 'touch') return;
        const target = anchorOf(event.currentTarget);
        const anchor = target?.contains(event.target as Node) ? target : null;
        if (anchor === pointerAnchor.current) return;
        pointerAnchor.current = anchor;
        if (anchor && (!whenTruncated || isTruncated(anchor))) {
          setIntent(current => current?.anchor === anchor ? current : { anchor, source: 'hover' });
        } else setIntent(null);
      }}
      onPointerLeave={() => { pointerAnchor.current = null; setIntent(null); }}
      onPointerCancel={() => { pointerAnchor.current = null; setIntent(null); }}
      onFocus={event => {
        if (disabled || suppressFocus.current || !event.target.matches(':focus-visible')) return;
        const anchor = anchorOf(event.currentTarget);
        if (anchor && (!whenTruncated || isTruncated(anchor))) setIntent({ anchor, source: 'focus' });
      }}
      onBlur={event => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        if (event.relatedTarget instanceof Element &&
            event.relatedTarget.closest('dialog[open]') === event.currentTarget.closest('dialog[open]')) {
          suppressFocus.current = false;
        }
        setIntent(null);
      }}
      onClickCapture={() => { suppressFocus.current = true; setIntent(null); }}>
      {cloneElement(children, { 'aria-describedby': describedBy || undefined })}
      {host ? createPortal(
        <span ref={popup} id={id} role="tooltip" className="feedback-tooltip-popup" data-truncated={whenTruncated}
          popover={nestedLayer ? 'manual' : undefined}>
          <span className="feedback-tooltip-label">{description}</span>
        </span>, host
      ) : !whenTruncated && <span id={id} hidden>{description}</span>}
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
