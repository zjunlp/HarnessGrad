import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import Select from '../components/Select'
import { getJson, postJson } from '../core/http'
import { densities, densityLabel, useI18n, usePreferences } from '../core/preferences'
import type { LanguageChoice, ThemeChoice } from '../core/preferences'
import { closeOnBackdrop, useDialog } from './useDialog'

type Section = 'general' | 'models'
interface SettingsReply {
  assistant?: {
    base_url?: string
    base_url_redacted?: boolean
    model?: string
    api_key_set?: boolean
  }
}
interface ProbeReply {
  ok?: boolean
  count?: number
}
interface AssistantDraft {
  base_url: string
  model: string
  api_key: string
}
const emptyDraft: AssistantDraft = { base_url: '', model: '', api_key: '' }
const themes: ThemeChoice[] = ['light', 'dark', 'ink', 'system']

function Row({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  return (
    <div className="settings__row">
      <div className="settings__label"><b>{label}</b><span>{hint}</span></div>
      <div className="settings__control">{children}</div>
    </div>
  )
}

function General() {
  const { t, languageChoice, setLanguage, theme, setTheme, font, setFont, density, setDensity } = usePreferences()
  const [languageDraft, setLanguageDraft] = useState<LanguageChoice | null>(null)
  const [fontDraft, setFontDraft] = useState<string | null>(null)
  const languageField = useRef<HTMLButtonElement | HTMLSelectElement>(null)
  const themeLabels: Record<ThemeChoice, string> = {
    light: t('Light', '浅色'), dark: t('Dark', '深色'),
    ink: t('High contrast', '高对比'), system: t('System', '跟随系统'),
  }

  return (
    <>
      <Row label={t('Language', '语言')} hint={t('Choose the language for the Console interface.', '选择控制台界面的显示语言。')}>
        <div className="settings__stack">
          <Select ref={languageField} className="input" id="sh-language" aria-label={t('Language', '语言')}
            value={languageDraft ?? languageChoice} onValueChange={value => setLanguageDraft(value as LanguageChoice)}
            options={[
              { value: 'auto', label: t('Automatic (browser)', '自动（浏览器）') },
              { value: 'en', label: 'English' },
              { value: 'zh', label: '中文' },
            ]} />
          <div id="sh-language-actions" hidden={languageDraft === null || languageDraft === languageChoice}>
            <div className="flex flex-wrap justify-end gap-2">
              <button className="btn btn--sm" type="button" id="sh-language-cancel" onClick={() => {
                setLanguageDraft(null)
                languageField.current?.focus()
              }}>{t('Cancel', '取消')}</button>
              <button className="btn btn--primary btn--sm" type="button" id="sh-language-apply" onClick={() => {
                if (languageDraft !== null) setLanguage(languageDraft)
                setLanguageDraft(null)
                languageField.current?.focus()
              }}>{t('Apply language', '应用语言')}</button>
            </div>
          </div>
        </div>
      </Row>
      <Row label={t('Appearance', '外观')} hint={t('System follows the operating system color scheme.', '跟随系统会读取操作系统的深浅色。')}>
        <div className="sh-choice-group" id="sh-theme" role="group" aria-label={t('Appearance', '外观')}>
          {themes.map(option => (
            <button key={option} type="button" className="sh-choice" data-theme={option} aria-pressed={theme === option}
              onClick={() => setTheme(option)}>{themeLabels[option]}</button>
          ))}
        </div>
      </Row>
      <Row label={t('Density', '界面密度')} hint={t('Adjust the spacing of controls, cards, and lists.', '调整控件、卡片和列表的间距。')}>
        <div className="sh-choice-group" id="sh-density" role="group" aria-label={t('Density', '界面密度')}>
          {densities.map(option => (
            <button key={option} type="button" className="sh-choice" data-density={option} aria-pressed={density === option}
              onClick={() => setDensity(option)}>{densityLabel(option, t)}</button>
          ))}
        </div>
      </Row>
      <Row label={t('Font size', '字号')} hint={t('Only affects Console text, separate from chart labels.', '只影响控制台文字字号。')}>
        <div className="flex items-center gap-2">
          <input className="input w-22 text-right" id="sh-font" type="number" min={11} max={17}
            aria-label={t('Font size', '字号')} value={fontDraft ?? String(font)}
            onChange={event => setFontDraft(event.target.value)}
            onBlur={() => {
              if (fontDraft !== null) setFont(Number(fontDraft))
              setFontDraft(null)
            }}
            onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} />
          <span className="field__hint">px</span>
        </div>
      </Row>
    </>
  )
}

