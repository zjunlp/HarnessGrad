import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import DiscardDialog from '../components/patterns/DiscardDialog'
import { Tooltip } from '../components/primitives/Feedback'
import Popover from '../components/primitives/Popover'
import { SplitPaneHandle } from '../components/primitives/SplitPane'
import { pendingConfirmation } from '../core/confirmation'
import { transitionTheme } from '../core/motion'
import { useConsoleLocation, type ConsolePage } from '../core/navigation'
import { densities, sidebarWidth, useI18n, usePreferences } from '../core/preferences'
import { usePollingResource } from '../core/resources'
import { RefreshRunsHealth, RunsSidebarStatus } from '../pages/runs/RunsSidebarStatus'
import type { RunsHealth } from '../pages/runs/RunsSidebarStatus'
import { CommandDialog, type ShellAction } from './CommandDialog'
import { SettingsDialog } from './SettingsDialog'
import { ShellIcon } from './ShellIcon'
import { ShortcutsDialog } from './ShortcutsDialog'
import { activeHref, navSections } from './routes'
import { OpenDomainModelSettings, type ModelSettingsDestination, type SettingsView } from './settingsNavigation'
import './shell-chrome.css'
import './settings-dialog.css'
import './command-dialog.css'

interface Health extends RunsHealth {
  platform_content_sha?: string
  runs_count?: number
  quick_customization?: boolean
}

type ShellModal = 'settings' | 'commands' | 'shortcuts'

function Gear() {
  return (
    <svg aria-hidden="true" focusable="false" width="18" height="18" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
      <path d="M10 2h4l.7 2.8 1.6.9 2.8-.8 2 3.5-2.1 2v3.2l2.1 2-2 3.5-2.8-.8-1.6.9L14 22h-4l-.7-2.8-1.6-.9-2.8.8-2-3.5 2.1-2v-3.2l-2.1-2 2-3.5 2.8.8 1.6-.9Z" />
      <circle cx="12" cy="12" r="3.2" />
    </svg>
  )
}

function RunningRail({ health, count }: { health?: RunsHealth | null; count: number }) {
  const { language, t } = useI18n()
  const [open, setOpen] = useState(false)
  return <Popover id="sh-running" containerClassName="sh-running-rail" anchorClassName="btn btn--ghost sh-running-trigger"
    panelClassName="sh-running-popup" width={272} open={open} onOpenChange={setOpen}
    label={<>
      <span className="sr-only">{t('Running:', '在跑：')} </span>
      <i className="sh-running-dot" aria-hidden="true" />
      {new Intl.NumberFormat(language).format(count)}
    </>}>
    {close => <div onClick={event => {
      if (event.target instanceof Element && event.target.closest('a')) close()
    }}>
      <RunsSidebarStatus health={health} />
    </div>}
  </Popover>
}

