import { useEffect, type RefObject } from 'react';
import { pendingConfirmation } from './confirmation';

export function useSearchShortcut<T extends HTMLElement>(
  ref: RefObject<T | null>, enabled = true, onActivate?: () => void,
) {
  useEffect(() => {
    if (!enabled) return;

    function focusSearch(event: KeyboardEvent) {
      if (event.key !== '/' || event.repeat || event.defaultPrevented || event.isComposing
        || event.metaKey || event.ctrlKey || event.altKey || pendingConfirmation()
        || document.querySelector('dialog[open]')) return;
      if (event.composedPath().some(target => target instanceof HTMLElement && (
        target.isContentEditable || target.matches('input, textarea, select, [role="combobox"], [role="textbox"]')
      ))) return;

      const input = ref.current;
      if (input && !input.matches(':disabled') && input.getClientRects().length) {
        event.preventDefault();
        input.focus();
      } else if (onActivate) {
        event.preventDefault();
        onActivate();
      }
    }

    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, [ref, enabled, onActivate]);
}
