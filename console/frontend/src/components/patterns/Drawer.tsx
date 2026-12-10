import type { Key, KeyboardEventHandler, ReactNode } from 'react';
import { closeOnBackdrop, useDialog } from '../../shell/useDialog';
import './drawer.css';

function preferCloseOnOpen(button: HTMLButtonElement | null) {
  if (button) button.autofocus = true;
}

export function Drawer({ open, onClose, id, labelledBy, header, headerActions, closeLabel, onKeyDown, bodyKey, children }: {
  open: boolean;
  onClose: () => void;
  id?: string;
  labelledBy: string;
  header: ReactNode;
  headerActions?: ReactNode;
  closeLabel: string;
  onKeyDown?: KeyboardEventHandler<HTMLDialogElement>;
  bodyKey?: Key;
  children: ReactNode;
}) {
  const dialog = useDialog(open);
  return <dialog ref={dialog} id={id} className="dialog drawer" aria-labelledby={labelledBy}
    onKeyDown={onKeyDown} onClick={event => closeOnBackdrop(event, onClose)} onCancel={event => {
      event.preventDefault();
      onClose();
    }}>
    <header className="drawer__header">
      <div className="drawer__heading">{header}</div>
      {headerActions}
      <button ref={headerActions ? preferCloseOnOpen : undefined}
        type="button" className="btn btn--ghost size-8 shrink-0 min-h-0 p-0 text-lg"
        aria-label={closeLabel} onClick={onClose}>×</button>
    </header>
    <div key={bodyKey} className="drawer__body">{children}</div>
  </dialog>;
}
