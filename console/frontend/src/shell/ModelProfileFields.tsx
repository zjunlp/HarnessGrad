import { useEffect, useState } from 'react'
import { FieldError, FieldLabel } from '../components/primitives/Feedback'
import { ModelSuggestions } from '../components/primitives/ModelSuggestions'
import { useI18n } from '../core/preferences'
import type { DomainModelReadiness, NativeWebSearchCapability } from '../core/modelCapabilities'

export type DomainModelSide = 'customization' | 'domain_actor' | 'domain_judge' | 'domain_judge_review'
export type ModelSide = 'assistant' | DomainModelSide
export type ModelProfileMode = 'custom' | 'server' | 'inherit'

export interface ModelProfile {
  provider?: string
  mode?: ModelProfileMode
  base_url?: string
  base_url_redacted?: boolean
  model?: string
  api_key_set?: boolean
}

export interface ModelProvider extends ModelProfile {
  id: string
  name: string
  models: string[]
}

export interface SettingsReply extends Partial<Record<ModelSide, ModelProfile>> {
  providers?: ModelProvider[]
  domain_models?: DomainModelReadiness
  customization_web_proxy?: { url: string }
}

export interface ProbeReply {
  ok?: boolean
  count?: number
  protocol?: 'chat_completions' | 'responses'
  code?: string
  status?: number
  native_web_search?: NativeWebSearchCapability
  installation?: { version: string; adapter_version?: string }
}

export interface ModelDraft {
  base_url: string
  model: string
  api_key: string
}

export type ModelField = keyof ModelDraft
export type ModelFieldErrors = Partial<Record<ModelField, string>>

const fieldSuffix: Record<ModelField, string> = { base_url: 'url', model: 'model', api_key: 'key' }

export function modelFieldId(side: ModelSide, field: ModelField) {
  return `sh-${side}-${fieldSuffix[field]}`
}

export function profileDraft(profile?: ModelProfile): ModelDraft {
  return { base_url: profile?.base_url ?? '', model: profile?.model ?? '', api_key: '' }
}

export function ModelSummary({ label, state, source, model }: {
  label: string
  state: 'ready' | 'incomplete' | 'unset'
  source?: string
  model?: string | null
}) {
  const { t } = useI18n()
  const readiness = state === 'ready' ? t('Configured', '已配置')
    : state === 'incomplete' ? t('Configuration incomplete', '配置不全') : t('Not configured', '未配置')
  return <div className="min-w-0">
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="settings__model-light" data-state={state} aria-hidden="true" />
      <b className="text-sm">{label}</b>
      {source && <span className="settings__model-source">{source}</span>}
      {state === 'ready' && <span className="sr-only">{readiness}</span>}
    </div>
    <div className="mt-1 ml-4 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
      {model && <span className="min-w-0 font-mono text-ink [overflow-wrap:anywhere]">{model}</span>}
      {state !== 'ready' && <span className={state === 'incomplete' ? 'text-warn' : undefined}>{readiness}</span>}
    </div>
  </div>
}

export function ModelStatusMessage({ id, message, detail, tone, className = '' }: {
  id: string
  message?: string
  detail?: string
  tone?: 'ok' | 'bad'
  className?: string
}) {
  return <span id={id} role="status" className={`settings__model-feedback ${className}`} data-tone={tone} hidden={!message}>
    {tone === 'ok' && <span aria-hidden="true">✓</span>}
    <span data-model-status-message>{message}</span>
    {detail && <span data-model-status-detail>{detail}</span>}
  </span>
}

export function ProviderModelPicker({ idPrefix, providers, providerId, model, savedModel, disabled, error, onChange, onBlur }: {
  idPrefix: string
  providers: readonly ModelProvider[]
  providerId: string
  model: string
  savedModel?: string
  disabled: boolean
  error?: string
  onChange: (providerId: string, model: string) => void
  onBlur?: () => void
}) {
  const { t } = useI18n()
  const selected = providers.find(p => p.id === providerId)
  const options = selected
    ? [...new Set([...selected.models, ...(savedModel ? [savedModel] : [])])]
    : []
  const modelId = `${idPrefix}-provider-model`
  const modelLabel = t('Model name', '模型名称')
  return <>
    <div className="field">
      <FieldLabel required>{t('Provider', '服务商')}</FieldLabel>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('Provider', '服务商')}>
        {providers.map(p => <button key={p.id} type="button" disabled={disabled} className="btn btn--sm settings__provider"
          aria-pressed={selected?.id === p.id} onClick={() => {
            if (p.id !== selected?.id) onChange(p.id, p.models[0] ?? '')
          }}>{p.name}</button>)}
      </div>
      {!selected && <p role="alert" className="text-xs text-warn">
        {providers.length
          ? t('Select a provider before testing or saving.', '请选择服务商后再测试或保存。')
          : t('Add a provider in the Providers tab.', '请先在服务商页签添加服务商。')}
      </p>}
    </div>
    <div className="field" onBlur={onBlur}>
      <label htmlFor={modelId}>
        <FieldLabel required>{modelLabel}</FieldLabel>
      </label>
      <ModelSuggestions id={modelId} label={modelLabel} value={selected ? model : ''} options={options} disabled={disabled || !selected}
        placeholder={t('Select or enter a model', '选择或输入模型')}
        aria-invalid={Boolean(error) || undefined}
        aria-describedby={error ? `${modelId}-error` : undefined}
        onValueChange={next => onChange(selected?.id ?? providerId, next)} />
      {error && <FieldError id={`${modelId}-error`}>{error}</FieldError>}
    </div>
  </>
}

