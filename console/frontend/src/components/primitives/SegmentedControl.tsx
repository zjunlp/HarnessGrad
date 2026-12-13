import { useLayoutEffect, useRef, type ReactNode } from 'react';
import './segmented-control.css';

export default function SegmentedControl({ label, selection, children, id, className = '' }: {
  label: string;
  selection: string;
  children: ReactNode;
  id?: string;
  className?: string;
}) {
  const track = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const group = track.current;
    const marker = indicator.current;
    const active = group?.querySelector<HTMLButtonElement>(':scope > button[aria-pressed="true"]');
    if (!group || !marker || !active) return;

    const position = () => {
      const { offsetWidth, offsetHeight, offsetLeft, offsetTop } = active;
      marker.style.width = offsetWidth + 'px';
      marker.style.height = offsetHeight + 'px';
      marker.style.transform = `translate(${offsetLeft}px, ${offsetTop}px)`;
    };

    position();
    const observer = new ResizeObserver(position);
    observer.observe(group);
    group.querySelectorAll(':scope > button').forEach(button => observer.observe(button));
    return () => observer.disconnect();
  }, [selection]);

  return <div ref={track} id={id} className={`segmented-control ${className}`} role="group" aria-label={label}>
    <span ref={indicator} className="segmented-indicator" aria-hidden="true" />
    {children}
  </div>;
}
