import { useLayoutEffect, useRef, useState } from 'react'
import { navigate } from '../core/navigation'
import { useI18n } from '../core/preferences'
import type { Label, NavItem, NavSection } from './routes'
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

function Highlight({ text, query }: { text: string; query: string }) {
  const index = query ? text.toLocaleLowerCase().indexOf(query) : -1
  return index < 0 ? <>{text}</> : <>{text.slice(0, index)}
    <mark>{text.slice(index, index + query.length)}</mark>{text.slice(index + query.length)}
  </>
}

export function CommandDialog({ sections, open, onClose, onAction }: {
  sections: readonly NavSection[]
  open: boolean
  onClose: () => void
  onAction: (action: ShellAction) => void
}) {
  const { t } = useI18n()
  const dialog = useDialog(open)
  const search = useRef<HTMLInputElement>(null)
  const resultsPane = useRef<HTMLDivElement>(null)
  const lastPointer = useRef<{ x: number; y: number } | null>(null)
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState({ index: 0, pointer: false })
  const groups: readonly Group[] = [
    ...sections.map(({ title, items }) => ({ title: title ?? ['Workspaces', '工作区'] as const, items })),
    { title: ['Appearance and navigation', '外观与导航'], items: actions },
  ]
  const normalized = query.trim().toLocaleLowerCase()
  const results = groups.map(({ title, items }) => ({
    title,
    items: items.filter(item =>
      [...item.label, ...title, 'href' in item ? item.href : item.action]
        .join(' ').toLocaleLowerCase().includes(normalized)),
  })).filter(group => group.items.length)
  const matches = results.flatMap(group => group.items)
  const index = selection.index < matches.length ? selection.index : 0

  useLayoutEffect(() => {
    if (open) search.current?.focus()
  }, [open])

  useLayoutEffect(() => {
    if (!open || selection.pointer) return
    resultsPane.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [open, normalized, selection])

  function selectIndex(index: number, pointer = false) {
    setSelection(previous => previous.index === index && previous.pointer === pointer ? previous : { index, pointer })
  }

  function close(action?: ShellAction) {
    if (!dialog.current?.open) return
    dialog.current.close()
    lastPointer.current = null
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
      onPointerMove={event => {
        if (event.pointerType === 'touch') return
        const { clientX: x, clientY: y } = event
        if (lastPointer.current?.x === x && lastPointer.current.y === y) return
        lastPointer.current = { x, y }
        const result = event.target instanceof Element && event.target.closest<HTMLButtonElement>('[data-command-index]')
        if (!result) return
        const focused = document.activeElement
        if (focused !== result && focused?.matches('[data-command-index]') && resultsPane.current?.contains(focused)) {
          result.focus({ preventScroll: true })
        }
        selectIndex(Number(result.dataset.commandIndex), true)
      }}
      onKeyDown={event => {
        if (!matches.length || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            event.nativeEvent.isComposing) return
        const focusedResult = event.target instanceof Element && event.target.closest('.command-result')
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault()
          const direction = event.key === 'ArrowDown' ? 1 : -1
          const next = Math.min(Math.max(0, index + direction), matches.length - 1)
          selectIndex(next)
          if (focusedResult) resultsPane.current?.querySelector<HTMLElement>(`[data-command-index="${next}"]`)
            ?.focus({ preventScroll: true })
        } else if ((event.key === 'Enter' && (event.target === search.current || focusedResult)) ||
                   (event.key === ' ' && focusedResult)) {
          event.preventDefault()
          const item = matches[index]
          if (item) void activate(item)
        }
      }}>
      <span className="sr-only" id="sh-commands-title">{t('Search pages and commands', '搜索页面和命令')}</span>
      <div className="command-search">
        <ShellIcon name="search" />
        <button className="btn btn--ghost btn--sm command-close" type="button" aria-label={t('Close', '关闭')}
          onClick={() => close()}>×</button>
        <input ref={search} type="search" value={query} aria-label={t('Search pages or commands', '搜索页面或命令')}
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
                    data-command-index={matches.indexOf(item)}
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
        )) : <p className="field__hint p-3" role="status">{t('No matching pages or commands.', '未找到匹配的页面或命令。')}</p>}
      </div>
      <div className="command-footer">
        <span><kbd>↑</kbd> <kbd>↓</kbd> {t('Select', '选择')}</span>
        <span><kbd>↵</kbd> {t('Open', '打开')}</span>
        <span><kbd>Esc</kbd> {t('Close', '关闭')}</span>
      </div>
    </dialog>
  )
}
