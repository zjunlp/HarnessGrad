import { useEffect, useRef, useState } from 'react'
import { FieldLabel } from '../components/primitives/Feedback'
import Select from '../components/primitives/Select'
import { useToast } from '../components/primitives/Toast'
import { ApiError, postJson } from '../core/http'
import { nativeSearchStatus, type NativeSearchStatus } from '../core/modelCapabilities'
import { useI18n } from '../core/preferences'
import { ModelStatusMessage, type SettingsReply } from './ModelProfileFields'
import { searchProviderLabel, searchServiceName, type SearchField, type SearchSettingsProfile } from '../core/searchSettings'

const titleId = 'sh-web-search-title'
const selector = 'sh-web-search-provider'
const labels = {
  url: ['Service address', '服务地址'],
  workspace: ['Workspace', '工作空间'],
  engine: ['Search engine', '搜索引擎'],
  api_key: ['API key', 'API 密钥'],
} as const

type Draft = {
  provider: string
  fields: Partial<Record<SearchField, string>>
  clearKey?: boolean
}

function toDraft(provider: string, current: SearchSettingsProfile): Draft {
  const option = current.providers.find(item => item.id === provider)
  const sameProvider = provider === current.provider
  return {
    provider,
    fields: Object.fromEntries(option?.fields.map(field => [field, field === 'api_key' ? ''
      : (sameProvider ? current[field] : undefined) ?? (field === 'engine' ? option.default_engine ?? '' : '')]) ?? []),
  }
}

