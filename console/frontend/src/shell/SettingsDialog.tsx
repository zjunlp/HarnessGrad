import { useEffect, useRef, useState } from 'react'
import { ToastProvider } from '../components/primitives/Toast'
import { usePreferences } from '../core/preferences'
import CustomizationSettingsDialog from '../pages/customization/CustomizationSettingsDialog'
import GeneralSettings from './GeneralSettings'
import ModelSettings from './ModelSettings'
import { closeOnBackdrop, useDialog } from './useDialog'

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, storageUnavailable } = usePreferences()
  const [section, setSection] = useState<'general' | 'models'>('general')
  const [customizationOpen, setCustomizationOpen] = useState(false)
  const customizationButton = useRef<HTMLButtonElement>(null)
  // Keep assistant drafts mounted while the customization dialog is in front.
  const dialog = useDialog(open && !customizationOpen)
  const [visitedModels, setVisitedModels] = useState(false)
  useEffect(() => {
    if (section === 'models') setVisitedModels(true)
  }, [section])

  function close() {
    dialog.current?.close()
    onClose()
  }
  return <>
    <dialog className="settings" id="sh-set" ref={dialog} aria-labelledby="sh-set-title"
      onClick={event => closeOnBackdrop(event, close)}
      onCancel={event => {
        event.preventDefault()
        close()
      }}>
      <div className="shell-dialog-head">
        <b id="sh-set-title">{t('Settings', '设置')}</b>
        <button className="btn btn--ghost btn--sm" type="button" id="sh-set-close" autoFocus
          aria-label={t('Close', '关闭')} onClick={close}>×</button>
      </div>
      <ToastProvider>
      <div className="settings__body">
        <nav className="settings__nav" id="sh-set-nav" aria-label={t('Settings sections', '设置分区')}>
          <button type="button" data-section="general" aria-current={section === 'general' ? 'page' : undefined}
            onClick={() => setSection('general')}>{t('General', '通用设置')}</button>
          <button type="button" ref={customizationButton} id="sh-set-customization" aria-haspopup="dialog"
            className="flex items-center justify-between gap-0.5" onClick={() => setCustomizationOpen(true)}>
            {t('Customize Harness', '定制 Harness')}
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor"
              strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"><path d="m6 3 5 5-5 5" /></svg>
          </button>
          <button type="button" data-section="models" aria-current={section === 'models' ? 'page' : undefined}
            onClick={() => setSection('models')}>{t('Editing assistant', '编辑助手')}</button>
        </nav>
        <div className="settings__pane" id="sh-set-pane">
          <div className="settings__panel" hidden={section !== 'general'}>{open && <GeneralSettings />}</div>
          {(visitedModels || section === 'models') && <div className="settings__panel" hidden={section !== 'models'}>
            <ModelSettings open={open} visible={open && !customizationOpen && section === 'models'} />
          </div>}
        </div>
      </div>
      {open && storageUnavailable && <p role="status" className="sh-storage-warning" id="hg-storage-warning">
        {t('Browser storage is unavailable, so changes apply only in this tab', '浏览器存储不可用，更改仅在当前标签页有效')}
      </p>}
      </ToastProvider>
    </dialog>
    {open && customizationOpen && <CustomizationSettingsDialog onClose={() => {
      setCustomizationOpen(false)
      requestAnimationFrame(() => customizationButton.current?.focus({ preventScroll: true }))
    }} />}
  </>
}
