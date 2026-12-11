import { useEffect, useRef, useState } from 'react'
import { FieldLabel, Skeleton } from '../components/primitives/Feedback'
import SegmentedControl from '../components/primitives/SegmentedControl'
import Select from '../components/primitives/Select'
import { useToast } from '../components/primitives/Toast'
import { ApiError, asRecord, postJson } from '../core/http'
import { modelProbeStatus, nativeSearchStatus, type DomainModelReadiness } from '../core/modelCapabilities'
import { useI18n } from '../core/preferences'
import ModelProfileFields, {
  modelFieldId, ModelStatusMessage, ModelSummary, profileDraft,
  type DomainModelSide, type ModelDraft, type ModelField, type ModelFieldErrors, type ModelProfile,
  type ModelProfileMode, type ProbeReply, type SettingsReply, type WorkflowWireApi,
} from './ModelProfileFields'

type Translate = ReturnType<typeof useI18n>['t']
type ProfilePayload = (ModelDraft & { wire_api?: WorkflowWireApi }) | { mode: Exclude<ModelProfileMode, 'custom'> }
type ProfileAction = 'test' | 'test_search' | 'save'
type Result = { kind: 'tested' | 'search_tested'; reply: ProbeReply } | { kind: 'saved' } | { kind: 'save_failed'; code: unknown }
type Feedback = { side: DomainModelSide; result: Result }
type EditDraft = { mode: ModelProfileMode; fields: ModelDraft; wireApi: WorkflowWireApi }
type StatusMessage = { message: string; detail?: string }

const roles: readonly {
  side: DomainModelSide
  status: keyof Omit<DomainModelReadiness, 'web_search'>
  label: readonly [string, string]
}[] = [
  { side: 'customization', status: 'workflow', label: ['Customization workflow model', '定制流程模型'] },
  { side: 'domain_actor', status: 'actor', label: ['Answer model', '答题模型'] },
  { side: 'domain_judge', status: 'judge', label: ['Scoring model', '评分模型'] },
  { side: 'domain_judge_review', status: 'judge_review', label: ['Review model', '复评模型'] },
]

const protocolOptions: { value: WorkflowWireApi; label: string }[] = [
  { value: 'openai-completions', label: 'Chat Completions' },
  { value: 'openai-responses', label: 'Responses' },
]

function resultMessage(result: Result | undefined, t: Translate, language: ReturnType<typeof useI18n>['language']): StatusMessage | undefined {
  if (!result) return undefined
  if (result.kind === 'saved') return { message: t('Saved', '已保存') }
  if (result.kind === 'save_failed') return {
    message: result.code === 'settings-key-required'
      ? t('Enter an API key for the new address.', '请为新的服务地址填写 API 密钥。')
      : t('Could not save the model settings.', '无法保存模型设置。'),
  }
  if (result.kind === 'search_tested') return nativeSearchStatus(result.reply.native_search, language, result.reply)

  const status = modelProbeStatus(result.reply, language)
  const installation = result.reply.installation
  if (!installation?.version) return status
  const adapter = installation.adapter_version ? t(`adapter ${installation.adapter_version}`, `适配器 ${installation.adapter_version}`) : ''
  const tested = t(`Tested Codex ${installation.version}`, `已测试 Codex ${installation.version}`)
  const installationDetail = adapter ? `${tested} (${adapter})` : tested
  return { ...status, detail: [status.detail, installationDetail].filter(Boolean).join(' / ') }
}

function inheritanceLabel(side: DomainModelSide, t: Translate) {
  return side === 'domain_judge_review' ? t('Inherit the scoring model', '沿用评分模型')
    : t('Inherit the workflow model', '沿用定制流程模型')
}

function resultTone(result?: Result) {
  if (!result) return undefined
  if (result.kind === 'search_tested' && result.reply.native_search?.state === 'not_observed') return undefined
  return result.kind === 'saved' || ((result.kind === 'tested' || result.kind === 'search_tested') && result.reply.ok) ? 'ok' : 'bad'
}

