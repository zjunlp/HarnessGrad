import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Tooltip } from '../../components/primitives/Feedback'
import Select from '../../components/primitives/Select'
import { getJson, postJson } from '../../core/http'
import { useI18n } from '../../core/preferences'
import { useResource } from '../../core/resources'
import { errorText, requireResult } from './model'
import type { ApiProblem, FileSelection, HistoryRound, Source } from './model'

type AssistantDriver = {
  kind: string
  configured: boolean
  supported: boolean
  detail?: string
  session_supported?: boolean
}
type AssistantReceipt = ApiProblem & {
  candidate?: string | null
  changed?: string[]
  diff?: string
  message?: string
  syntax?: Record<string, string>
  continued?: boolean
  assistant?: { kind: string; session_supported?: boolean; notice?: string }
}
type Message = {
  id: number
  role: 'user' | 'assistant'
  text: string
  source: string
  selection?: FileSelection
  receipt?: AssistantReceipt
  elapsed?: number
}
type AssistantProps = {
  source: Source | null
  selection: FileSelection | null
  history: HistoryRound[]
  attached: boolean
  busy: boolean
  dirty: boolean
  revision: number
  onCandidate: (candidate: string, source: Source, revision: number) => void
}

const editorKinds = ['codex', 'dsh', 'opencode', 'miniswe', 'openclaw']

function historyText(history: HistoryRound[]) {
  return history.map(({ round, files, added, removed, patch }) =>
    `### r${round}: ${files.join(', ')} (+${added}/-${removed})\n${(patch || '').split('\n').slice(0, 40).join('\n')}`)
    .join('\n\n')
}

