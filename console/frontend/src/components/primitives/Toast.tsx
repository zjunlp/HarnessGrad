import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { prefersReducedMotion } from '../../core/motion';
import { useI18n } from '../../core/preferences';
import './feedback.css';

type ToastTone = 'info' | 'ok' | 'warn' | 'bad';
type ToastEntry = { id: number; message: string; tone: ToastTone; leaving?: boolean };
type Notify = (message: string, tone?: ToastTone) => void;

const ToastContext = createContext<Notify | null>(null);
const visibleTime = 4500;

function ToastCard({ entry, dismiss, remove }: {
  entry: ToastEntry;
  dismiss: (id: number) => void;
  remove: (id: number) => void;
}) {
  const { t } = useI18n();
  const slot = useRef<HTMLDivElement>(null);
  const remaining = useRef(visibleTime);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;

  useEffect(() => {
    if (paused || entry.leaving) return;
    const start = performance.now();
    const timeout = window.setTimeout(() => dismiss(entry.id), remaining.current);
    return () => {
      window.clearTimeout(timeout);
      remaining.current = Math.max(0, remaining.current - (performance.now() - start));
    };
  }, [dismiss, entry.id, entry.leaving, paused]);

  useLayoutEffect(() => {
    if (!entry.leaving) return;
    let mounted = true;
    // CSS owns the duration. A disabled or cancelled transition settles immediately.
    const animations = slot.current?.getAnimations?.() ?? [];
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (mounted) remove(entry.id);
    });
    return () => { mounted = false; };
  }, [entry.id, entry.leaving, remove]);

  return (
    <div ref={slot} className="feedback-toast-slot" data-leaving={entry.leaving} inert={entry.leaving}>
      <div className="feedback-toast-frame">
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
      </div>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<ToastEntry[]>([]);
  const nextId = useRef(0);
  const notify = useCallback<Notify>((message, tone = 'info') => {
    const entry = { id: nextId.current++, message, tone };
    const animate = !prefersReducedMotion();
    setEntries(current => {
      const oldest = current.filter(item => !item.leaving).at(-3);
      if (!oldest) return [...current, entry];
      const retained = animate
        ? current.map(item => item.id === oldest.id ? { ...item, leaving: true } : item)
        : current.filter(item => item.id !== oldest.id);
      return [...retained, entry];
    });
  }, []);
  const remove = useCallback((id: number) => {
    setEntries(current => current.filter(entry => entry.id !== id));
  }, []);
  const dismiss = useCallback((id: number) => {
    if (prefersReducedMotion()) remove(id);
    else setEntries(current => current.map(entry => entry.id === id ? { ...entry, leaving: true } : entry));
  }, [remove]);

  return (
    <ToastContext.Provider value={notify}>
      {children}
      <div className="feedback-toast-viewport" aria-live="polite" aria-relevant="additions">
        {entries.map(entry => <ToastCard key={entry.id} entry={entry} dismiss={dismiss} remove={remove} />)}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const notify = useContext(ToastContext);
  if (!notify) throw new Error('ToastProvider is required to show a notification');
  return notify;
}
