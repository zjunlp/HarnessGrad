import { useEffect, useRef, useState } from 'react'
import { ModelSuggestions } from '../components/primitives/ModelSuggestions'
import Select from '../components/primitives/Select'
import { ApiError, asRecord, postJson } from '../core/http'
import { modelProbeStatus } from '../core/modelCapabilities'
import { useI18n } from '../core/preferences'
import { roles } from './DomainModelSettings'
import type { DomainModelSide, ModelProvider, ModelSide, ProbeReply, SettingsReply } from './ModelProfileFields'

type Draft = {
  id?: string
  name: string
  base_url: string
  api_key: string
  models: string[]
  model: string
}
type Target = DomainModelSide | 'all'
const empty: Draft = { name: '', base_url: '', api_key: '', models: [], model: '' }

export default function ModelProviders({ settings, assistant, focusSide, disabled, onSaved }: {
  settings: SettingsReply
  assistant: boolean
  focusSide?: DomainModelSide
  disabled: boolean
  onSaved: (reply: SettingsReply, applied: ModelSide[]) => void
}) {
  const { t, language } = useI18n()
  const providers = settings.providers ?? []
  const [target, setTarget] = useState<Target>(focusSide ?? 'all')
  const [choice, setChoice] = useState<{ id: string; model: string }>()
  const [draft, setDraft] = useState<Draft>()
  const [failure, setFailure] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  useEffect(() => { setTarget(focusSide ?? 'all') }, [focusSide])

  const labels = roles.map(role => ({ value: role.side, label: t(...role.label) }))
  const sources = [...labels, { value: 'assistant' as const, label: t('Harness editor', '编辑 Harness') }]
  const sides: ModelSide[] = assistant ? ['assistant'] : target === 'all' ? roles.map(r => r.side) : [target]
  const linked = settings[sides[0]]?.provider
  const selected = providers.find(p => p.id === (draft?.id ?? choice?.id ?? linked)) ?? providers[0]
  const assigned = (p: ModelProvider) => sources.filter(s => settings[s.value]?.provider === p.id)
  const models = (p: ModelProvider) => [...new Set([...p.models,
    ...assigned(p).map(s => settings[s.value]?.model ?? '').filter(Boolean)])]
  const model = selected && choice?.id === selected.id ? choice.model
    : selected && linked === selected.id ? settings[sides[0]]?.model ?? '' : selected?.models[0] ?? ''
  const applied = selected && sides.every(side =>
    settings[side]?.provider === selected.id && settings[side]?.model === model.trim())
  const replacesEndpoint = sides.some(side => settings[side]?.api_key_set && !settings[side]?.provider)
  const inUse = selected ? assigned(selected) : []
  const existing = draft?.id ? selected : undefined
  const keepKey = existing?.api_key_set && (!draft?.base_url.trim() || draft.base_url.trim() === existing.base_url)
  const canFetch = Boolean((draft?.base_url.trim() || existing?.base_url_redacted) && (draft?.api_key.trim() || keepKey))
  const locked = disabled || busy
  const modelLabel = t('Select or enter a model', '选择或输入模型')

  function edit(next?: Draft) {
    setFailure('')
    setNotice('')
    setDeleting(false)
    setDraft(next)
  }

  async function send(action: 'list' | 'save' | 'delete' | 'apply') {
    if (locked || active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setNotice('')
    setFailure('')
    try {
      const endpoint = draft && { id: draft.id,
        base_url: draft.base_url.trim(), api_key: draft.api_key.trim() }
      if (action === 'list' && draft) {
        const reply = await postJson<ProbeReply & { models: string[] }>('/api/settings/providers/models', endpoint,
          { signal: controller.signal })
        if (controller.signal.aborted) return
        if (!reply.ok) return setFailure(modelProbeStatus(reply, language).message)
        const models = reply.models
        if (!models.length) return setFailure(t('No models found. Enter a model manually.', '没有可选模型，请手填模型名称。'))
        setDraft({ ...draft, models, model: models.includes(draft.model) ? draft.model : models[0] })
        return
      }
      let payload
      if (action === 'apply') {
        payload = Object.fromEntries(sides.map(side => [side, { provider: selected.id, model: model.trim() }]))
      } else if (action === 'delete' && draft?.id) {
        payload = { provider: { id: draft.id, delete: true } }
      } else if (action === 'save' && draft) {
        const models = [...new Set([draft.model.trim(), ...draft.models])].slice(0, 500)
        payload = { provider: { ...endpoint, name: draft.name.trim(), models } }
      } else return
      const reply = await postJson<SettingsReply>('/api/settings', payload, { signal: controller.signal })
      if (controller.signal.aborted) return
      onSaved(reply, action === 'apply' ? sides : [])
      if (action !== 'apply') {
        const saved = action === 'save' ? reply.providers?.find(p => p.name === draft?.name.trim()) : undefined
        setChoice(saved ? { id: saved.id, model: saved.models[0] ?? '' } : undefined)
        edit()
        setNotice(saved ? t('Provider saved', '已保存服务商') : t('Provider deleted', '已删除服务商'))
      }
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

  return <section className="settings__providers grid min-w-0 gap-2.5" aria-label={t('Model providers', '模型服务商')}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <b className="text-sm">{draft ? draft.id ? t('Edit provider', '编辑服务商') : t('Add provider', '添加服务商')
          : t('Providers', '服务商')}</b>
        <span role="status" className="ml-2 text-xs text-ok">{notice}</span>
        {!selected && !draft && <p className="mt-1 text-xs text-muted">{t('Save one endpoint and reuse it across roles.', '地址和密钥只填一次，所有角色都能复用。')}</p>}
      </div>
      {!draft && <div className="flex gap-2">
        {selected && <button type="button" className="btn btn--sm" disabled={locked}
          onClick={() => edit({ ...empty, id: selected.id, name: selected.name, base_url: selected.base_url ?? '',
            models: selected.models, model: selected.models[0] ?? '' })}>{t('Manage', '管理')}</button>}
        <button type="button" className="btn btn--sm" disabled={locked}
          onClick={() => edit(empty)}>{t('+ Add provider', '＋ 添加服务商')}</button>
      </div>}
    </div>
    {draft ? <>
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
    </> : selected && <>
      <div className="flex flex-wrap gap-1.5">
        {providers.map(p => <button key={p.id} type="button" disabled={locked} className="btn btn--sm settings__provider"
          aria-pressed={selected.id === p.id} onClick={() => {
            setChoice({ id: p.id, model: models(p)[0] ?? '' })
            setNotice('')
            setFailure('')
          }}>{p.name}</button>)}
      </div>
      <div className="settings__provider-apply">
        <ModelSuggestions id="provider-model" label={modelLabel} value={model} options={models(selected)}
          disabled={locked} placeholder={modelLabel}
          onValueChange={model => { setChoice({ id: selected.id, model }); setFailure(''); setNotice('') }} />
        {!assistant && <Select id="provider-target" aria-label={t('Apply to', '应用范围')} disabled={locked}
          value={target} onValueChange={value => { setTarget(value as Target); setNotice(''); setFailure('') }}
          options={[{ value: 'all', label: t('All four roles', '全部 4 个角色') }, ...labels]} />}
        <button type="button" className="btn btn--primary" disabled={locked || !model.trim() || applied}
          onClick={() => void send('apply')}>{applied ? t('Applied', '已应用') : assistant ? t('Apply to editor', '应用到编辑 Harness') : t('Apply', '应用')}</button>
      </div>
      {replacesEndpoint && <p className="text-xs text-muted">
        {t('Applying replaces the independent endpoints for the selected roles.',
          '应用后会替换所选角色的独立端点。')}
      </p>}
    </>}
    {busy && <span role="status" className="text-xs text-muted">{t('Working…', '正在处理…')}</span>}
    {failure && <span role="alert" className="text-xs text-bad">{failure}</span>}
  </section>
}
