import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'

export type Language = 'en' | 'zh'
export type LanguageChoice = 'auto' | Language
export type ThemeChoice = 'light' | 'dark' | 'ink' | 'system'
export type Density = 'compact' | 'default' | 'spacious'
export const densities = ['compact', 'default', 'spacious'] as const satisfies readonly Density[]
type Translate = (en: string, zh: string) => string

const keys = {
  language: 'hg.language',
  theme: 'hg.theme',
  font: 'hg.font',
  density: 'hg.density',
  sidebar: 'hg.sidebar',
  width: 'hg.side',
}
const darkQuery = '(prefers-color-scheme: dark)'
const narrowQuery = '(max-width: 640px)'

export const sidebarWidth = { min: 180, max: 460, default: 248 }

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function browserLanguage(): Language {
  const desired = navigator.languages.length ? navigator.languages : [navigator.language]
  return /^zh(?:-|$)/i.test(desired.find(value => /^(en|zh)(?:-|$)/i.test(value)) ?? '') ? 'zh' : 'en'
}

function readLanguage(): LanguageChoice {
  const value = read(keys.language)
  return value === 'en' || value === 'zh' ? value : 'auto'
}

function readTheme(): ThemeChoice {
  const value = read(keys.theme)
  return value === 'dark' || value === 'ink' || value === 'system' ? value : 'light'
}

function readDensity(): Density {
  const value = read(keys.density)
  return value === 'compact' || value === 'spacious' ? value : 'default'
}

export function densityLabel(value: Density, t: Translate): string {
  return value === 'compact' ? t('Compact', '紧凑')
    : value === 'spacious' ? t('Spacious', '宽松') : t('Default', '标准')
}

function clampFont(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(17, Math.max(11, Math.round(value))) : 13
}

function clampSidebar(value: number): number {
  return Number.isFinite(value)
    ? Math.min(sidebarWidth.max, Math.max(sidebarWidth.min, Math.round(value)))
    : sidebarWidth.default
}

function readWidth(): number {
  const value = Number(read(keys.width))
  return value > 0 ? clampSidebar(value) : sidebarWidth.default
}

function readCollapsed(): boolean {
  const saved = read(keys.sidebar)
  return saved === 'collapsed' || (saved !== 'expanded' && matchMedia(narrowQuery).matches)
}

interface Preferences {
  language: Language
  languageChoice: LanguageChoice
  theme: ThemeChoice
  resolvedTheme: 'light' | 'dark'
  font: number
  density: Density
  collapsed: boolean
  width: number
  storageUnavailable: boolean
  t: Translate
  setLanguage: (choice: LanguageChoice) => void
  setTheme: (choice: ThemeChoice) => void
  setFont: (font: number) => void
  setDensity: (density: Density) => void
  setCollapsed: (collapsed: boolean) => void
  setWidth: (width: number, persist?: boolean) => void
}