export function AssistantPanel({ source, selection, history, attached, busy, dirty, revision, onCandidate }: AssistantProps) {
  const { t } = useI18n()
  const capabilities = useResource<{ assistants?: AssistantDriver[] }>('/api/workbench/capabilities', {
    load: (path, signal) => getJson(path, { signal, cache: 'no-store' }),
  })
  const drivers = capabilities.loading || capabilities.refreshing || capabilities.error || !capabilities.data
    ? null : capabilities.data.assistants ?? []
  const capabilityError = Boolean(capabilities.error)
  const [kind, setKind] = useState('codex')
  const [notices, setNotices] = useState<Record<string, string>>({})
  const [instruction, setInstruction] = useState('')
  const [messages, setMessages] = useState<Message[]>([])
  const [started, setStarted] = useState<number | null>(null)
  const [elapsed, setElapsed] = useState(0)
  const kindInput = useRef<HTMLButtonElement | HTMLSelectElement>(null)
  const thread = useRef<HTMLDivElement>(null)
  const activeRequest = useRef<AbortController | null>(null)
  const messageId = useRef(0)

  useLayoutEffect(() => {
    if (!capabilities.data) return
    const { assistants = [] } = capabilities.data
    setKind((current) => assistants.some((row) => row.kind === current && row.configured && row.supported)
      ? current : assistants.find((row) => row.configured && row.supported)?.kind ?? current)
  }, [capabilities.data])

  useLayoutEffect(() => () => activeRequest.current?.abort(), [])

  useEffect(() => {
    if (started === null) return
    const timer = window.setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [started])

  useEffect(() => {
    if (thread.current) thread.current.scrollTop = thread.current.scrollHeight
  }, [messages, started])

  const driver = drivers?.find((row) => row.kind === kind)
  const canSend = source?.kind === 'candidate' && !busy && started === null && driver?.configured && driver.supported
  const canAttach = !dirty && Boolean(selection)
  const canRefresh = capabilityError || drivers?.length === 0 || drivers?.some((row) => row.supported && !row.configured)
  const refreshLabel = t('Refresh availability', '刷新可用状态')
  const driverStatus = notices[kind] ?? driver?.detail ?? (
    capabilityError
      ? t('Editor configuration could not be loaded.', '无法读取编辑器配置。')
      : drivers === null
        ? t('Checking editor configuration…', '正在读取编辑器配置…')
        : t('Configure an assistant in Settings to use it here.', '请先在设置中配置助手。')
  )

  function addMessage(message: Omit<Message, 'id'>) {
    const id = ++messageId.current
    setMessages((current) => [...current, { ...message, id }])
  }

  async function send(text: string) {
    const prompt = text.trim()
    if (!prompt || !source || !canSend || activeRequest.current) return
    const controller = new AbortController()
    activeRequest.current = controller
    const origin = source
    const originRevision = revision
    const selected = canAttach ? selection : null
    const time = Date.now()
    addMessage({ role: 'user', text: prompt, source: origin.id, selection: selected ?? undefined })
    setInstruction('')
    setElapsed(0)
    setStarted(time)
    try {
      const context = attached && history.length
        ? `${prompt}\n\n## ${t('Harness round history', '这个 Harness 的轮次历史')}\n${historyText(history)}`
        : prompt
      const receipt = requireResult(await postJson<AssistantReceipt>('/api/workbench/edit', {
        name: origin.name, kind, instruction: context, selection: selected,
      }, { signal: controller.signal }))
      if (controller.signal.aborted) return
      const notice = receipt.assistant?.notice
      const receiptKind = receipt.assistant?.kind
      if (receiptKind && notice) setNotices((current) => ({ ...current, [receiptKind]: notice }))
      const count = receipt.changed?.length ?? 0
      addMessage({
        role: 'assistant', source: origin.id, receipt, elapsed: Math.round((Date.now() - time) / 1000),
        text: receipt.message || (count
          ? t(`Files changed: ${count}`, `改动了 ${count} 个文件。`)
          : t('This turn produced no file changes.', '这一轮没有改动文件。')),
      })
      if (receipt.candidate) onCandidate(receipt.candidate, origin, originRevision)
    } catch (error) {
      if (!controller.signal.aborted) addMessage({ role: 'assistant', source: origin.id, text: errorText(error) })
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null
        if (!controller.signal.aborted) setStarted(null)
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void send(instruction)
  }

  function refreshCapabilities() {
    kindInput.current?.focus({ preventScroll: true })
    setNotices({})
    capabilities.refresh()
  }

  return <aside id="assistant-panel" aria-labelledby="assistant-heading" className="card flex min-w-0 flex-col gap-3 p-4">
    <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
      <h2 id="assistant-heading" className="m-0 font-semibold">{t('Assistant', '助手')}</h2>
      <Select id="kind" ref={kindInput} className="input w-full max-w-44 justify-self-end"
        aria-label={t('Assistant driver', '助手驱动')} value={kind} onValueChange={setKind}
        options={editorKinds.map((name) => {
          const row = drivers?.find((driver) => driver.kind === name)
          const detail = !row ? undefined : !row.supported ? t('Unavailable', '不可用')
            : !row.configured ? t('Not configured', '未配置') : undefined
          return { value: name, label: name, detail, disabled: !row?.configured || !row.supported }
        })} />
    </div>
    <div className="grid h-10 grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
      <p id="assistant-capability-status" className="m-0 max-h-full overflow-auto break-words text-xs text-muted" role="status">{driverStatus}</p>
      {canRefresh && <Tooltip description={refreshLabel} align="end">
        <button type="button" className="btn btn--sm btn--ghost size-7 p-0"
          aria-label={refreshLabel} disabled={started !== null} onClick={refreshCapabilities}>
          <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24"
            fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 12a9 9 0 0 1 15.4-6.4L21 8m0-5v5h-5M21 12a9 9 0 0 1-15.4 6.4L3 16m0 5v-5h5" />
          </svg>
        </button>
      </Tooltip>}
    </div>
    <div id="thread" ref={thread} role="log" tabIndex={0} aria-label={t('Assistant messages', '助手消息')}
      className="overflow-auto overscroll-contain">
      {messages.length === 0 && <p className="m-0 text-muted">{t(
        'Ask a question or describe a change. The assistant works on a separate candidate.',
        '可以提问，也可以描述想改的地方。助手会在单独的候选中修改。')}</p>}
      <ol className="m-0 grid list-none gap-3 p-0">
        {messages.map((message, index) => {
          const { receipt } = message
          return <li key={message.id} className="min-w-0 rounded-lg border border-line p-2.5">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="font-semibold">{message.role === 'user' ? t('You', '你') : t('Assistant', '助手')}</span>
              {message.elapsed !== undefined && <time className="text-xs text-muted tabular-nums"
                dateTime={`PT${message.elapsed}S`}>{t(`${message.elapsed}s`, `${message.elapsed} 秒`)}</time>}
              {receipt?.continued && <span className="rounded bg-inset px-1.5 text-xs text-muted">
                {t('Continued once', '自动续跑一轮')}
              </span>}
            </div>
            {message.selection && <p className="m-0 mt-1 break-all font-mono text-xs text-muted">{message.selection.path}:{message.selection.from}–{message.selection.to}</p>}
            <p className="m-0 mt-1 whitespace-pre-wrap break-words">{message.text}</p>
            {receipt?.candidate && <p className="m-0 mt-1 break-words text-xs text-muted">{t('New candidate', '新候选')} <code>{receipt.candidate}</code></p>}
            {receipt?.diff && <details className="mt-2">
              <summary className="cursor-pointer">{t('View changes', '查看改动')}</summary>
              {!!receipt.changed?.length && <p className="my-1 break-words text-xs text-muted">{receipt.changed.join(', ')}</p>}
              <pre className="my-2 max-h-56 overflow-auto rounded border border-line bg-inset p-2 text-xs">{receipt.diff}</pre>
            </details>}
            {receipt?.syntax && Object.entries(receipt.syntax).map(([path, result]) =>
              <p className="m-0 break-words text-xs text-muted" key={path}>{path}: {result}</p>)}
            {receipt && !receipt.changed?.length && index === messages.length - 1 && source?.id === message.source
              && <button type="button" className="btn mt-2" disabled={!canSend} onClick={() => void send(t(
                'Continue applying the requested change and summarize which files changed.',
                '请继续执行之前要求的改动，并说明修改了哪些文件。'))}>{t('Continue', '继续')}</button>}
          </li>
        })}
      </ol>
    </div>
    <form onSubmit={submit} className="grid gap-2">
      <div id="chips" className="min-h-4 break-words text-xs text-muted">
        {!source || source.kind !== 'candidate'
          ? t('Open or save a candidate to use the assistant.', '请打开或另存为候选后使用助手。')
          : dirty
            ? selection
              ? t('Save a candidate to attach the selected lines.', '保存为候选后即可附上所选行。')
              : t('The assistant reads the saved candidate.', '助手读取的是已保存的候选。')
            : selection && <code>{selection.path}:{selection.from}–{selection.to}</code>}
      </div>
      <textarea id="instruction" className="input w-full min-w-0 resize-y" rows={3} aria-label={t('Message to the assistant', '发给助手的消息')}
        placeholder={t('Describe what you want to change', '描述想改的地方')} value={instruction} onChange={(event) => setInstruction(event.target.value)} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span id="send-state" className="inline-flex items-baseline gap-2 text-xs">
          <span role="status" className="font-medium">{started !== null && t('Assistant is working', '助手处理中')}</span>
          {started !== null && <time className="text-muted tabular-nums"
            dateTime={`PT${elapsed}S`}>{t(`${elapsed}s`, `${elapsed} 秒`)}</time>}
        </span>
        <button id="send" className="btn btn--primary ml-auto" type="submit" disabled={!canSend || !instruction.trim()}>{t('Send', '发送')}</button>
      </div>
    </form>
  </aside>
}
