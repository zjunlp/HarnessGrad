import { useEffect, useRef, useState } from 'react'
import SegmentedControl from '../components/primitives/SegmentedControl'
import { useToast } from '../components/primitives/Toast'
import { ApiError, asRecord, postJson } from '../core/http'
import { modelProbeStatus } from '../core/modelCapabilities'
import { useI18n } from '../core/preferences'
import { useResource } from '../core/resources'
import DomainModelSettings from './DomainModelSettings'
import ModelProviders from './ModelProviders'
import NetworkSettings from './NetworkSettings'
import type { SettingsView } from './settingsNavigation'
import ModelProfileFields, {
  modelFieldId, ModelStatusMessage, ModelSummary, profileDraft, type ModelDraft, type ModelField,
  type ModelProfile, type ModelSide, type ProbeReply, type SettingsReply,
} from './ModelProfileFields'

type AssistantResult = { kind: 'saved' | 'save_failed' } | { kind: 'connection'; count: number }
  | { kind: 'probe_failed'; reply: ProbeReply }
type SavedReply<T> = { read: SettingsReply | undefined; value: T }

export default function ModelSettings({ open, visible, view, onNavigate }: {
  open: boolean
  visible: boolean
  view: SettingsView
  onNavigate: (view: SettingsView) => void
}) {
  const { t } = useI18n()
  const side = view.modelPurpose
  const { data: settings, error, refresh, refreshing } = useResource<SettingsReply>('/api/settings', { enabled: open })
  const [savedDomainSettings, setSavedDomainSettings] = useState<SavedReply<SettingsReply>>()
  const [savedAssistantProfile, setSavedAssistantProfile] = useState<SavedReply<ModelProfile>>()

  const [applied, setApplied] = useState<ModelSide[]>([])
  const current = savedDomainSettings?.read === settings && savedDomainSettings ? savedDomainSettings.value : settings
  const assistant = savedAssistantProfile?.read === settings && savedAssistantProfile ? savedAssistantProfile.value : settings?.assistant
  const provider = current?.providers?.find(p => p.id === assistant?.provider)

  function selectSide(modelPurpose: SettingsView['modelPurpose']) {
    onNavigate({ ...view, modelPurpose, modelTarget: undefined })
  }

  return <div className="grid gap-4 py-4">
    <SegmentedControl label={t('Model purpose', '模型用途')} selection={side}>
      <button type="button" className="btn btn--sm" aria-pressed={side === 'customization'}
        aria-controls="sh-model-customization" onClick={() => selectSide('customization')}>
        {t('Customize Harness', '定制 Harness')}
      </button>
      <button type="button" className="btn btn--sm" aria-pressed={side === 'assistant'}
        aria-controls="sh-model-assistant" onClick={() => selectSide('assistant')}>
        {t('Edit Harness', '编辑 Harness')}
      </button>
    </SegmentedControl>
    {open && current && !error && <ModelProviders settings={{ ...current, assistant }} assistant={side === 'assistant'}
      disabled={refreshing} focusSide={view.modelTarget} onSaved={(value, sides) => {
        setSavedDomainSettings({ read: settings, value })
        if (value.assistant && (sides.includes('assistant') || (assistant?.provider &&
          (value.assistant.base_url !== assistant.base_url || value.assistant.provider !== assistant.provider)))) {
          setSavedAssistantProfile({ read: settings, value: value.assistant })
        }
        setApplied(sides)
      }} />}
    <div id="sh-model-customization" className="grid max-w-2xl gap-4" hidden={side !== 'customization'}>
      {open && <DomainModelSettings settings={current} applied={applied}
        loadFailed={Boolean(error)} reloadPending={refreshing} retry={refresh}
        focusSide={view.modelTarget}
        visible={visible && side === 'customization'} onSaved={value => setSavedDomainSettings({ read: settings, value })} />}
      <NetworkSettings settings={error ? undefined : settings} refreshing={refreshing} />
    </div>
    {open && <div id="sh-model-assistant" hidden={side !== 'assistant'}>
      <AssistantModelSettings profile={assistant} providerName={provider?.name}
        ready={Boolean(settings)} reloadPending={refreshing} visible={visible && side === 'assistant'}
        onSaved={value => setSavedAssistantProfile({ read: settings, value })} loadFailed={Boolean(error)} retry={refresh} />
    </div>}
  </div>
}

