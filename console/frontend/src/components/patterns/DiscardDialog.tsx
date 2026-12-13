import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { pendingConfirmation, settleConfirmation, subscribeConfirmation } from '../../core/confirmation';
import { useI18n } from '../../core/preferences';
import { closeOnBackdrop, useDialog } from '../../shell/useDialog';

export default function DiscardDialog() {
  const { t } = useI18n();
  const request = useSyncExternalStore(subscribeConfirmation, pendingConfirmation);
  const dialog = useDialog(request !== null);
  const cancel = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (request) cancel.current?.focus({ preventScroll: true });
  }, [request]);

  // Release the pending request during the input event. The native close
  // event can arrive after another navigation has already opened a prompt.
  const stay = () => settleConfirmation(false, request);

  return (
    <dialog ref={dialog} className="dialog max-w-md" role="alertdialog"
      aria-labelledby="discard-heading" aria-describedby="discard-message"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={event => closeOnBackdrop(event, stay)}
      onCancel={event => {
        event.preventDefault();
        stay();
      }}
      onClose={event => { if (!event.currentTarget.open) stay(); }}>
      <form className="grid gap-4" method="dialog" onSubmit={(event) => {
        event.preventDefault();
        settleConfirmation(true, request);
      }}>
        <h2 id="discard-heading" className="text-lg font-semibold">{t('Confirm leaving', '确认离开')}</h2>
        <p id="discard-message" className="break-words text-sm">{request?.message}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button ref={cancel} className="btn" type="button" onClick={stay}>
            {t('Stay here', '留在此处')}
          </button>
          <button className="btn btn--primary" type="submit">{t('Leave', '离开')}</button>
        </div>
      </form>
    </dialog>
  );
}