function Models() {
  const { t } = useI18n()
  const [loaded, setLoaded] = useState<NonNullable<SettingsReply['assistant']> | null>(null)
  const [draft, setDraft] = useState<AssistantDraft>(emptyDraft)
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, retry] = useState(0)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ kind: 'saved' | 'failed' | 'tested'; count?: number } | null>(null)
  const active = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setLoadFailed(false)
    void getJson<SettingsReply>('/api/settings', { signal: controller.signal }).then(response => {
      if (controller.signal.aborted) return
      setLoaded(response.assistant ?? {})
      setDraft({ base_url: response.assistant?.base_url ?? '', model: response.assistant?.model ?? '', api_key: '' })
    }).catch(() => {
      if (!controller.signal.aborted) setLoadFailed(true)
    })
    return () => controller.abort()
  }, [attempt])

  useEffect(() => () => active.current?.abort(), [])

  const edit = (key: keyof AssistantDraft, value: string) => {
    setDraft(previous => ({ ...previous, [key]: value }))
    setResult(null)
  }
  const submit = async (kind: 'test' | 'save') => {
    if (!loaded || active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setResult(null)
    const base_url = draft.base_url.trim()
    const api_key = draft.api_key.trim()
    try {
      if (kind === 'test') {
        const reply = await postJson<ProbeReply>('/api/settings/test', {
          side: 'assistant', base_url, api_key,
        }, { signal: controller.signal })
        if (!controller.signal.aborted) {
          setResult(reply.ok && typeof reply.count === 'number' ? { kind: 'tested', count: reply.count } : { kind: 'failed' })
        }
      } else {
        const reply = await postJson<SettingsReply>('/api/settings', {
          assistant: { base_url, model: draft.model.trim(), api_key },
        }, { signal: controller.signal })
        if (!controller.signal.aborted) {
          setLoaded(reply.assistant ?? {})
          setDraft({ base_url: reply.assistant?.base_url ?? '', model: reply.assistant?.model ?? '', api_key: '' })
          setResult({ kind: 'saved' })
        }
      }
    } catch {
      if (!controller.signal.aborted) setResult({ kind: 'failed' })
    } finally {
      if (active.current === controller) active.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  const disabled = !loaded || busy
  let status = ''
  if (loadFailed) status = t('Could not load model settings.', '无法载入模型设置。')
  else if (!loaded) status = t('Loading…', '正在载入…')
  else if (busy) status = t('Working…', '正在处理…')
  else if (result?.kind === 'saved') status = t('Saved', '已保存')
  else if (result?.kind === 'tested') status = t(`Connected · ${result.count} models`, `连接成功 · ${result.count} 个模型`)
  else if (result?.kind === 'failed') status = t('Request failed. Check the endpoint and key.', '请求失败，请检查地址和密钥。')

  return (
    <Row label={t('Assistant endpoint', '助手端点')}
      hint={t('Used when you ask the Harness editing assistant for help.', '用于协助编辑 Harness 的助手。')}>
      <div className="settings__stack">
        <label className="grid gap-1">
          <span>{t('Base URL', '服务地址')}</span>
          <input className="input" id="sh-assistant-url" value={draft.base_url} disabled={disabled}
            onChange={event => edit('base_url', event.target.value)}
            placeholder={loaded?.base_url_redacted ? t('Saved address is hidden', '已保存的地址已隐藏') : 'http://127.0.0.1:8001/v1'} />
        </label>
        <label className="grid gap-1">
          <span>{t('Model name', '模型名称')}</span>
          <input className="input" id="sh-assistant-model" value={draft.model} disabled={disabled}
            onChange={event => edit('model', event.target.value)} />
        </label>
        <label className="grid gap-1">
          <span>{t('API key', 'API 密钥')}</span>
          <input className="input" type="password" autoComplete="new-password" id="sh-assistant-key" value={draft.api_key}
            disabled={disabled} onChange={event => edit('api_key', event.target.value)}
            placeholder={loaded?.api_key_set ? t('Configured (leave blank to keep)', '已配置（留空保留）') : ''} />
        </label>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {loadFailed ? (
            <button className="btn btn--sm" type="button" onClick={() => retry(value => value + 1)}>{t('Retry', '重试')}</button>
          ) : (
            <>
              <button className="btn btn--sm" type="button" data-probe="assistant" disabled={disabled}
                onClick={() => void submit('test')}>{t('Test connection', '测试连接')}</button>
              <button className="btn btn--primary btn--sm" type="button" id="sh-save" disabled={disabled}
                onClick={() => void submit('save')}>{t('Save', '保存')}</button>
            </>
          )}
        </div>
        <span className="field__hint min-h-[1.5em]" id="sh-assistant-state" role="status">{status}</span>
      </div>
    </Row>
  )
}

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, storageUnavailable } = usePreferences()
  const dialog = useDialog(open)
  const [section, selectSection] = useState<Section>('general')
  const [visitedModels, setVisitedModels] = useState(false)
  function close() {
    dialog.current?.close()
    selectSection('general')
    setVisitedModels(false)
    onClose()
  }
  return (
    <dialog className="settings" id="sh-set" ref={dialog} aria-labelledby="sh-set-title"
      onClick={event => closeOnBackdrop(event, close)}
      onCancel={event => {
        event.preventDefault()
        close()
      }}>
      <div className="settings__head">
        <b id="sh-set-title">{t('Settings', '设置')}</b>
        <button className="btn btn--ghost btn--sm" type="button" id="sh-set-close" autoFocus
          aria-label={t('Close', '关闭')} onClick={close}>×</button>
      </div>
      {open && <div className="settings__body">
        <nav className="settings__nav" id="sh-set-nav" aria-label={t('Settings sections', '设置分区')}>
          <button type="button" data-section="general" aria-current={section === 'general' ? 'page' : undefined}
            onClick={() => selectSection('general')}>{t('General', '通用设置')}</button>
          <button type="button" data-section="models" aria-current={section === 'models' ? 'page' : undefined}
            onClick={() => {
              setVisitedModels(true)
              selectSection('models')
            }}>{t('Models', '模型')}</button>
        </nav>
        <div className="settings__pane" id="sh-set-pane">
          <div className="settings__panel" hidden={section !== 'general'}><General /></div>
          {visitedModels && <div className="settings__panel" hidden={section !== 'models'}><Models /></div>}
        </div>
      </div>}
      {open && storageUnavailable && <p role="status" className="sh-storage-warning" id="hg-storage-warning">
        {t('Browser storage is unavailable. Changes apply only in this tab.', '浏览器存储不可用。更改仅在当前标签页有效。')}
      </p>}
    </dialog>
  )
}
