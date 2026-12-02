import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PointerEvent, ReactNode } from 'react'
import { getJson } from '../core/http'
import { navigate, useConsoleLocation } from '../core/navigation'
import { sidebarWidth, useI18n, usePreferences } from '../core/preferences'
import { RunsSidebarStatus } from '../pages/runs/RunsSidebarStatus'
import type { RunsHealth } from '../pages/runs/RunsSidebarStatus'
import { CommandDialog } from './CommandDialog'
import { SettingsDialog } from './SettingsDialog'
import { activeHref, currentMode, modeOptions, modes } from './routes'
import './shell.css'

interface Health extends RunsHealth {
  platform_content_sha?: string
  runs_count?: number
}

function useHealth() {
  const [health, setHealth] = useState<Health | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => {
    let active: AbortController | null = null
    const refresh = () => {
      if (active) return
      const controller = new AbortController()
      active = controller
      void getJson<Health>('/api/health', { signal: controller.signal }).then(value => {
        if (controller.signal.aborted) return
        setHealth(value)
        setUnavailable(false)
      }).catch(() => {
        if (!controller.signal.aborted) setUnavailable(true)
      }).finally(() => {
        if (active === controller) active = null
      })
    }
    const start = window.setTimeout(refresh, 0)
    const poll = window.setInterval(refresh, 15_000)
    return () => {
      window.clearTimeout(start)
      window.clearInterval(poll)
      active?.abort()
    }
  }, [])
  return { health, unavailable }
}

function Gear() {
  return (
    <svg aria-hidden="true" focusable="false" width="18" height="18" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
      <path d="M10 2h4l.7 2.8 1.6.9 2.8-.8 2 3.5-2.1 2v3.2l2.1 2-2 3.5-2.8-.8-1.6.9L14 22h-4l-.7-2.8-1.6-.9-2.8.8-2-3.5 2.1-2v-3.2l-2.1-2 2-3.5 2.8.8 1.6-.9Z" />
      <circle cx="12" cy="12" r="3.2" />
    </svg>
  )
}

