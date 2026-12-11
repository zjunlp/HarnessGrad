import { useEffect, useRef, useState } from 'react'
import { FieldError, FieldLabel } from '../components/primitives/Feedback'
import { useToast } from '../components/primitives/Toast'
import { postJson } from '../core/http'
import { useI18n } from '../core/preferences'
import { useResource } from '../core/resources'
import { ModelStatusMessage, type SettingsReply } from './ModelProfileFields'
import SearchSettings from './SearchSettings'
import type { SearchSettingsProfile } from '../core/searchSettings'

const urlInput = 'sh-customization-web-proxy-url'

function validProxyUrl(value: string) {
  if (!/^http:\/\/[^\s@/?#\\%]+\/?$/i.test(value) || /:\/?$/.test(value)) return false
  try {
    const url = new URL(value)
    return Boolean(url.hostname) && (url.port === '' || Number(url.port) > 0)
  } catch {
    return false
  }
}

export default function NetworkSettings() {
  const { t } = useI18n()
  const { data, error, refresh, refreshing } = useResource<SettingsReply>('/api/settings')
  const [savedProxy, setSavedProxy] = useState<{ read: SettingsReply; value: string }>()
  const [savedSearch, setSavedSearch] = useState<{ read: SettingsReply; value: SearchSettingsProfile }>()
  const search = savedSearch?.read === data ? savedSearch?.value : data?.customization_web_search
  if (error || !data) return <div className="flex items-center gap-3 pt-4">
    <ModelStatusMessage id="sh-network-settings-state" tone={error ? 'bad' : undefined}
      message={error ? t('Could not load network settings', '无法载入网络设置') : t('Loading…', '正在载入…')} />
    {error && <button type="button" className="btn btn--sm" onClick={refresh}>{t('Retry', '重试')}</button>}
  </div>

  return <div className="grid max-w-2xl gap-5 py-4">
    {search && <SearchSettings current={search} native={data.native_search} refreshing={refreshing}
      onSaved={value => setSavedSearch({ read: data, value })} />}
    <ProxySettings current={savedProxy?.read === data ? savedProxy.value : data.customization_web_proxy?.url ?? ''}
      refreshing={refreshing} onSaved={value => setSavedProxy({ read: data, value })} />
  </div>
}

function ProxySettings({ current, refreshing, onSaved }: {
  current: string
  refreshing: boolean
  onSaved: (url: string) => void
}) {
  const { t } = useI18n()
  const notify = useToast()
  const [draft, setDraft] = useState<string>()
  const [touched, setTouched] = useState(false)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)

  useEffect(() => () => active.current?.abort(), [])

  const address = draft ?? current
  const url = address.trim()
  const invalid = url !== '' && !validProxyUrl(url)
  const dirty = url !== current

  async function save() {
    if (!dirty || invalid || active.current || refreshing) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setFailed(false)
    try {
      const reply = await postJson<SettingsReply>('/api/settings', {
        customization_web_proxy: { url },
      }, { signal: controller.signal })
      if (controller.signal.aborted) return
      const savedUrl = reply.customization_web_proxy?.url
      if (typeof savedUrl !== 'string') {
        setFailed(true)
        return
      }
      onSaved(savedUrl)
      setDraft(undefined)
      setTouched(false)
      notify(t('Network settings saved', '已保存网络代理设置'), 'ok')
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      active.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  const showError = invalid && touched
  return <form id="sh-web-proxy" className="grid gap-2.5 border-t border-line pt-4" aria-labelledby={urlInput + '-label'} onSubmit={event => {
    event.preventDefault()
    void save()
  }}>
    <div className="field">
      <label id={urlInput + '-label'} htmlFor={urlInput}>
        <FieldLabel>{t('HTTP proxy address', 'HTTP 代理地址')}</FieldLabel>
      </label>
      <input id={urlInput} className="input" autoComplete="off" spellCheck={false} inputMode="url"
        placeholder="http://proxy.example:8080" value={address} disabled={busy}
        aria-invalid={showError || undefined}
        aria-describedby={showError ? urlInput + '-error' : urlInput + '-hint'}
        onChange={event => {
          setDraft(event.target.value)
          setFailed(false)
        }}
        onBlur={() => setTouched(true)} />
      {showError && <FieldError id={urlInput + '-error'}>
        {t('Enter an HTTP proxy address such as http://proxy.example:8080.',
          '请输入 HTTP 代理地址，例如 http://proxy.example:8080。')}
      </FieldError>}
      {!showError && <p className="field__hint" id={urlInput + '-hint'}>{t('Clear the address and save to connect directly', '清空并保存后直连')}</p>}
    </div>
    <div className="flex flex-wrap items-center justify-end gap-2">
      <ModelStatusMessage id="sh-web-proxy-state" className="mr-auto" tone={failed ? 'bad' : undefined}
        message={failed ? t('Could not save network settings.', '无法保存网络代理设置。')
          : busy ? t('Working…', '正在处理…') : undefined} />
      <button type="submit" className="btn btn--sm btn--primary" disabled={!dirty || invalid || busy || refreshing}>
        {t('Save', '保存')}
      </button>
    </div>
  </form>
}