function AssistantModelSettings({ profile, providerName, ready, reloadPending, visible, onSaved, loadFailed, retry }: {
  profile: ModelProfile | undefined
  providerName?: string
  ready: boolean
  reloadPending: boolean
  visible: boolean
  onSaved: (profile: ModelProfile) => void
  loadFailed: boolean
  retry: () => void
}) {
  const { t, language } = useI18n()
  const notify = useToast()
  const [draft, setDraft] = useState<ModelDraft>(() => profileDraft(profile))
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<AssistantResult | null>(null)
  const [attempt, setAttempt] = useState<'test' | 'save' | null>(null)
  const [keyTouched, setKeyTouched] = useState(false)
  const [manual, setManual] = useState(false)
  const active = useRef<AbortController | null>(null)

  useEffect(() => {
    if (ready) {
      setDraft(profileDraft(profile))
      setManual(false)
      if (profile?.provider) setResult(null)
      setAttempt(null)
      setKeyTouched(false)
    }
  }, [profile, ready])

  useEffect(() => () => active.current?.abort(), [])

  function edit(key: keyof ModelDraft, value: string) {
    setDraft(previous => ({ ...previous, [key]: value }))
    setResult(null)
  }

  const baseURL = draft.base_url.trim()
  const key = draft.api_key.trim()
  const changedAddress = Boolean(baseURL && baseURL !== profile?.base_url)

  function issue(kind: 'test' | 'save'): { field: ModelField; message: string } | undefined {
    if (kind === 'test' && !baseURL && !profile?.base_url && !profile?.base_url_redacted) {
      return { field: 'base_url', message: t('Enter the service address.', '请填写服务地址。') }
    }
    if (changedAddress && !key && (kind === 'test' || profile?.api_key_set)) {
      return { field: 'api_key', message: t('Enter an API key for the new address.', '请为新的服务地址填写 API 密钥。') }
    }
  }

  async function submit(kind: 'test' | 'save') {
    if (!ready || reloadPending || active.current) return
    setResult(null)
    const invalid = issue(kind)
    if (invalid) {
      setAttempt(kind)
      document.getElementById(modelFieldId('assistant', invalid.field))?.focus()
      return
    }
    setAttempt(null)
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    const base_url = baseURL
    const api_key = key
    try {
      if (kind === 'test') {
        const reply = await postJson<ProbeReply>('/api/settings/test', {
          side: 'assistant', base_url, api_key, model: draft.model.trim(),
        }, { signal: controller.signal })
        if (!controller.signal.aborted) setResult(reply.ok === true && typeof reply.count === 'number'
          ? { kind: 'connection', count: reply.count } : { kind: 'probe_failed', reply: { ...reply, ok: false } })
      } else {
        const reply = await postJson<SettingsReply>('/api/settings', {
          assistant: { base_url, model: draft.model.trim(), api_key },
        }, { signal: controller.signal })
        if (!controller.signal.aborted) {
          const profile = reply.assistant ?? {}
          onSaved(profile)
          setResult({ kind: 'saved' })
          notify(t('Assistant endpoint saved', '已保存助手端点'), 'ok')
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return
      const payload = error instanceof ApiError ? asRecord(error.payload) : undefined
      const code = payload?.error === 'api-key-required-for-different-base-url' ? payload.error : 'console_error'
      setResult(kind === 'test' ? { kind: 'probe_failed', reply: { code } } : { kind: 'save_failed' })
    } finally {
      if (active.current === controller) active.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  const disabled = !ready || reloadPending || busy
  const failure = result?.kind === 'probe_failed' ? modelProbeStatus(result.reply, language) : undefined
  let status = ''
  if (loadFailed) status = t('Could not load model settings.', '无法载入模型设置。')
  else if (!ready) status = t('Loading…', '正在载入…')
  else if (busy) status = t('Working…', '正在处理…')
  else if (result?.kind === 'saved') status = t('Saved', '已保存')
  else if (result?.kind === 'connection') status = t('Connected', '连接成功')
  else if (result?.kind === 'save_failed') status = t('Could not save the model settings.', '无法保存模型设置。')
  else if (failure) status = failure.message

  const label = t('Assistant endpoint', '助手端点')
  const address = profile?.base_url || profile?.base_url_redacted
  const state = address && profile?.model && profile.api_key_set ? 'ready'
    : address || profile?.model || profile?.api_key_set ? 'incomplete' : 'unset'
  const success = result?.kind === 'saved' || result?.kind === 'connection'
  const detail = result?.kind === 'connection' ? t(`${result.count} models`, `${result.count} 个模型`) : failure?.detail
  const invalid = attempt ? issue(attempt) : keyTouched ? issue('save') : undefined

  return <div className="settings__model-row max-w-2xl" role="group" aria-label={label}>
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
      <ModelSummary label={label} state={state} model={profile?.model}
        source={state === 'unset' ? undefined : providerName ?? t('Saved in Console', 'Console 配置')} />
      {providerName && <button className="btn btn--sm" type="button" disabled={disabled}
        aria-expanded={manual} onClick={() => {
          setDraft(profileDraft(profile))
          setAttempt(null)
          setKeyTouched(false)
          setResult(null)
          setManual(!manual)
        }}>{manual ? t('Cancel', '取消') : t('Custom endpoint', '自定义端点')}</button>}
    </div>
    <div className="settings__model-editor grid gap-2.5">
      {providerName && manual && <p className="text-xs text-muted">
        {t('Saving a custom endpoint below unlinks the assistant from its provider.', '保存下方的自定义端点后，助手将不再跟随服务商更新。')}
      </p>}
      {(!providerName || manual) && <ModelProfileFields side="assistant" profile={profile} draft={draft} edit={edit} disabled={disabled} visible={visible}
        keepSavedKey={!changedAddress} required={{ api_key: changedAddress && Boolean(profile?.api_key_set) }}
        errors={invalid ? { [invalid.field]: invalid.message } : undefined}
        onBlur={field => { if (field === 'api_key') setKeyTouched(true) }} />}
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
        <ModelStatusMessage id="sh-assistant-state" message={status} detail={detail} className="mr-auto"
          tone={success ? 'ok' : failure || result?.kind === 'save_failed' || loadFailed ? 'bad' : undefined} />
        {loadFailed
          ? <button className="btn btn--sm" type="button" onClick={retry}>{t('Retry', '重试')}</button>
          : <div className="flex flex-wrap gap-2">
            <button className="btn btn--sm" type="button" data-probe="assistant" disabled={disabled}
              onClick={() => void submit('test')}>{t('Test connection', '测试连接')}</button>
            {(!providerName || manual) && <button className="btn btn--primary btn--sm" type="button" id="sh-save" disabled={disabled}
              onClick={() => void submit('save')}>{t('Save', '保存')}</button>}
          </div>}
      </div>
    </div>
  </div>
}
