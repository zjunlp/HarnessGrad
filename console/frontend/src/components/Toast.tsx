import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../core/preferences';
import './feedback.css';

type ToastTone = 'info' | 'ok' | 'warn' | 'bad';
type ToastEntry = { id: number; message: string; tone: ToastTone };
type Notify = (message: string, tone?: ToastTone) => void;

const ToastContext = createContext<Notify | null>(null);
const visibleTime = 4500;

function ToastCard({ entry, dismiss }: { entry: ToastEntry; dismiss: (id: number) => void }) {
  const { t } = useI18n();
  const remaining = useRef(visibleTime);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;

  useEffect(() => {
    if (paused) return;
    const start = performance.now();
    const timeout = window.setTimeout(() => dismiss(entry.id), remaining.current);
    return () => {
      window.clearTimeout(timeout);
      remaining.current = Math.max(0, remaining.current - (performance.now() - start));
    };
  }, [dismiss, entry.id, paused]);

  return (
    <div className="feedback-toast" data-tone={entry.tone} data-paused={paused}
      onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}>
      <p>{entry.message}</p>
      <button type="button" className="feedback-icon-button" aria-label={t('Dismiss notification', '关闭通知')}
        onClick={() => dismiss(entry.id)}>
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true" focusable="false">
          <path d="m4.5 4.5 7 7m0-7-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<ToastEntry[]>([]);
  const nextId = useRef(0);
  const notify = useCallback<Notify>((message, tone = 'info') => {
    const entry = { id: nextId.current++, message, tone };
    setEntries(current => [...current.slice(-2), entry]);
  }, []);
  const dismiss = useCallback((id: number) => {
    setEntries(current => current.filter(entry => entry.id !== id));
  }, []);

  return (
    <ToastContext.Provider value={notify}>
      {children}
      <div className="feedback-toast-viewport" aria-live="polite" aria-relevant="additions">
        {entries.map(entry => <ToastCard key={entry.id} entry={entry} dismiss={dismiss} />)}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const notify = useContext(ToastContext);
  if (!notify) throw new Error('ToastProvider is required to show a notification');
  return notify;
}