export default function SearchSettings({ current, native, refreshing, onSaved }: {
  current: SearchSettingsProfile
  native?: NativeSearchStatus
  refreshing: boolean
  onSaved: (value: SearchSettingsProfile) => void
}) {
  const { t, language } = useI18n()
  const notify = useToast()
  const [editing, setEditing] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])

  const saved = toDraft(current.source === 'server' ? 'server' : current.provider, current)
  const draft = editing ?? saved
  const provider = current.providers.find(item => item.id === draft.provider)
  const sameProvider = draft.provider === current.provider
  const keyScopeFields = ['url', 'workspace', ...(provider?.key_scope_fields ?? [])] as const
  const keyScopeChanged = keyScopeFields.some(field => (draft.fields[field] ?? '').trim() !== (current[field] ?? ''))
  const canKeepKey = sameProvider && current.api_key_set && !keyScopeChanged
  const changed = draft.provider !== saved.provider || draft.clearKey
    || provider?.fields.some(field => (draft.fields[field] ?? '').trim() !== (saved.fields[field] ?? '').trim())
  const required = provider?.required_fields ?? provider?.fields.filter(field =>
    field !== 'workspace' && (field !== 'engine' || !provider.default_engine)) ?? []
  const ready = required.every(field => Boolean((draft.fields[field] ?? '').trim())
    || (field === 'api_key' && canKeepKey && !draft.clearKey))

  function setField(field: SearchField, value: string) {
    const fields = { ...draft.fields, [field]: value }
    const clearDraftKey = keyScopeFields.some(scoped => scoped === field) && value.trim() !== (draft.fields[field] ?? '').trim()
    if (clearDraftKey) fields.api_key = ''
    setEditing({ ...draft, fields, clearKey: field === 'api_key' || clearDraftKey ? false : draft.clearKey })
    setError(undefined)
  }

  async function save() {
    if (!changed || !ready || refreshing || active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError(undefined)
    const payload: { provider: string } & Partial<Record<SearchField, string>> = { provider: draft.provider }
    for (const field of provider?.fields ?? []) {
      const value = (draft.fields[field] ?? '').trim()
      if (field === 'api_key') {
        if (draft.clearKey || value) payload[field] = draft.clearKey ? '' : value
      } else if (!sameProvider || value !== (current[field] ?? '')) {
        payload[field] = value
      }
    }
    try {
      const reply = await postJson<SettingsReply>('/api/settings', {
        customization_web_search: payload,
      }, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (!reply.customization_web_search) throw new Error('Missing search settings')
      onSaved(reply.customization_web_search)
      setEditing(undefined)
      notify(t('Search settings saved', '已保存联网搜索设置'), 'ok')
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof ApiError && err.status === 400
          ? t('Check the search service settings', '请检查搜索服务设置')
          : t('Could not save search settings', '无法保存联网搜索设置'))
      }
    } finally {
      if (active.current === controller) active.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  const options = [
    { value: 'server', label: t('Use server settings', '使用服务端配置') },
    { value: 'disabled', label: t('No search service', '不使用搜索服务') },
    ...current.providers.map(item => ({ value: item.id, label: searchProviderLabel(item, language) })),
  ]
  const service = searchServiceName(current, language)
  const activeStatus = current.provider === 'native' && native ? nativeSearchStatus(native, language).message
    : current.configured && service ? t(`Configured with ${service}`, `已配置 ${service}`)
    : current.provider === 'disabled' ? t('Search service is disabled', '未启用搜索服务')
      : service ? t(`${service} configuration is incomplete`, `${service} 配置不完整`)
        : t('Search service is not configured', '搜索服务未配置')

  return <form id="sh-web-search" className="grid gap-2.5" aria-labelledby={titleId} onSubmit={event => {
    event.preventDefault()
    void save()
  }}>
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h2 id={titleId} className="text-sm font-semibold">{t('Web Search', '联网搜索')}</h2>
      <span role="status" className="text-xs text-muted" id="sh-web-search-active">{activeStatus}</span>
    </div>
    <div className="field">
      <label htmlFor={selector}><FieldLabel>{t('Search service', '搜索服务')}</FieldLabel></label>
      <Select id={selector} value={draft.provider} options={options} disabled={busy || refreshing}
        onValueChange={value => {
          setEditing(toDraft(value, current))
          setError(undefined)
        }} />
    </div>
    {provider?.fields.map(field => {
      const id = `sh-web-search-${field}`
      const [english, chinese] = labels[field]
      const customLabel = provider.field_labels?.[field]
      const label = typeof customLabel === 'object' ? t(customLabel.en, customLabel.zh)
        : customLabel ?? t(english, chinese)
      const key = field === 'api_key'
      const description = key && canKeepKey
        ? draft.clearKey ? t('The key will be removed when you save', '保存后移除密钥')
          : t('Leave blank to keep the current key', '留空保留现有密钥')
        : key && sameProvider && current.api_key_set && keyScopeChanged && required.includes('api_key')
          ? t('Enter an API key for the selected configuration', '请填写与当前选项对应的 API 密钥') : undefined
      return <div className="field min-w-0" key={field}>
        <label htmlFor={id}><FieldLabel>{label}</FieldLabel></label>
        {field === 'engine' ? <Select id={id} value={draft.fields.engine ?? ''}
          options={provider.engines?.map(engine => ({ value: engine.id, label: engine.label })) ?? []}
          disabled={busy || refreshing} onValueChange={value => setField(field, value)} />
          : <input id={id} className="input" type={key ? 'password' : 'text'}
            autoComplete={key ? 'new-password' : 'off'} spellCheck={false} disabled={busy || refreshing}
            inputMode={field === 'url' ? 'url' : undefined}
            placeholder={provider.placeholders?.[field] ?? (field === 'workspace' ? 'default' : undefined)}
            aria-describedby={description ? id + '-hint' : undefined}
            aria-required={required.includes(field) && (key ? !canKeepKey : true) || undefined}
            value={draft.fields[field] ?? ''} onChange={event => setField(field, event.currentTarget.value)} />}
        {description && <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
          <p className="field__hint" id={id + '-hint'}>{description}</p>
          {canKeepKey && !required.includes('api_key') && !draft.fields.api_key && <button type="button" className="text-xs text-muted underline"
            disabled={busy || refreshing} onClick={() => setEditing({ ...draft, clearKey: !draft.clearKey })}>
            {draft.clearKey ? t('Keep key', '保留密钥') : t('Remove key', '移除密钥')}
          </button>}
        </div>}
      </div>
    })}
    <div className="flex flex-wrap items-center justify-end gap-2">
      {provider?.docs && <a href={provider.docs} target="_blank" rel="noreferrer"
        className="mr-auto text-xs text-muted underline">{t('Provider docs', '服务文档')}</a>}
      <ModelStatusMessage id="sh-web-search-state" tone={error ? 'bad' : undefined}
        message={error ?? (busy ? t('Saving…', '正在保存…') : undefined)} />
      <button type="submit" className="btn btn--sm btn--primary" disabled={!changed || !ready || busy || refreshing}>
        {t('Save', '保存')}
      </button>
    </div>
  </form>
}