const PreferencesContext = createContext<Preferences | null>(null)
const LanguageContext = createContext<{ language: Language; t: Translate } | null>(null)

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const [languageChoice, chooseLanguage] = useState(readLanguage)
  const [locale, setLocale] = useState(browserLanguage)
  const [theme, chooseTheme] = useState(readTheme)
  const [prefersDark, setPrefersDark] = useState(() => matchMedia(darkQuery).matches)
  const [font, chooseFont] = useState(() => clampFont(Number(read(keys.font))))
  const [density, chooseDensity] = useState(readDensity)
  const [collapsed, chooseCollapsed] = useState(readCollapsed)
  const [width, chooseWidth] = useState(readWidth)
  const [storageUnavailable, setStorageUnavailable] = useState(false)
  const language = languageChoice === 'auto' ? locale : languageChoice
  const resolvedTheme = theme === 'dark' || (theme === 'system' && prefersDark) ? 'dark' : 'light'
  const t = useCallback<Translate>((en, zh) => language === 'zh' ? zh : en, [language])

  const write = useCallback((key: string, value: string | null) => {
    try {
      if (value === null) window.localStorage.removeItem(key)
      else window.localStorage.setItem(key, value)
      setStorageUnavailable(false)
    } catch {
      setStorageUnavailable(true)
    }
  }, [])

  const setLanguage = useCallback((value: LanguageChoice) => {
    chooseLanguage(value)
    write(keys.language, value === 'auto' ? null : value)
  }, [write])
  const setTheme = useCallback((value: ThemeChoice) => {
    chooseTheme(value)
    write(keys.theme, value)
  }, [write])
  const setFont = useCallback((value: number) => {
    const next = clampFont(value)
    chooseFont(next)
    write(keys.font, String(next))
  }, [write])
  const setDensity = useCallback((value: Density) => {
    chooseDensity(value)
    write(keys.density, value)
  }, [write])
  const setCollapsed = useCallback((value: boolean) => {
    chooseCollapsed(value)
    write(keys.sidebar, value ? 'collapsed' : 'expanded')
  }, [write])
  const setWidth = useCallback((value: number, persist = true) => {
    const next = clampSidebar(value)
    chooseWidth(next)
    if (persist) write(keys.width, String(next))
  }, [write])

  useLayoutEffect(() => {
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en'
    document.documentElement.dataset.theme = theme === 'ink' ? 'ink' : resolvedTheme
    document.documentElement.dataset.density = density
    document.documentElement.style.setProperty('--sh-font-size', `${font}px`)
    document.documentElement.style.setProperty('--sh-side', `${width}px`)
    document.body.dataset.sidebar = collapsed ? 'collapsed' : 'expanded'
  }, [language, theme, resolvedTheme, density, font, width, collapsed])

  useEffect(() => {
    const systemTheme = matchMedia(darkQuery)
    const followTheme = (event: MediaQueryListEvent) => setPrefersDark(event.matches)
    const followLanguage = () => setLocale(browserLanguage())
    const followStorage = (event: StorageEvent) => {
      if (event.key === keys.language || event.key === null) chooseLanguage(readLanguage())
      if (event.key === keys.theme || event.key === null) chooseTheme(readTheme())
      if (event.key === keys.font || event.key === null) chooseFont(clampFont(Number(read(keys.font))))
      if (event.key === keys.density || event.key === null) chooseDensity(readDensity())
      if (event.key === keys.sidebar || event.key === null) chooseCollapsed(readCollapsed())
      if (event.key === keys.width || event.key === null) chooseWidth(readWidth())
    }
    systemTheme.addEventListener('change', followTheme)
    window.addEventListener('languagechange', followLanguage)
    window.addEventListener('storage', followStorage)
    return () => {
      systemTheme.removeEventListener('change', followTheme)
      window.removeEventListener('languagechange', followLanguage)
      window.removeEventListener('storage', followStorage)
    }
  }, [])

  const value = useMemo<Preferences>(() => ({
    language, languageChoice, theme, resolvedTheme, density, font, collapsed, width, storageUnavailable,
    t, setLanguage, setTheme, setDensity, setFont, setCollapsed, setWidth,
  }), [language, languageChoice, theme, resolvedTheme, density, font, collapsed, width, storageUnavailable,
    t, setLanguage, setTheme, setDensity, setFont, setCollapsed, setWidth])
  const translations = useMemo(() => ({ language, t }), [language, t])

  return (
    <PreferencesContext.Provider value={value}>
      <LanguageContext.Provider value={translations}>{children}</LanguageContext.Provider>
    </PreferencesContext.Provider>
  )
}

export function usePreferences(): Preferences {
  const value = useContext(PreferencesContext)
  if (!value) throw new Error('Console preferences provider is missing')
  return value
}

export function useI18n(): { language: Language; t: Translate } {
  const value = useContext(LanguageContext)
  if (!value) throw new Error('Console preferences provider is missing')
  return value
}