export default function ModelProfileFields({
  side, profile, draft, edit, disabled, visible, keepSavedKey = true, required, errors, onBlur,
}: {
  side: ModelSide
  profile?: ModelProfile
  draft: ModelDraft
  edit: (key: ModelField, value: string) => void
  disabled: boolean
  visible: boolean
  keepSavedKey?: boolean
  required?: Partial<Record<ModelField, boolean>>
  errors?: ModelFieldErrors
  onBlur?: (field: ModelField) => void
}) {
  const { t } = useI18n()
  const [reveal, setReveal] = useState(false)
  useEffect(() => {
    if (!visible || !draft.api_key) setReveal(false)
  }, [visible, draft.api_key])
  const revealed = reveal && visible && Boolean(draft.api_key)
  const revealLabel = revealed ? t('Hide typed API key', '隐藏输入的 API 密钥') : t('Show typed API key', '显示输入的 API 密钥')
  const inputProps = (field: ModelField) => {
    const id = modelFieldId(side, field)
    return {
      id, disabled, value: draft[field],
      'aria-required': required?.[field] || undefined,
      'aria-invalid': Boolean(errors?.[field]) || undefined,
      'aria-describedby': errors?.[field] ? `${id}-error` : undefined,
      onBlur: () => onBlur?.(field),
    }
  }
  const keyId = modelFieldId(side, 'api_key')
  return <>
    <div className="field">
      <label htmlFor={modelFieldId(side, 'base_url')}>
        <FieldLabel required={required?.base_url}>{t('Base URL', '服务地址')}</FieldLabel>
      </label>
      <input className="input" {...inputProps('base_url')}
        onChange={event => edit('base_url', event.target.value)}
        placeholder={profile?.base_url_redacted ? t('Saved address is hidden', '已保存的地址已隐藏')
          : 'https://api.example.com/v1'} />
      {errors?.base_url && <FieldError id={`${modelFieldId(side, 'base_url')}-error`}>{errors.base_url}</FieldError>}
    </div>
    <div className="field">
      <label htmlFor={modelFieldId(side, 'model')}>
        <FieldLabel required={required?.model}>{t('Model name', '模型名称')}</FieldLabel>
      </label>
      <input className="input" {...inputProps('model')}
        onChange={event => edit('model', event.target.value)} placeholder={t('e.g. gpt-5.4', '例如 gpt-5.4')} />
      {errors?.model && <FieldError id={`${modelFieldId(side, 'model')}-error`}>{errors.model}</FieldError>}
    </div>
    <div className="field">
      <label htmlFor={keyId}><FieldLabel required={required?.api_key}>{t('API key', 'API 密钥')}</FieldLabel></label>
      <div className="relative">
        <input className="input settings__model-secret w-full" type={revealed ? 'text' : 'password'} autoComplete="new-password"
          {...inputProps('api_key')} onChange={event => edit('api_key', event.target.value)}
          placeholder={profile?.api_key_set && keepSavedKey ? t('Configured (leave blank to keep)', '已配置（留空保留）') : ''} />
        {draft.api_key && <button type="button" className="btn btn--ghost btn--sm absolute inset-e-1 top-1/2 -translate-y-1/2 px-2"
          aria-label={revealLabel} aria-controls={keyId} disabled={disabled} onClick={() => setReveal(!revealed)}>
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5Z" />
            <circle cx="10" cy="10" r="2" />
            {revealed && <path d="m3 3 14 14" />}
          </svg>
        </button>}
      </div>
      {errors?.api_key && <FieldError id={`${keyId}-error`}>{errors.api_key}</FieldError>}
    </div>
  </>
}
