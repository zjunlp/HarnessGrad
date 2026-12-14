import { useEffect, useRef, useState } from 'react'
import { ToastProvider } from '../components/primitives/Toast'
import { usePreferences } from '../core/preferences'
import PreviewSettingsDialog from '../pages/preview/PreviewSettingsDialog'
import GeneralSettings from './GeneralSettings'
import ModelSettings from './ModelSettings'
import NetworkSettings from './NetworkSettings'
import type { SettingsView } from './settingsNavigation'
import { closeOnBackdrop, useDialog } from './useDialog'

export function SettingsDialog({ open, view, quickCustomization, onNavigate, onClose }: {
  open: boolean
  view: SettingsView
  quickCustomization: boolean
  onNavigate: (view: SettingsView) => void
  onClose: () => void
}) {
  const { t, storageUnavailable } = usePreferences()
  const [quickOpen, setQuickOpen] = useState(false)
  const quickButton = useRef<HTMLButtonElement>(null)
  // Keep existing editors mounted while the independent dialog is in front.
  const dialog = useDialog(open && !quickOpen)
  const { section } = view
  const [visitedModels, setVisitedModels] = useState(false)
  const [visitedNetwork, setVisitedNetwork] = useState(false)
  useEffect(() => {
    if (section === 'models') setVisitedModels(true)
    if (section === 'network') setVisitedNetwork(true)
  }, [section])
  function selectSection(next: SettingsView['section']) {
    onNavigate({ ...view, section: next, modelTarget: undefined })
  }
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
            onClick={() => selectSection('general')}>{t('General', '通用设置')}</button>
          {quickCustomization && <button type="button" ref={quickButton} id="sh-set-quick" aria-haspopup="dialog"
            className="flex items-center justify-between gap-0.5" onClick={() => setQuickOpen(true)}>
            {t('Quick customization', '快速定制')}
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor"
              strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"><path d="m6 3 5 5-5 5" /></svg>
          </button>}
          <button type="button" data-section="models" aria-current={section === 'models' ? 'page' : undefined}
            onClick={() => selectSection('models')}>{t('Models', '模型')}</button>
          <button type="button" data-section="network" aria-current={section === 'network' ? 'page' : undefined}
            onClick={() => selectSection('network')}>
            {quickCustomization ? t('Legacy network', '旧版网络') : t('Network', '网络')}
          </button>
        </nav>
        <div className="settings__pane" id="sh-set-pane">
          <div className="settings__panel" hidden={section !== 'general'}>{open && <GeneralSettings />}</div>
          {(visitedModels || section === 'models') && <div className="settings__panel" hidden={section !== 'models'}>
            <ModelSettings open={open} visible={open && !quickOpen && section === 'models'} view={view}
              quickCustomization={quickCustomization} onNavigate={onNavigate} />
          </div>}
          {(visitedNetwork || section === 'network') && <div className="settings__panel" hidden={section !== 'network'}>
            {open && <NetworkSettings />}
          </div>}
        </div>
      </div>
      {open && storageUnavailable && <p role="status" className="sh-storage-warning" id="hg-storage-warning">
        {t('Browser storage is unavailable, so changes apply only in this tab', '浏览器存储不可用，更改仅在当前标签页有效')}
      </p>}
      </ToastProvider>
    </dialog>
    {open && quickOpen && <PreviewSettingsDialog onClose={() => {
      setQuickOpen(false)
      requestAnimationFrame(() => quickButton.current?.focus({ preventScroll: true }))
    }} />}
  </>
}
