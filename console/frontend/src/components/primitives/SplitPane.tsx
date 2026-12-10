import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, Ref } from 'react';
import './split-pane.css';

export function clampPaneSize(size: number, min: number, max: number) {
  return Math.round(Math.max(min, Math.min(max, size)));
}

export function usePaneWorkspace<T extends HTMLElement>() {
  const workspace = useRef<T>(null);
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const element = workspace.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      setDimensions(previous => previous.width === width && previous.height === height
        ? previous : { width, height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);

  return { workspace, ...dimensions };
}

export function usePaneSize(storageKey: string, defaultSize: number, min: number, max: number) {
  const [preferred, setPreferred] = useState<number | null>(() => {
    try {
      const stored = window.localStorage.getItem(storageKey);
      const size = stored === null ? NaN : Number(stored);
      return Number.isFinite(size) && size > 0 ? size : null;
    } catch {
      return null;
    }
  });
  const [preview, setPreview] = useState<number | null>(null);

  function resize(next: number, persist = true) {
    const size = clampPaneSize(next, min, max);
    if (!persist) {
      setPreview(size);
      return;
    }
    setPreview(null);
    setPreferred(size);
    try {
      window.localStorage.setItem(storageKey, String(size));
    } catch {
      // The current page can still resize panes when storage is unavailable.
    }
  }

  function reset() {
    setPreview(null);
    setPreferred(null);
    try {
      window.localStorage.removeItem(storageKey);
    } catch {
      // Resetting the visible layout does not require storage.
    }
  }

  return { size: clampPaneSize(preview ?? preferred ?? defaultSize, min, max), min, max,
    onResize: resize, onReset: reset, onCancel: () => setPreview(null) };
}

interface SplitPaneHandleProps {
  direction: 'horizontal' | 'vertical';
  label: string;
  controls: string;
  size: number;
  min: number;
  max: number;
  onResize: (size: number, persist?: boolean) => void;
  onReset: () => void;
  onCancel?: () => void;
  reverse?: boolean;
  ref?: Ref<HTMLDivElement>;
  id?: string;
  className?: string;
  hidden?: boolean;
}

export function SplitPaneHandle({ direction, label, controls, size, min, max, onResize, onReset, onCancel,
  reverse = false, ref, id, className = '', hidden }: SplitPaneHandleProps) {
  const drag = useRef<{ pointer: number; position: number; initial: number; latest: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const horizontal = direction === 'horizontal';
  const positionOf = (event: PointerEvent<HTMLDivElement>) => horizontal ? event.clientX : event.clientY;
  const signedDelta = (delta: number) => reverse ? -delta : delta;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const previous = horizontal ? 'ArrowLeft' : 'ArrowUp';
    const next = horizontal ? 'ArrowRight' : 'ArrowDown';
    const target = event.key === previous ? size + signedDelta(-16) : event.key === next
      ? size + signedDelta(16) : event.key === 'Home' ? min : event.key === 'End' ? max : null;
    if (target === null) return;
    event.preventDefault();
    onResize(clampPaneSize(target, min, max));
  }

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, position: positionOf(event), initial: size, latest: size };
    setDragging(true);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!active || event.pointerId !== active.pointer) return;
    active.latest = clampPaneSize(active.initial + signedDelta(positionOf(event) - active.position), min, max);
    onResize(active.latest, false);
  }

  function finish(event: PointerEvent<HTMLDivElement>, cancelled = false) {
    const active = drag.current;
    if (!active || event.pointerId !== active.pointer) return;
    drag.current = null;
    setDragging(false);
    if (!cancelled && active.latest !== active.initial) onResize(active.latest);
    else if (onCancel) onCancel();
    else if (cancelled) onResize(active.initial, false);
  }

  return <div ref={ref} id={id} className={`split-pane-handle ${className}`} hidden={hidden}
    role="separator" tabIndex={0} aria-label={label} aria-controls={controls}
    aria-orientation={horizontal ? 'vertical' : 'horizontal'}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={size} aria-valuetext={`${size} px`}
    data-dragging={dragging}
    onDoubleClick={onReset} onKeyDown={onKeyDown}
    onPointerDown={begin} onPointerMove={move}
    onPointerUp={event => finish(event)} onPointerCancel={event => finish(event, true)}
    onLostPointerCapture={event => finish(event, true)} />;
}
