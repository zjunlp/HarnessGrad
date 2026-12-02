import { useLayoutEffect, useRef, useState } from 'react'
import { navigate } from '../core/navigation'
import { useI18n } from '../core/preferences'
import { commands } from './routes'
import type { NavItem } from './routes'
import { closeOnBackdrop, useDialog } from './useDialog'

export function CommandDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n()
  const dialog = useDialog(open)
  const search = useRef<HTMLInputElement>(null)
  const resultsPane = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [index, selectIndex] = useState(0)
  const normalized = query.trim().toLocaleLowerCase()
  const results = commands.filter(item => `${item.label.join(' ')} ${item.href}`.toLocaleLowerCase().includes(normalized))

  useLayoutEffect(() => {
    if (open) search.current?.focus()
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    resultsPane.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [open, normalized, index])

  function openPage(item: NavItem) {
    if (navigate(item.href)) dialog.current?.close()
  }

  return (
    <dialog ref={dialog} className="shell-commands" id="sh-commands" aria-labelledby="sh-commands-title"
      onClick={closeOnBackdrop}
      onClose={() => {
        setQuery('')
        selectIndex(0)
        onClose()
      }}
      onKeyDown={event => {
        if (!results.length || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault()
          const direction = event.key === 'ArrowDown' ? 1 : -1
          selectIndex(current => Math.min(Math.max(0, current + direction), results.length - 1))
        } else if (event.key === 'Enter' && event.target === search.current) {
          event.preventDefault()
          const item = results[index]
          if (item) openPage(item)
        }
      }}>
      <div className="settings__head">
        <b id="sh-commands-title">{t('Go to page', '前往页面')}</b>
        <button className="btn btn--ghost btn--sm" type="button" aria-label={t('Close', '关闭')}
          onClick={() => dialog.current?.close()}>×</button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-4">
        <input ref={search} className="input w-full shrink-0" type="search" value={query}
          aria-label={t('Search pages', '搜索页面')} placeholder={t('Search pages', '搜索页面')}
          onChange={event => {
            setQuery(event.target.value)
            selectIndex(0)
          }} />
        <div ref={resultsPane} className="min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]">
          {results.length ? (
            <ul className="grid gap-1">
              {results.map((item, position) => (
                <li key={item.href}>
                  <button type="button" data-active={position === index} className="command-result"
                    onClick={() => openPage(item)}>{t(...item.label)}</button>
                </li>
              ))}
            </ul>
          ) : <p className="field__hint" role="status">{t('No matching pages.', '未找到匹配页面。')}</p>}
        </div>
      </div>
    </dialog>
  )
}