export default function Shell({ children }: { children: ReactNode }) {
  const url = useConsoleLocation()
  const mode = currentMode(url)
  const active = activeHref(url)
  const { language, t } = useI18n()
  const { collapsed, setCollapsed, width, setWidth, storageUnavailable } = usePreferences()
  const { health, unavailable } = useHealth()
  const [modal, setModal] = useState<'settings' | 'commands' | null>(null)
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ id: number; x: number; width: number; next: number } | null>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const sidebar = useRef<HTMLElement>(null)
  const separator = useRef<HTMLDivElement>(null)
  const main = useRef<HTMLElement>(null)
  const modalOrigin = useRef<HTMLElement | null>(null)

  const toggleLabel = collapsed ? t('Open sidebar', '展开侧栏') : t('Close sidebar', '收起侧栏')
  const settingsLabel = t('Settings', '设置')
  const commandsLabel = t('Go to page', '前往页面')
  const healthState = unavailable ? 'bad' : health ? 'ok' : 'loading'
  const shortRevision = typeof health?.platform_content_sha === 'string' ? health.platform_content_sha.slice(0, 8) : ''
  const count = typeof health?.runs_count === 'number' ? new Intl.NumberFormat(language).format(health.runs_count) : '—'

  useLayoutEffect(() => {
    if (main.current) main.current.scrollTop = 0
  }, [active])

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key.toLowerCase() !== 'k' || (!event.metaKey && !event.ctrlKey)
        || event.altKey || event.shiftKey || modal !== null) return
      event.preventDefault()
      modalOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setModal('commands')
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [modal])

  function openModal(next: 'settings' | 'commands', origin: HTMLElement) {
    modalOrigin.current = origin
    setModal(next)
  }

  function closeModal() {
    const origin = modalOrigin.current
    modalOrigin.current = null
    setModal(null)
    if (origin?.isConnected) origin.focus({ preventScroll: true })
  }

  function toggleSidebar() {
    const focused = document.activeElement
    if (!collapsed && (focused === separator.current || (focused && sidebar.current?.contains(focused)))) {
      toggle.current?.focus({ preventScroll: true })
    }
    setCollapsed(!collapsed)
  }

  function updateDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (!start || event.pointerId !== start.id) return
    start.next = start.width + event.clientX - start.x
    setWidth(start.next, false)
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (!start || start.id !== event.pointerId) return
    drag.current = null
    setDragging(false)
    setWidth(start.next)
  }

  return (
    <div className="console-shell" data-mode={mode} data-sidebar={collapsed ? 'collapsed' : 'expanded'}>
      <header className="sh-bar">
        <div className="sh-sidebar-header">
          <a className="sh-logo" href="/#/runs"><b aria-hidden="true">HG</b><span>HarnessGrad</span></a>
          <button ref={toggle} className="sidebar-toggle" id="sidebar-toggle" aria-label={toggleLabel} title={toggleLabel}
            type="button" aria-controls="sidebar" aria-expanded={!collapsed} onClick={toggleSidebar}>
            <span aria-hidden="true" />
          </button>
        </div>
        <div className="sh-modes" role="group" aria-label={t('Work mode', '工作模式')}>
          {modeOptions.map(option => (
            <button key={option} type="button" className="sh-mode" data-mode={option} aria-pressed={mode === option}
              onClick={() => { if (mode !== option) navigate(modes[option].href) }}>
              {t(...modes[option].label)}
            </button>
          ))}
        </div>
        <span className="sh-spacer" />
        <span className="sh-env" id="sh-env" data-state={healthState} title={t('Console API', '控制台 API')}>
          <i aria-hidden="true" />
          <span>{unavailable ? t('API unreachable', 'API 不可达') : health
            ? [t('Platform', '平台'), shortRevision, '·', t(`${count} runs`, `${count} 次运行`)].filter(Boolean).join(' ')
            : '…'}</span>
        </span>
        <button className="btn btn--sm sh-icon" id="shell-open-commands" type="button" aria-haspopup="dialog"
          aria-label={commandsLabel} title={`${commandsLabel} (Ctrl/⌘ K)`}
          onClick={event => openModal('commands', event.currentTarget)}>
          <svg aria-hidden="true" width="17" height="17" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8">
            <circle cx="10.5" cy="10.5" r="5.5" /><path d="m15 15 4 4" strokeLinecap="round" />
          </svg>
        </button>
        <button className="btn btn--sm sh-icon" type="button" id="shell-open-settings" aria-haspopup="dialog"
          aria-label={settingsLabel} title={settingsLabel} onClick={event => openModal('settings', event.currentTarget)}>
          <Gear />
        </button>
      </header>
      <div className="app">
        <aside ref={sidebar} className="side" id="sidebar" hidden={collapsed}>
          <nav className="nav" aria-label={t('Console navigation', '控制台导航')}>
            {modes[mode].sections.map(section => (
              <Fragment key={section.title[0]}>
                <div className="sh-section">{t(...section.title)}</div>
                {section.items.map(item => (
                  <a className="nav-item" href={item.href} key={item.href}
                    aria-current={active === item.href ? 'page' : undefined}>
                    {t(...item.label)}
                  </a>
                ))}
              </Fragment>
            ))}
          </nav>
          {mode === 'harness' && <RunsSidebarStatus health={health} unavailable={unavailable} />}
          <div className="side-foot">
            <a className="side-link" href="https://zjunlp.github.io/HarnessGrad/" target="_blank" rel="noreferrer">
              {t('Public results ↗', '公开结果站 ↗')}
            </a>
            <a className="side-link" href="https://huggingface.co/datasets/Xubqpanda/HarnessGrad" target="_blank" rel="noreferrer">
              {t('Datasets ↗', '数据集 ↗')}
            </a>
            {mode === 'harness' && (
              <a className="side-link" href="https://huggingface.co/datasets/Xubqpanda/HarnessGrad/tree/dffe13f4e2eb585cb521039fe72d841da77d81e5/Experiments/ScienceWorld"
                target="_blank" rel="noreferrer">
                {t('Published ScienceWorld results', 'ScienceWorld 公开结果')}
              </a>
            )}
          </div>
        </aside>
        <div ref={separator} className="sh-resize" id="sh-resize" role="separator" tabIndex={0} hidden={collapsed}
          aria-label={t('Resize sidebar', '调整侧栏宽度')} aria-orientation="vertical" aria-controls="sidebar"
          aria-valuemin={sidebarWidth.min} aria-valuemax={sidebarWidth.max} aria-valuenow={width} data-dragging={dragging}
          onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            const widths: Record<string, number> = {
              ArrowLeft: width - 16, ArrowRight: width + 16, Home: sidebarWidth.min, End: sidebarWidth.max,
            }
            const next = widths[event.key]
            if (typeof next !== 'number') return
            event.preventDefault()
            setWidth(next)
          }}
          onDoubleClick={() => setWidth(sidebarWidth.default)}
          onPointerDown={event => {
            if (event.button !== 0 || !event.isPrimary) return
            event.preventDefault()
            event.currentTarget.setPointerCapture(event.pointerId)
            drag.current = { id: event.pointerId, x: event.clientX, width, next: width }
            setDragging(true)
          }}
          onPointerMove={updateDrag}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onLostPointerCapture={finishDrag} />
        <main ref={main} className="main" id="console-main">{children}</main>
      </div>
      <SettingsDialog open={modal === 'settings'} onClose={closeModal} />
      <CommandDialog open={modal === 'commands'} onClose={closeModal} />
      {storageUnavailable && modal !== 'settings' && <p role="status" className="sh-storage-warning" id="hg-storage-warning">
        {t('Browser storage is unavailable. Changes apply only in this tab.', '浏览器存储不可用。更改仅在当前标签页有效。')}
      </p>}
    </div>
  )
}
