import { useLayoutEffect, useRef, useState } from 'react'
import { navigate } from '../core/navigation'
import { useI18n } from '../core/preferences'
import { navSections } from './routes'
import type { Label, NavItem } from './routes'
import { ShellIcon, type ShellIconName } from './ShellIcon'
import { closeOnBackdrop, useDialog } from './useDialog'

export type ShellAction = 'theme' | 'language' | 'sidebar' | 'density' | 'focus' | 'shortcuts'

type ActionItem = {
  action: ShellAction
  icon: ShellIconName
  label: Label
  shortcut?: string
}

const actions: readonly ActionItem[] = [
  { action: 'theme', icon: 'sun', label: ['Toggle light or dark theme', '切换浅色或深色'] },
  { action: 'language', icon: 'language', label: ['Switch English or Chinese', '切换中英文'] },
  { action: 'sidebar', icon: 'sidebar', label: ['Toggle sidebar', '切换侧栏'], shortcut: '[' },
  { action: 'density', icon: 'density', label: ['Change interface density', '切换界面密度'] },
  { action: 'focus', icon: 'focus', label: ['Toggle focus mode', '切换聚焦模式'], shortcut: '⇧⌘\\' },
  { action: 'shortcuts', icon: 'keyboard', label: ['Keyboard shortcuts', '键盘快捷键'], shortcut: '?' },
]

type Item = NavItem | ActionItem
type Group = { title: Label; items: readonly Item[] }

const groups: readonly Group[] = [
  ...navSections.map(({ title, items }) => ({ title: title ?? ['Workspaces', '工作区'] as const, items })),
  { title: ['Appearance and navigation', '外观与导航'], items: actions },
]

function Highlight({ text, query }: { text: string; query: string }) {
  const index = query ? text.toLocaleLowerCase().indexOf(query) : -1
  return index < 0 ? <>{text}</> : <>{text.slice(0, index)}
    <mark>{text.slice(index, index + query.length)}</mark>{text.slice(index + query.length)}
  </>
}

export function CommandDialog({ open, onClose, onAction }: {
  open: boolean
  onClose: () => void
  onAction: (action: ShellAction) => void
}) {
  const { t } = useI18n()
  const dialog = useDialog(open)
  const search = useRef<HTMLInputElement>(null)
  const resultsPane = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [index, selectIndex] = useState(0)
  const normalized = query.trim().toLocaleLowerCase()
  const results = groups.map(({ title, items }) => ({
    title,
    items: items.filter(item =>
      [...item.label, ...title, 'href' in item ? item.href : item.action]
        .join(' ').toLocaleLowerCase().includes(normalized)),
  })).filter(group => group.items.length)
  const matches = results.flatMap(group => group.items)

  useLayoutEffect(() => {
    if (open) search.current?.focus()
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    resultsPane.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [open, normalized, index])

  function close(action?: ShellAction) {
    if (!dialog.current?.open) return
    dialog.current.close()
    setQuery('')
    selectIndex(0)
    onClose()
    if (action) onAction(action)
  }

  async function activate(item: Item) {
    if ('action' in item) close(item.action)
    else if (await navigate(item.href)) close()
  }

  return (
    <dialog ref={dialog} className="shell-commands" id="sh-commands" aria-labelledby="sh-commands-title"
      onClick={event => closeOnBackdrop(event, close)}
      onCancel={event => {
        event.preventDefault()
        close()
      }}
      onKeyDown={event => {
        if (!matches.length || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault()
          const direction = event.key === 'ArrowDown' ? 1 : -1
          selectIndex(current => Math.min(Math.max(0, current + direction), matches.length - 1))
        } else if (event.key === 'Enter' && event.target === search.current) {
          event.preventDefault()
          const item = matches[index]
          if (item) void activate(item)
        }
      }}>
      <div className="settings__head">
        <b id="sh-commands-title">{t('Go to page', '前往页面')}</b>
        <button className="btn btn--ghost btn--sm" type="button" aria-label={t('Close', '关闭')}
          onClick={() => close()}>×</button>
      </div>
      <div className="command-search">
        <ShellIcon name="search" />
        <input ref={search} type="search" value={query} aria-label={t('Search pages', '搜索页面')}
          placeholder={t('Search pages or commands', '搜索页面或命令')}
          onChange={event => {
            setQuery(event.target.value)
            selectIndex(0)
          }} />
      </div>
      <div ref={resultsPane} className="command-results">
        {results.length ? results.map(({ title, items }) => (
          <div key={title[0]} className="command-group">
            <p className="sh-section">{t(...title)}</p>
            <ul className="grid gap-1">
              {items.map(item => (
                <li key={'href' in item ? item.href : item.action}>
                  <button type="button" data-active={matches[index] === item} className="command-result"
                    onFocus={() => selectIndex(matches.indexOf(item))}
                    onClick={() => void activate(item)}>
                    <ShellIcon name={item.icon} />
                    <span><Highlight text={t(...item.label)} query={normalized} /></span>
                    {'shortcut' in item && item.shortcut && <kbd>{item.shortcut}</kbd>}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )) : <p className="field__hint p-3" role="status">{t('No matching pages.', '未找到匹配页面。')}</p>}
      </div>
      <div className="command-footer">
        <span><kbd>↑</kbd> <kbd>↓</kbd> {t('Select', '选择')}</span>
        <span><kbd>↵</kbd> {t('Open', '打开')}</span>
        <span><kbd>Esc</kbd> {t('Close', '关闭')}</span>
      </div>
    </dialog>
  )
}
