import type { ConsolePage } from '../core/navigation'
import { useI18n } from '../core/preferences'
import type { Label } from './routes'
import { closeOnBackdrop, useDialog } from './useDialog'

type Shortcut = readonly [label: Label, keys: string]

const globalShortcuts: readonly Shortcut[] = [
  [['Find a page or command', '搜索页面或命令'], 'Ctrl/⌘ K'],
  [['Toggle sidebar', '切换侧栏'], '['],
  [['Enter or exit focus mode', '进入或退出聚焦模式'], 'Ctrl/⌘ ⇧ \\'],
  [['Exit focus mode', '退出聚焦模式'], 'Esc'],
  [['Open keyboard shortcuts', '打开键盘快捷键'], '?'],
]

const focusSearch: Shortcut = [['Focus search', '聚焦搜索框'], '/']
const pageShortcuts: Partial<Record<ConsolePage, readonly Shortcut[]>> = {
  evidence: [focusSearch],
  runs: [focusSearch, [['Move between rows in the runs table', '在实验列表中切换焦点行'], 'j / k']],
  plugins: [focusSearch],
  standalone: [focusSearch],
  trace: [focusSearch],
  version: [focusSearch],
  harness: [
    [['Save the current file in the editor', '在编辑器中保存当前文件'], 'Ctrl/⌘ S'],
    [['Search the current file in the editor', '在编辑器中搜索当前文件'], 'Ctrl/⌘ F'],
  ],
}

function ShortcutGroup({ title, shortcuts }: { title: string; shortcuts: readonly Shortcut[] }) {
  const { t } = useI18n()
  return <section>
    <h2>{title}</h2>
    {shortcuts.length ? <dl>
      {shortcuts.map(([label, keys]) => <div key={keys}>
        <dt>{t(...label)}</dt>
        <dd><kbd>{keys}</kbd></dd>
      </div>)}
    </dl> : <p className="field__hint">{t('No additional shortcuts on this page.', '当前页没有额外的快捷键。')}</p>}
  </section>
}

export function ShortcutsDialog({ open, onClose, page }: { open: boolean; onClose: () => void; page: ConsolePage }) {
  const { t } = useI18n()
  const dialog = useDialog(open)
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
    <div className="shell-dialog-head">
      <b id="sh-shortcuts-title">{t('Keyboard shortcuts', '键盘快捷键')}</b>
      <button type="button" className="btn btn--ghost btn--sm" autoFocus
        aria-label={t('Close', '关闭')} onClick={close}>×</button>
    </div>
    <div className="shortcuts__groups">
      <ShortcutGroup title={t('Global shortcuts', '全局快捷键')} shortcuts={globalShortcuts} />
      <ShortcutGroup title={t('Current page shortcuts', '当前页快捷键')} shortcuts={pageShortcuts[page] ?? []} />
    </div>
  </dialog>
}