function ProfileEditor({ side, label, profile, draft, visible, busy, status, tone, nativeProbe, onCancel, onAction, onEdit }: {
  side: DomainModelSide
  label: string
  profile: ModelProfile | undefined
  draft: EditDraft
  visible: boolean
  busy: boolean
  status: StatusMessage | undefined
  tone: 'ok' | 'bad' | undefined
  nativeProbe: boolean
  onCancel: () => void
  onAction: (kind: ProfileAction, payload: ProfilePayload) => void
  onEdit: (draft: EditDraft) => void
}) {
  const { t } = useI18n()
  const form = useRef<HTMLFormElement>(null)
  const [touched, setTouched] = useState<Partial<Record<ModelField, boolean>>>({})
  const [attempted, setAttempted] = useState(false)
  const { mode, fields, wireApi } = draft
  useEffect(() => {
    form.current?.parentElement?.scrollIntoView({ block: 'nearest' })
  }, [mode])
  const options = [
    { value: 'custom', label: t('Custom endpoint', '自定义端点') },
    { value: 'server', label: t('Server configuration', '服务端配置') },
    ...(side === 'domain_judge' || side === 'domain_judge_review'
      ? [{ value: 'inherit', label: inheritanceLabel(side, t) }] : []),
  ]
  const payload: ProfilePayload = mode === 'custom'
    ? { base_url: fields.base_url.trim(), model: fields.model.trim(), api_key: fields.api_key.trim(),
      ...(side === 'customization' ? { wire_api: wireApi } : {}) }
    : { mode }
  const changedAddress = 'base_url' in payload && Boolean(payload.base_url && profile?.api_key_set
    && payload.base_url !== profile.base_url)
  const required = { base_url: !profile?.base_url_redacted, model: true, api_key: !profile?.api_key_set || changedAddress }
  const errors: ModelFieldErrors = {}
  if ('base_url' in payload) {
    if (required.base_url && !payload.base_url) errors.base_url = t('Enter the service address.', '请填写服务地址。')
    if (!payload.model) errors.model = t('Enter the model name.', '请填写模型名称。')
    if (required.api_key && !payload.api_key) {
      errors.api_key = changedAddress ? t('Enter an API key for the new address.', '请为新的服务地址填写 API 密钥。')
        : t('Enter an API key.', '请填写 API 密钥。')
    }
  }
  const invalidFields = Object.keys(errors) as ModelField[]
  const visibleErrors: ModelFieldErrors = {}
  for (const field of invalidFields) {
    if (attempted || touched[field]) visibleErrors[field] = errors[field]
  }
  const submit = (kind: ProfileAction) => {
    if (busy) return
    if (invalidFields.length) {
      setAttempted(true)
      form.current?.querySelector<HTMLElement>(`#${modelFieldId(side, invalidFields[0])}`)?.focus()
      return
    }
    onAction(kind, payload)
  }

  return <form ref={form} id={`sh-${side}-form`} aria-label={label} className="settings__model-editor grid gap-2.5"
    onSubmit={event => {
      event.preventDefault()
      submit('save')
    }}>
    <SegmentedControl id={`sh-${side}-mode`} label={t('Configuration source', '配置来源')} selection={mode}>
      {options.map(option => <button key={option.value} type="button" className="btn btn--sm"
        value={option.value} aria-pressed={mode === option.value} disabled={busy}
        onClick={() => {
          if (mode !== option.value) {
            setTouched({})
            setAttempted(false)
            onEdit({ ...draft, mode: option.value as ModelProfileMode })
          }
        }}>{option.label}</button>)}
    </SegmentedControl>
    {mode === 'custom' && <>
      <ModelProfileFields side={side} profile={profile} draft={fields} disabled={busy} visible={visible}
        keepSavedKey={!changedAddress} required={required} errors={visibleErrors}
        onBlur={field => setTouched(previous => ({ ...previous, [field]: true }))}
        edit={(key, value) => onEdit({ ...draft, fields: { ...fields, [key]: value } })} />
      {side === 'customization' && <div className="field">
        <label htmlFor="sh-customization-wire-api"><FieldLabel>{t('API protocol', 'API 协议')}</FieldLabel></label>
        <Select id="sh-customization-wire-api" value={wireApi} options={protocolOptions} disabled={busy}
          onValueChange={value => onEdit({ ...draft, wireApi: value as WorkflowWireApi })} />
      </div>}
    </>}
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
      <ModelStatusMessage id={`sh-${side}-draft-state`} className="mr-auto" tone={tone} {...status} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn--sm" disabled={busy} onClick={onCancel}>{t('Cancel', '取消')}</button>
        <button type="button" className="btn btn--sm" data-probe={side} disabled={busy}
          onClick={() => submit('test')}>{t('Test model', '测试模型')}</button>
        {nativeProbe && <button type="button" className="btn btn--sm" disabled={busy}
          onClick={() => submit('test_search')}>{t('Test web search', '测试联网搜索')}</button>}
        <button type="submit" className="btn btn--sm btn--primary" id={`sh-${side}-save`}
          disabled={busy}>{t('Save', '保存')}</button>
      </div>
    </div>
  </form>
}

