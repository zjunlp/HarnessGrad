import { useI18n } from '../core/preferences'
import { closeOnBackdrop, useDialog } from './useDialog'

export function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n()
  const dialog = useDialog(open)
  const shortcuts = [
    [t('Find a page or command', '搜索页面或命令'), 'Ctrl/⌘ K'],
    [t('Toggle sidebar', '切换侧栏'), '['],
    [t('Enter or exit focus mode', '进入或退出聚焦模式'), 'Ctrl/⌘ ⇧ \\'],
    [t('Exit focus mode', '退出聚焦模式'), 'Esc'],
    [t('Open keyboard shortcuts', '打开键盘快捷键'), '?'],
    [t('Move between rows in the runs table', '在实验列表中切换焦点行'), 'j / k'],
  ]
  function close() {
    dialog.current?.close()
    onClose()
  }

  return <dialog ref={dialog} id="sh-shortcuts" className="shell-shortcuts"
    aria-labelledby="sh-shortcuts-title" onClick={event => closeOnBackdrop(event, close)}
    onCancel={event => {
      event.preventDefault()
      close()
    }}>
    <div className="settings__head">
      <b id="sh-shortcuts-title">{t('Keyboard shortcuts', '键盘快捷键')}</b>
      <button type="button" className="btn btn--ghost btn--sm" autoFocus
        aria-label={t('Close', '关闭')} onClick={close}>×</button>
    </div>
    <dl>
      {shortcuts.map(([label, shortcut]) => <div key={shortcut}>
        <dt>{label}</dt>
        <dd><kbd>{shortcut}</kbd></dd>
      </div>)}
    </dl>
  </dialog>
}
