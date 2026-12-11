import { useEffect, useState } from 'react'
import { ToastProvider } from '../components/primitives/Toast'
import { usePreferences } from '../core/preferences'
import GeneralSettings from './GeneralSettings'
import ModelSettings from './ModelSettings'
import NetworkSettings from './NetworkSettings'
import type { SettingsView } from './settingsNavigation'
import { closeOnBackdrop, useDialog } from './useDialog'

export function SettingsDialog({ open, view, onNavigate, onClose }: {
  open: boolean
  view: SettingsView
  onNavigate: (view: SettingsView) => void
  onClose: () => void
}) {
  const { t, storageUnavailable } = usePreferences()
  const dialog = useDialog(open)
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
  return (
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
          <button type="button" data-section="models" aria-current={section === 'models' ? 'page' : undefined}
            onClick={() => selectSection('models')}>{t('Models', '模型')}</button>
          <button type="button" data-section="network" aria-current={section === 'network' ? 'page' : undefined}
            onClick={() => selectSection('network')}>{t('Network', '网络')}</button>
        </nav>
        <div className="settings__pane" id="sh-set-pane">
          <div className="settings__panel" hidden={section !== 'general'}>{open && <GeneralSettings />}</div>
          {(visitedModels || section === 'models') && <div className="settings__panel" hidden={section !== 'models'}>
            <ModelSettings open={open} visible={open && section === 'models'} view={view} onNavigate={onNavigate} />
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
  )
}