export default function DomainModelSettings({ settings, visible, loadFailed, reloadPending, focusSide, retry, onSaved }: {
  settings: SettingsReply | undefined
  visible: boolean
  loadFailed: boolean
  reloadPending: boolean
  focusSide?: DomainModelSide
  retry: () => void
  onSaved: (settings: SettingsReply) => void
}) {
  const { t, language } = useI18n()
  const notify = useToast()
  const [editing, setEditing] = useState<DomainModelSide | null>(null)
  const [drafts, setDrafts] = useState<Partial<Record<DomainModelSide, EditDraft>>>({})
  const [pending, setPending] = useState<{ side: DomainModelSide; draft: boolean; kind: ProfileAction } | null>(null)
  const [feedback, setFeedback] = useState<(Feedback & { draft: boolean }) | null>(null)
  const active = useRef<AbortController | null>(null)
  const focusAfterClose = useRef<DomainModelSide | null>(null)
  const editButtons = useRef<Partial<Record<DomainModelSide, HTMLButtonElement | null>>>({})
  const current = settings

  useEffect(() => () => active.current?.abort(), [])
  useEffect(() => {
    if (visible && focusSide && current && !loadFailed && !reloadPending && document.activeElement?.id === 'sh-set-close') {
      editButtons.current[focusSide]?.focus()
    }
  }, [current, focusSide, loadFailed, reloadPending, visible])
  useEffect(() => {
    if (editing || pending || !focusAfterClose.current) return
    const button = editButtons.current[focusAfterClose.current]
    focusAfterClose.current = null
    button?.focus()
  }, [editing, pending])

  function closeEditor(side: DomainModelSide) {
    focusAfterClose.current = side
    setEditing(null)
  }

  function discardDraft(side: DomainModelSide) {
    setDrafts(previous => ({ ...previous, [side]: undefined }))
    closeEditor(side)
  }

  async function request(side: DomainModelSide, kind: ProfileAction, profile?: ProfilePayload) {
    if (active.current || reloadPending || !current) return
    const controller = new AbortController()
    active.current = controller
    const draft = Boolean(profile)
    setPending({ side, draft, kind })
    setFeedback(null)
    const testResult = kind === 'test_search' ? 'search_tested' : 'tested'
    try {
      if (kind !== 'save') {
        const reply = await postJson<ProbeReply>('/api/settings/test', {
          side, ...profile, ...(kind === 'test_search' ? { check: 'native_search' } : {}),
        },
          { signal: controller.signal })
        if (!controller.signal.aborted) setFeedback({ side, draft, result: { kind: testResult, reply } })
      } else {
        const reply = await postJson<SettingsReply>('/api/settings', { [side]: profile },
          { signal: controller.signal })
        if (!controller.signal.aborted) {
          onSaved(reply)
          discardDraft(side)
          setFeedback({ side, draft: false, result: { kind: 'saved' } })
          const label = roles.find(role => role.side === side)?.label
          if (label) notify(t(`${label[0]} saved`, `已保存${label[1]}`), 'ok')
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const payload = error instanceof ApiError ? asRecord(error.payload) : undefined
        const code = payload?.error === 'api-key-required-for-different-base-url' ? payload.error : payload?.code
        const result: Result = kind !== 'save'
          ? { kind: testResult, reply: { ...(payload as ProbeReply | undefined), ok: false,
            code: typeof code === 'string' ? code : undefined } }
          : { kind: 'save_failed', code: payload?.error }
        setFeedback({ side, draft, result })
      }
    } finally {
      active.current = null
      if (!controller.signal.aborted) setPending(null)
    }
  }

  if (loadFailed) return <div className="error flex flex-wrap items-center gap-3">
    <span role="status">{t('Could not load model settings.', '无法载入模型设置。')}</span>
    <button className="btn btn--sm" type="button" onClick={retry}>{t('Retry', '重试')}</button>
  </div>
  if (!current) return <Skeleton label={t('Loading settings…', '正在载入设置…')} />

  function renderRow(role: typeof roles[number]) {
    const { side } = role
    const label = t(...role.label)
    const effective = current?.domain_models?.[role.status]
    const profile = current?.[side]
    const origin = effective?.source === 'saved' ? t('Saved in Console', 'Console 配置')
      : effective?.source === 'inherited' ? inheritanceLabel(side, t)
        : effective?.source === 'server' ? t('Server configuration', '服务端配置') : undefined
    const state = effective?.ready ? 'ready' : effective?.model || profile?.api_key_set || profile?.base_url ? 'incomplete' : 'unset'
    const isOpen = editing === side
    const result = feedback?.side === side ? feedback.result : undefined
    const editorResult = feedback?.draft ? result : undefined
    const rowResult = feedback?.draft ? undefined : result
    const working = pending?.side === side ? { message: pending?.kind === 'test_search'
      ? t('Testing web search…', '正在测试联网搜索…') : t('Working…', '正在处理…') } : undefined
    const editorStatus = (pending?.draft ? working : undefined) ?? resultMessage(editorResult, t, language)
    const rowStatus = (!pending?.draft ? working : undefined) ?? resultMessage(rowResult, t, language)
    const rowTone = resultTone(rowResult)
    const native = side === 'customization' ? current?.native_search : undefined
    const nativeCapability = native && nativeSearchStatus(native, language)
    const protocol = side === 'customization' && protocolOptions.find(option => option.value === profile?.wire_api)?.label
    const draft: EditDraft = drafts[side] ?? {
      mode: effective?.ready ? profile?.mode ?? 'server' : 'custom', fields: profileDraft(profile),
      wireApi: profile?.wire_api ?? 'openai-completions',
    }
    return <div key={side} className="settings__model-row" data-model-side={side} role="group" aria-label={label}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5">
        <div className="grid min-w-0 gap-1">
          <ModelSummary label={label} state={state} source={state === 'unset' ? undefined : origin} model={effective?.model} />
          {(protocol || nativeCapability) && <div className="ml-4 flex flex-wrap gap-x-2 text-xs text-muted">
            {protocol && <span>{protocol}</span>}
            {nativeCapability && <span id="sh-customization-native-capability">{nativeCapability.message}
              {nativeCapability.detail && ` (${nativeCapability.detail})`}</span>}
          </div>}
          <ModelStatusMessage id={`sh-${side}-state`} className="ml-4" tone={rowTone} {...rowStatus} />
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!isOpen && drafts[side] && <span className="text-xs text-warn">{t('Unsaved', '未保存')}</span>}
          {!isOpen && state === 'ready' && <button className="btn btn--sm" type="button" data-probe={side}
            disabled={Boolean(pending) || reloadPending} onClick={() => void request(side, 'test')}>{t('Test model', '测试模型')}</button>}
          {!isOpen && native && <button className="btn btn--sm" type="button" aria-describedby="sh-customization-native-capability"
            disabled={Boolean(pending) || reloadPending || native.state !== 'ready'}
            onClick={() => void request(side, 'test_search')}>{t('Test web search', '测试联网搜索')}</button>}
          <button type="button" className="btn btn--sm" data-edit={side} disabled={Boolean(pending) || reloadPending}
            ref={button => { editButtons.current[side] = button }}
            aria-expanded={isOpen} aria-controls={isOpen ? `sh-${side}-form` : undefined}
            onClick={() => {
              setFeedback(null)
              if (isOpen) closeEditor(side)
              else setEditing(side)
            }}>{isOpen ? t('Collapse', '收起') : t('Edit', '编辑')}</button>
        </div>
      </div>
      {isOpen && <ProfileEditor label={label} side={side} profile={profile} draft={draft} visible={visible} busy={pending !== null || reloadPending}
        nativeProbe={Boolean(native)} status={editorStatus} tone={resultTone(editorResult)} onEdit={draft => {
          setDrafts(previous => ({ ...previous, [side]: draft }))
          setFeedback(null)
        }} onCancel={() => discardDraft(side)}
        onAction={(kind, payload) => void request(side, kind, payload)} />}
    </div>
  }

  return <div className="grid max-w-2xl gap-3">
    {roles.slice(0, 2).map(renderRow)}
    <div className="settings__model-group" role="group" aria-label={t('Scoring and review', '评分与复评')}>
      {roles.slice(2).map(renderRow)}
    </div>
  </div>
}
