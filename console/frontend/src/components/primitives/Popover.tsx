import { useCallback, useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { trackDropdown } from './dropdown-position';
import './popover.css';

interface PopoverProps {
  id?: string;
  anchorId?: string;
  anchorValue?: string;
  anchorLabel?: string;
  containerId?: string;
  containerClassName?: string;
  anchorClassName?: string;
  panelClassName?: string;
  label: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialFocus?: RefObject<HTMLElement | null>;
  width: number;
  maxHeight?: number;
  align?: 'start' | 'end';
  children: (close: () => void) => ReactNode;
}

const nativePopover = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';

export default function Popover({
  id, anchorId, anchorValue, anchorLabel, containerId, containerClassName, anchorClassName = 'btn', panelClassName = '',
  label, open, onOpenChange, initialFocus, width, maxHeight = 480, align = 'start', children,
}: PopoverProps) {
  const generatedId = useId();
  const panelId = id ?? generatedId;
  const triggerId = anchorId ?? panelId + '-trigger';
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const close = useCallback(() => {
    trigger.current?.focus({ preventScroll: true });
    onOpenChange(false);
  }, [onOpenChange]);

  useLayoutEffect(() => {
    const anchor = trigger.current;
    const popup = panel.current;
    if (!anchor || !popup) return;
    if (!open) {
      if (nativePopover && popup.matches(':popover-open')) popup.hidePopover();
      return;
    }
    if (nativePopover && !popup.matches(':popover-open')) popup.showPopover();
    const stopTracking = trackDropdown(anchor, popup, { width, maxHeight, align });
    initialFocus?.current?.focus({ preventScroll: true });

    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node) || anchor.contains(target) || popup.contains(target)) return;
      // A confirmation dialog opened from the popup keeps that selection available until it closes.
      if (target instanceof Element && target.closest('dialog[open]')) return;
      onOpenChange(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      stopTracking();
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
    };
  }, [open, onOpenChange, initialFocus, width, maxHeight, align]);

  function escape(event: KeyboardEvent) {
    if (open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }

  const popup = <div id={panelId} ref={panel} className={'console-popover ' + panelClassName}
    role="region" aria-labelledby={triggerId} onKeyDown={escape} inert={!open}
    popover={nativePopover ? 'manual' : undefined} hidden={!nativePopover && !open}>
    {children(close)}
  </div>;
  return <div id={containerId} className={containerClassName}>
    <button id={triggerId} ref={trigger} type="button" value={anchorValue} aria-label={anchorLabel} className={anchorClassName}
      aria-expanded={open} aria-controls={panelId} onKeyDown={escape}
      popoverTarget={nativePopover ? panelId : undefined} onClick={event => {
        event.preventDefault();
        if (open) close();
        else onOpenChange(true);
      }}>
      {label}
    </button>
    {nativePopover ? popup : createPortal(popup, document.body)}
  </div>;
}