export default function Shell({ children, page }: { children: ReactNode; page: ConsolePage }) {
  const url = useConsoleLocation()
  const active = activeHref(url)
  const preview = url.searchParams.get('preview') === '1'
  const { language, t, resolvedTheme, setTheme, setLanguage, density, setDensity, font,
    collapsed, setCollapsed, width, setWidth, storageUnavailable } = usePreferences()
  // Launch acceptance can precede the driver's appearance in /api/health.
  // Keep watching briefly, including when the user immediately opens the run.
  const watchUntil = useRef(0)
  const { data: health, error: healthError, refresh } = usePollingResource<Health>('/api/health', 2500, {
    idleIntervalMs: 15_000, shouldPoll: data => Boolean(data?.running?.length) || Date.now() < watchUntil.current,
  })
  const refreshHealth = useCallback((reason?: 'launch') => {
    if (reason === 'launch') watchUntil.current = Date.now() + 5000
    refresh()
  }, [refresh])
  const quickCustomization = health?.quick_customization === true
  const sections = useMemo(() => navSections(quickCustomization), [quickCustomization])
  const unavailable = Boolean(healthError)
  const activeRunCount = health?.running?.filter(run => run.run_id).length ?? 0
  const [modal, setModal] = useState<ShellModal | null>(null)
  const [settingsView, setSettingsView] = useState<SettingsView>({ section: 'general', modelPurpose: 'customization' })
  const [focused, setFocused] = useState(false)
  const [railLabel, setRailLabel] = useState<{ label: string; x: number; y: number } | null>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const focusExit = useRef<HTMLButtonElement>(null)
  const focusOrigin = useRef<HTMLElement | null>(null)
  const sidebar = useRef<HTMLElement>(null)
  const navigation = useRef<HTMLElement>(null)
  const indicator = useRef<HTMLSpanElement>(null)
  const separator = useRef<HTMLDivElement>(null)
  const main = useRef<HTMLElement>(null)
  const modalOrigin = useRef<HTMLElement | null>(null)

  const toggleLabel = collapsed ? t('Open sidebar', '展开侧栏') : t('Close sidebar', '收起侧栏')
  const settingsLabel = t('Settings', '设置')
  const commandsLabel = t('Search pages and commands', '搜索页面和命令')
  const themeLabel = resolvedTheme === 'dark' ? t('Switch to light theme', '切换到浅色') : t('Switch to dark theme', '切换到深色')
  const languageLabel = language === 'en' ? t('Switch to Chinese', '切换到中文') : t('Switch to English', '切换到英文')
  const healthState = unavailable ? 'bad' : health ? 'ok' : 'loading'
  const shortRevision = typeof health?.platform_content_sha === 'string' ? health.platform_content_sha.slice(0, 8) : ''
  const count = typeof health?.runs_count === 'number' ? new Intl.NumberFormat(language).format(health.runs_count) : '—'
  const healthLabel = unavailable ? t('API unreachable', 'API 不可达') : health
    ? t(`${count} runs`, `${count} 次运行`)
    : '…'
  const revision = !unavailable && shortRevision

  useLayoutEffect(() => {
    // The sidebar follows service availability. The title follows the open page.
    const item = navSections(preview).flatMap(section => section.items).find(item => item.href.split('?')[0] === active)
    document.title = item ? 'HarnessGrad · ' + t(...item.label) : 'HarnessGrad Console'
  }, [active, preview, t])

  useLayoutEffect(() => {
    if (main.current) main.current.scrollTop = 0
  }, [active])

  useLayoutEffect(() => {
    const nav = navigation.current
    const marker = indicator.current
    if (!nav || !marker) return
    const measure = () => {
      const selected = nav.querySelector<HTMLElement>('[aria-current="page"]')
      marker.hidden = !selected || !selected.offsetHeight
      if (!selected || marker.hidden) return
      marker.style.setProperty('--active-y', `${selected.offsetTop}px`)
      marker.style.setProperty('--active-height', `${selected.offsetHeight}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(nav)
    nav.querySelectorAll('.sh-nav-group').forEach(group => observer.observe(group))
    return () => observer.disconnect()
  }, [active, collapsed, density, focused, font, language, width])

  useLayoutEffect(() => {
    if (focused) {
      focusExit.current?.focus({ preventScroll: true })
    } else if (focusOrigin.current) {
      const origin = focusOrigin.current
      focusOrigin.current = null
      const next = origin.isConnected && origin.getClientRects().length ? origin : toggle.current
      next?.focus({ preventScroll: true })
    }
  }, [focused])

  function openModal(next: ShellModal, origin: Element | null) {
    modalOrigin.current = origin instanceof HTMLElement ? origin : null
    setModal(next)
  }

  function openDomainModelSettings(origin: HTMLElement, destination: ModelSettingsDestination) {
    setSettingsView({ section: 'models', modelPurpose: 'customization', modelTarget: destination.side })
    openModal('settings', origin)
  }

  function closeModal() {
    const origin = modalOrigin.current
    modalOrigin.current = null
    if (modal === 'settings') setSettingsView(view => ({ ...view, modelTarget: undefined }))
    setModal(null)
    if (origin?.isConnected) origin.focus({ preventScroll: true })
  }

  function toggleSidebar() {
    const current = document.activeElement
    if (current?.closest('.sh-running-rail, .sh-running-popup') ||
        !collapsed && (current === separator.current || current && sidebar.current?.contains(current))) {
      toggle.current?.focus({ preventScroll: true })
    }
    setRailLabel(null)
    setCollapsed(!collapsed)
  }

  function toggleFocus() {
    if (!focused) focusOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setRailLabel(null)
    setFocused(!focused)
  }

  function switchTheme(origin?: HTMLElement) {
    const next = resolvedTheme === 'dark' ? 'light' : 'dark'
    if (origin) {
      const bounds = origin.getBoundingClientRect()
      transitionTheme(() => setTheme(next), { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 })
    } else setTheme(next)
  }

  function switchLanguage() {
    setLanguage(language === 'en' ? 'zh' : 'en')
  }

  function runAction(action: ShellAction) {
    switch (action) {
      case 'theme':
        switchTheme()
        break
      case 'language':
        switchLanguage()
        break
      case 'sidebar':
        if (focused) toggleFocus()
        toggleSidebar()
        break
      case 'density':
        setDensity(densities[(densities.indexOf(density) + 1) % densities.length])
        break
      case 'focus':
        toggleFocus()
        break
      case 'shortcuts':
        openModal('shortcuts', document.activeElement)
        break
    }
  }

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || pendingConfirmation()
          || document.querySelector('.console-shell dialog[open]')) return
      const modified = event.metaKey || event.ctrlKey
      const editable = event.target instanceof HTMLElement
        && (event.target.isContentEditable || !!event.target.closest('input, textarea, select, [role="combobox"]'))
      if (modified && event.key.toLowerCase() === 'k' && !event.shiftKey) {
        event.preventDefault()
        openModal('commands', document.activeElement)
      } else if ((modified && event.shiftKey && event.code === 'Backslash') || (!modified && focused && event.key === 'Escape')) {
        event.preventDefault()
        toggleFocus()
      } else if (!modified && !editable && event.key === '[') {
        event.preventDefault()
        runAction('sidebar')
      } else if (!modified && !editable && event.key === '?') {
        event.preventDefault()
        openModal('shortcuts', document.activeElement)
      }
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  })

  function showRailLabel(link: HTMLAnchorElement, label: string) {
    if (!collapsed || focused) return
    const bounds = link.getBoundingClientRect()
    setRailLabel({ label, x: bounds.right + 8, y: bounds.top + bounds.height / 2 })
  }

  return (
    <div className="console-shell" data-sidebar={collapsed ? 'collapsed' : 'expanded'} data-focus-mode={focused || undefined}>
      <header className="sh-bar" hidden={focused}>
        <div className="sh-sidebar-header">
          <a className="sh-logo" href="/#/runs" aria-label="HarnessGrad">
            <b className="sh-logo-mark" aria-hidden="true">HG</b><span>HarnessGrad</span>
          </a>
          <Tooltip description={toggleLabel}>
            <button ref={toggle} className="sidebar-toggle" id="sidebar-toggle" aria-label={toggleLabel}
              type="button" aria-controls="sidebar" aria-expanded={!collapsed} onClick={toggleSidebar}>
              <ShellIcon name="sidebar" />
            </button>
          </Tooltip>
        </div>
        <Tooltip description={`${commandsLabel} (Ctrl/⌘ K)`}>
          <button className="sh-command-trigger" id="shell-open-commands" type="button" aria-haspopup="dialog"
            aria-label={commandsLabel} aria-keyshortcuts="Meta+K Control+K"
            onClick={event => openModal('commands', event.currentTarget)}>
            <ShellIcon name="search" />
            <span>{commandsLabel}</span><kbd>⌘ K</kbd>
          </button>
        </Tooltip>
        <div className="sh-bar-actions">
          <Tooltip description={<>{healthLabel}{revision && <span className="mt-0.5 block font-mono text-xs text-muted">
            {t('Revision', '版本')} {revision}
          </span>}</>} align="end">
            <span className="sh-env" id="sh-env" data-state={healthState}>
              <i aria-hidden="true" />
              <span className={healthState === 'ok' ? 'sh-env-count' : undefined}>{healthLabel}</span>
              {revision && <span className="sh-env-revision">{revision}</span>}
            </span>
          </Tooltip>
          <Tooltip description={themeLabel} align="end">
            <button className="btn btn--ghost sh-icon sh-theme-trigger" id="shell-toggle-theme" type="button"
              aria-label={themeLabel} onClick={event => switchTheme(event.currentTarget)}>
              <ShellIcon name={resolvedTheme === 'dark' ? 'sun' : 'moon'} />
            </button>
          </Tooltip>
          <Tooltip description={languageLabel} align="end">
            <button className="btn btn--ghost sh-icon sh-language-trigger" id="shell-toggle-language" type="button"
              aria-label={languageLabel} onClick={switchLanguage}>{language === 'en' ? 'EN' : '中'}</button>
          </Tooltip>
          <Tooltip description={settingsLabel} align="end">
            <button className="btn btn--ghost sh-icon" type="button" id="shell-open-settings" aria-haspopup="dialog"
              aria-label={settingsLabel} onClick={event => openModal('settings', event.currentTarget)}>
              <Gear />
            </button>
          </Tooltip>
        </div>
      </header>
      <div className="app">
        <aside ref={sidebar} className="side" id="sidebar" hidden={focused}>
          <nav ref={navigation} className="nav" aria-label={t('Console navigation', '控制台导航')}
            onScroll={() => setRailLabel(null)}>
            <span ref={indicator} className="sh-nav-indicator" hidden aria-hidden="true" />
            {sections.map(section => (
              <div className="sh-nav-group" data-independent={!section.title || undefined} key={section.items[0].icon}>
                {section.title && <div className="sh-section">{t(...section.title)}</div>}
                {section.items.map(item => (
                  <a className="nav-item" href={item.href} key={item.icon} aria-label={t(...item.label)}
                    aria-current={active === item.href.split('?')[0] ? 'page' : undefined}
                    onPointerEnter={event => showRailLabel(event.currentTarget, t(...item.label))}
                    onPointerLeave={() => setRailLabel(null)}
                    onFocus={event => showRailLabel(event.currentTarget, t(...item.label))}
                    onBlur={() => setRailLabel(null)} onClick={() => setRailLabel(null)}>
                    <ShellIcon name={item.icon} /><span className="sh-nav-label">{t(...item.label)}</span>
                  </a>
                ))}
              </div>
            ))}
          </nav>
          {collapsed && !focused && !unavailable && activeRunCount > 0 && (
            <RunningRail key={active} health={health} count={activeRunCount} />
          )}
          {!collapsed && <div className="side-bottom">
            <div className="side-status">
              <RunsSidebarStatus health={health} unavailable={unavailable} />
            </div>
            <div className="side-resources">
              <a className="side-link" href="https://zjunlp.github.io/HarnessGrad/" target="_blank" rel="noreferrer">
                {t('Public results ↗', '公开结果站 ↗')}
              </a>
              <a className="side-link" href="https://huggingface.co/datasets/Xubqpanda/HarnessGrad" target="_blank" rel="noreferrer">
                {t('Datasets ↗', '数据集 ↗')}
              </a>
            </div>
          </div>}
        </aside>
        <SplitPaneHandle ref={separator} className="sh-resize" id="sh-resize" hidden={collapsed || focused}
          direction="horizontal" controls="sidebar" label={t('Resize sidebar', '调整侧栏宽度')}
          min={sidebarWidth.min} max={sidebarWidth.max} size={width} onResize={setWidth}
          onReset={() => setWidth(sidebarWidth.default)} />
        <main ref={main} className="main" id="console-main">
          <OpenDomainModelSettings.Provider value={openDomainModelSettings}>
            <RefreshRunsHealth.Provider value={refreshHealth}>{children}</RefreshRunsHealth.Provider>
          </OpenDomainModelSettings.Provider>
        </main>
      </div>
      {collapsed && railLabel && !focused && <div className="sh-rail-label" aria-hidden="true"
        style={{ left: railLabel.x, top: railLabel.y }}>{railLabel.label}</div>}
      {focused && <button className="btn sh-focus-exit" id="shell-exit-focus" type="button"
        ref={focusExit} onClick={toggleFocus} aria-keyshortcuts="Escape">
        <ShellIcon name="focus" />{t('Exit focus mode', '退出聚焦模式')}<kbd>Esc</kbd>
      </button>}
      <SettingsDialog open={modal === 'settings'} view={settingsView} onNavigate={setSettingsView}
        quickCustomization={quickCustomization} onClose={closeModal} />
      <CommandDialog sections={sections} open={modal === 'commands'} onClose={closeModal} onAction={runAction} />
      <ShortcutsDialog open={modal === 'shortcuts'} onClose={closeModal} page={page} />
      <DiscardDialog />
      {storageUnavailable && modal !== 'settings' && <p role="status" className="sh-storage-warning" id="hg-storage-warning">
        {t('Browser storage is unavailable. Changes apply only in this tab.', '浏览器存储不可用。更改仅在当前标签页有效。')}
      </p>}
    </div>
  )
}
