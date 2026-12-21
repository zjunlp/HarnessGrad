import { useEffect, useRef, useState } from 'react'
import { Skeleton } from '../components/primitives/Feedback'
import { ModelSuggestions } from '../components/primitives/ModelSuggestions'
import { ApiError, asRecord, postJson } from '../core/http'
import { modelProbeStatus } from '../core/modelCapabilities'
import { useI18n } from '../core/preferences'
import { roles } from './DomainModelSettings'
import type { ModelProvider, ProbeReply, SettingsReply } from './ModelProfileFields'

type Draft = {
  id?: string
  name: string
  base_url: string
  api_key: string
  models: string[]
  model: string
}
const empty: Draft = { name: '', base_url: '', api_key: '', models: [], model: '' }

export default function ModelProviders({ settings, loadFailed, reloadPending, retry, onSaved }: {
  settings: SettingsReply | undefined
  loadFailed: boolean
  reloadPending: boolean
  retry: () => void
  onSaved: (reply: SettingsReply) => void
}) {
  const { t, language } = useI18n()
  const [draft, setDraft] = useState<Draft>()
  const [failure, setFailure] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])

  if (loadFailed) return <div className="error flex flex-wrap items-center gap-3">
    <span role="status">{t('Could not load model settings.', '无法载入模型设置。')}</span>
    <button className="btn btn--sm" type="button" onClick={retry}>{t('Retry', '重试')}</button>
  </div>
  if (!settings) return <Skeleton label={t('Loading settings…', '正在载入设置…')} />

  const providers = settings.providers ?? []
  const sources = [
    ...roles.map(role => ({ value: role.side, label: t(...role.label) })),
    { value: 'assistant' as const, label: t('Assistant endpoint', '助手端点') },
  ]
  const assigned = (p: ModelProvider) => sources.filter(s => settings[s.value]?.provider === p.id)
  const existing = draft?.id ? providers.find(p => p.id === draft.id) : undefined
  const inUse = existing ? assigned(existing) : []
  const keepKey = existing?.api_key_set && (!draft?.base_url.trim() || draft.base_url.trim() === existing.base_url)
  const canFetch = Boolean((draft?.base_url.trim() || existing?.base_url_redacted) && (draft?.api_key.trim() || keepKey))
  const locked = reloadPending || busy

  function edit(next?: Draft) {
    setFailure('')
    setNotice('')
    setDeleting(false)
    setDraft(next)
  }

  async function send(action: 'list' | 'save' | 'delete') {
    if (locked || active.current || !draft) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setNotice('')
    setFailure('')
    try {
      const endpoint = { id: draft.id, base_url: draft.base_url.trim(), api_key: draft.api_key.trim() }
      if (action === 'list') {
        const reply = await postJson<ProbeReply & { models: string[] }>('/api/settings/providers/models', endpoint,
          { signal: controller.signal })
        if (controller.signal.aborted) return
        if (!reply.ok) return setFailure(modelProbeStatus(reply, language).message)
        const models = reply.models
        if (!models.length) return setFailure(t('No models found. Enter a model manually.', '没有可选模型，请手填模型名称。'))
        setDraft({ ...draft, models, model: models.includes(draft.model) ? draft.model : models[0] })
        return
      }
      const payload = action === 'delete' && draft.id
        ? { provider: { id: draft.id, delete: true } }
        : { provider: { ...endpoint, name: draft.name.trim(),
          models: [...new Set([draft.model.trim(), ...draft.models].filter(Boolean))].slice(0, 500) } }
      const reply = await postJson<SettingsReply>('/api/settings', payload, { signal: controller.signal })
      if (controller.signal.aborted) return
      onSaved(reply)
      edit()
      setNotice(action === 'save' ? t('Provider saved', '已保存服务商') : t('Provider deleted', '已删除服务商'))
    } catch (error) {
      if (controller.signal.aborted) return
      const code = error instanceof ApiError ? asRecord(error.payload)?.error : undefined
      setFailure(code === 'settings-key-required' ? t('Enter a key for the new address.', '请为新地址填写密钥。')
        : code === 'duplicate-provider' ? t('Provider name already exists.', '服务商名称已存在。')
        : code === 'provider-in-use' ? t('Switch linked roles first.', '请先切换使用中的角色。')
        : code === 'invalid-provider-model' ? t('Check the model ID.', '请检查模型名称。')
        : t('Check the address, API key and model, then retry.', '请检查服务地址、API 密钥和模型名称后重试。'))
    } finally {
      active.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return <section className="grid max-w-2xl min-w-0 gap-3" aria-label={t('Model providers', '模型服务商')}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <b className="text-sm">{draft ? draft.id ? t('Edit provider', '编辑服务商') : t('Add provider', '添加服务商')
          : t('Saved providers', '已保存的服务商')}</b>
        {notice && <span role="status" className="ml-2 text-xs text-ok">{notice}</span>}
        {!draft && <p className="mt-0.5 text-xs text-muted">
          {t('Save a provider once, then pick it when editing any role.', '添加一次服务商，即可在编辑各角色模型时一键选用。')}
        </p>}
      </div>
      {!draft && <button type="button" className="btn btn--sm" disabled={locked}
        onClick={() => edit(empty)}>{t('+ Add provider', '＋ 添加服务商')}</button>}
    </div>
    {draft ? <div className="settings__model-row grid gap-2.5 p-3">
      <div className="settings__provider-fields">
        <label className="field">{t('Provider name', '服务商名称')}
          <input className="input" disabled={locked} maxLength={48} value={draft.name} placeholder={t('Enter a provider name', '请输入服务商名称')}
            onChange={e => edit({ ...draft, name: e.target.value })} />
        </label>
        <label className="field">{t('Base URL', '服务地址')}
          <input className="input" disabled={locked} value={draft.base_url}
            placeholder={existing?.base_url_redacted ? t('Saved address is hidden', '已保存的地址已隐藏') : t('Enter the base URL', '请输入服务地址')}
            onChange={e => edit({ ...draft, base_url: e.target.value, models: [], model: '', api_key: '' })} />
        </label>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="field min-w-0 flex-1">{t('API key', 'API 密钥')}
          <input type="password" autoComplete="new-password" className="input" disabled={locked} value={draft.api_key}
            placeholder={keepKey ? t('Saved (leave blank to keep)', '已配置，留空保留') : t('Enter API key', '请输入 API 密钥')}
            onChange={e => edit({ ...draft, api_key: e.target.value })} />
        </label>
        <button className="btn" type="button" disabled={locked || !canFetch}
          onClick={() => void send('list')}>{t('Fetch models', '获取模型')}</button>
      </div>
      <div className="field">
        <label htmlFor="provider-default">{t('Default model', '默认模型')}{draft.models.length > 0 && ' · ' + draft.models.length}</label>
        <ModelSuggestions id="provider-default" label={t('Default model', '默认模型')} value={draft.model}
          placeholder={t('Fetch models or enter an ID manually', '获取模型后选择，或手填模型名称')} options={draft.models}
          disabled={locked} onValueChange={model => edit({ ...draft, model })} />
      </div>
      {draft.id && !!inUse.length && <p className="text-xs text-muted">
        {t('Address and key updates affect ', '地址和密钥的修改将同步到 ')}{inUse.map(s => s.label).join(' / ')}
      </p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {draft.id && !inUse.length && <button className="btn btn--sm mr-auto text-bad" type="button" disabled={locked}
          onClick={() => deleting ? void send('delete') : setDeleting(true)}>
          {deleting ? t('Confirm deletion', '确认删除') : t('Delete provider', '删除服务商')}
        </button>}
        <button className="btn btn--sm" type="button" disabled={locked} onClick={() => edit()}>{t('Cancel', '取消')}</button>
        <button className="btn btn--primary btn--sm" type="button" disabled={locked || !canFetch || !draft.name.trim() || !draft.model.trim()}
          onClick={() => void send('save')}>{t('Save provider', '保存服务商')}</button>
      </div>
    </div> : providers.length > 0 && <div className="grid gap-2">
      {providers.map(p => {
        const linked = assigned(p)
        return <div key={p.id} className="settings__model-row flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5"
          data-provider-id={p.id}>
          <div className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <b className="text-sm">{p.name}</b>
              {p.models.length > 0 && <span className="settings__model-source">
                {t(`${p.models.length} models`, `${p.models.length} 个模型`)}
              </span>}
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
              <span className="font-mono [overflow-wrap:anywhere]">
                {p.base_url || t('Saved address is hidden', '已保存的地址已隐藏')}
              </span>
              {p.models[0] && <span>· {p.models[0]}</span>}
              {linked.length > 0 && <span>· {t('Used by ', '已用于 ')}{linked.map(s => s.label).join(' / ')}</span>}
            </div>
          </div>
          <button type="button" className="btn btn--sm ml-auto" disabled={locked}
            onClick={() => edit({ ...empty, id: p.id, name: p.name, base_url: p.base_url ?? '',
              models: p.models, model: p.models[0] ?? '' })}>{t('Edit', '编辑')}</button>
        </div>
      })}
    </div>}
    {busy && <span role="status" className="text-xs text-muted">{t('Working…', '正在处理…')}</span>}
    {failure && <span role="alert" className="text-xs text-bad">{failure}</span>}
  </section>
}
