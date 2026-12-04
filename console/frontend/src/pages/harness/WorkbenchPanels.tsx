import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import Select from '../../components/Select'
import { ApiError, getJson, postJson } from '../../core/http'
import { useI18n } from '../../core/preferences'
import { errorText, sourceRound } from './model'
import type { FileSelection, HistoryRound, Patch, Source } from './model'

type HistoryProps = {
  source: Source
  history: HistoryRound[]
  loading: boolean
  loadError: string
  attached: boolean
  onAttached: (value: boolean) => void
  onPatch: (patch: Patch) => void
}

type ApiProblem = { error?: string; detail?: string }
type RangeDiff = ApiProblem & {
  from: number
  to: number
  files: string[]
  added: number
  removed: number
  diff: string
}
type VerdictChange = { task: string; direction: string }
type RoundComparison = ApiProblem & {
  a: { n: number }
  b: { n: number }
  changed: number
  lost: VerdictChange[]
  gained: VerdictChange[]
  only_in_a: string[]
  only_in_b: string[]
}

function requireResult<T extends ApiProblem>(payload: T): T {
  if (payload.error) throw new ApiError(200, payload)
  return payload
}

export function HistoryPanel({ source, history, loading, loadError, attached, onAttached, onPatch }: HistoryProps) {
  const { t } = useI18n()
  const origin = sourceRound(source)
  const rounds = history.map(({ round }) => round)
  const roundOptions = rounds.map((round) => ({ value: round, label: `r${round}` }))
  const [from, setFrom] = useState<number>()
  const [to, setTo] = useState<number>()
  const first = from ?? rounds[0]
  const last = to ?? rounds.at(-1)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const activeRequest = useRef<AbortController | null>(null)

  useLayoutEffect(() => () => activeRequest.current?.abort(), [source.id])

  function openRound(row: HistoryRound) {
    activeRequest.current?.abort()
    setPending(false)
    setError('')
    onPatch({
      title: t(`Changes in r${row.round}`, `r${row.round} 的改动`),
      text: row.patch || t('No patch recorded for this round.', '这一轮没有记录补丁。'),
    })
  }

  async function requestPatch(load: (signal: AbortSignal) => Promise<Patch>) {
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    setPending(true)
    setError('')
    try {
      const patch = await load(controller.signal)
      if (!controller.signal.aborted) onPatch(patch)
    } catch (problem) {
      if (!controller.signal.aborted) setError(errorText(problem))
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null
        if (!controller.signal.aborted) setPending(false)
      }
    }
  }

  function diffRange() {
    if (!origin || first === undefined || last === undefined || first >= last) return
    const query = new URLSearchParams({ from: String(first), to: String(last) })
    void requestPatch(async (signal) => {
      const result = requireResult(await getJson<RangeDiff>(`/api/runs/${encodeURIComponent(origin.run)}/range-diff?${query}`, { signal }))
      const title = t(`Changes from r${result.from} to r${result.to}`, `r${result.from} → r${result.to} 的净改动`)
      const summary = `${result.files.join(', ')}  +${result.added}/−${result.removed}`
      return { title, text: result.diff ? `${summary}\n\n${result.diff}` : t('No changes in this range.', '这两轮之间没有改动。') }
    })
  }

  function compareVerdicts() {
    if (!origin) return
    const query = new URLSearchParams({ with: origin.run, round: '0', round_b: String(origin.round) })
    void requestPatch(async (signal) => {
      const result = requireResult(await getJson<RoundComparison>(`/api/runs/${encodeURIComponent(origin.run)}/compare?${query}`, { signal }))
      const list = (rows: VerdictChange[]) => rows.slice(0, 40)
        .map(({ task, direction }) => `  ${task}  ${direction}`).join('\n') || t('  None', '  无')
      const title = t(`Task outcomes from r0 to r${origin.round}`, `r0 → r${origin.round} 的逐题对照`)
      const onlyBefore = result.only_in_a ?? []
      const onlyAfter = result.only_in_b ?? []
      const text = [
        `r0 (n=${result.a.n}) → r${origin.round} (n=${result.b.n})`,
        t(`${result.gained.length} improved, ${result.lost.length} regressed, ${result.changed} changed`,
          `${result.gained.length} 题涨分，${result.lost.length} 题掉分，${result.changed} 题有变化`),
        '', t('Improved', '涨分'), list(result.gained), '', t('Regressed', '掉分'), list(result.lost),
        onlyBefore.length ? `\n${t('Only in r0', '只在 r0 里')}: ${onlyBefore.slice(0, 10).join(', ')}` : '',
        onlyAfter.length ? `\n${t(`Only in r${origin.round}`, `只在 r${origin.round} 里`)}: ${onlyAfter.slice(0, 10).join(', ')}` : '',
      ].join('\n').trim()
      return { title, text }
    })
  }

  return <section id="history-panel" data-panel="history" className="grid gap-3">
    <p id="history-hint" className="m-0 break-words text-muted" role={loadError ? 'alert' : 'status'}>
      {loading ? t('Loading round history…', '正在读取轮次历史…')
        : loadError ? t(`History could not be loaded: ${loadError}`, `无法读取轮次历史：${loadError}`)
        : origin && history.length ? `${origin.run} · r${rounds[0]}–r${rounds.at(-1)}`
        : t('No saved round patches for this source.', '这个来源没有已保存的轮次补丁。')}
    </p>
    {!!history.length && <>
      <ul id="history-list" className="m-0 grid list-none gap-1 p-0">
        {history.map((row) => <li key={row.round}>
          <button type="button" className="btn w-full min-w-0 justify-start text-left" data-round={row.round} onClick={() => openRound(row)}>
            <span className="shrink-0 font-mono">r{row.round}</span>
            <span className="min-w-0 flex-1 truncate" title={row.files.join(', ')}>{row.files.join(', ') || '—'}</span>
            <span className="shrink-0 font-mono">+{row.added}/−{row.removed}</span>
          </button>
        </li>)}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <Select id="range-from" className="input min-w-0" aria-label={t('First round', '起始轮次')}
          value={first ?? ''} options={roundOptions} onValueChange={(value) => setFrom(Number(value))} />
        <span aria-hidden="true">→</span>
        <Select id="range-to" className="input min-w-0" aria-label={t('Last round', '结束轮次')}
          value={last ?? ''} options={roundOptions} onValueChange={(value) => setTo(Number(value))} />
        <button className="btn" id="range-go" type="button" disabled={pending || first === undefined || last === undefined || first >= last} onClick={diffRange}>
          {t('Compare files', '对比文件')}
        </button>
      </div>
      <label className="flex items-start gap-2">
        <input id="history-attach" type="checkbox" checked={attached} onChange={(event) => onAttached(event.target.checked)} />
        <span>{t('Attach round history to assistant messages', '给助手发送消息时附上轮次历史')}</span>
      </label>
    </>}
    {origin && <button id="compare-go" className="btn justify-self-start" type="button" disabled={pending} onClick={compareVerdicts}>
      {t('Compare task outcomes to r0', '与 r0 逐题对照')}
    </button>}
    {pending && <p className="m-0 text-muted" role="status">{t('Comparing…', '对比中…')}</p>}
    {error && <p className="error m-0 break-words" role="alert">{error}</p>}
  </section>
}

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
  const [drivers, setDrivers] = useState<AssistantDriver[] | null>(null)
  const [capabilityError, setCapabilityError] = useState(false)
  const [capabilityAttempt, setCapabilityAttempt] = useState(0)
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

  useEffect(() => {
    const controller = new AbortController()
    getJson<{ assistants?: AssistantDriver[] }>('/api/workbench/capabilities', { signal: controller.signal, cache: 'no-store' })
      .then(({ assistants = [] }) => {
        if (controller.signal.aborted) return
        setDrivers(assistants)
        setKind((current) => assistants.some((row) => row.kind === current && row.configured && row.supported)
          ? current : assistants.find((row) => row.configured && row.supported)?.kind ?? current)
      })
      .catch(() => { if (!controller.signal.aborted) setCapabilityError(true) })
    return () => controller.abort()
  }, [capabilityAttempt])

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
    setDrivers(null)
    setCapabilityError(false)
    setNotices({})
    setCapabilityAttempt((current) => current + 1)
  }

  return <aside id="assistant-panel" aria-labelledby="assistant-heading" className="card flex min-w-0 flex-col gap-3 p-4">
    <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
      <h2 id="assistant-heading" className="m-0 font-semibold">{t('Assistant', '助手')}</h2>
      <Select id="kind" ref={kindInput} className="input w-full max-w-44 justify-self-end"
        aria-label={t('Assistant driver', '助手驱动')} value={kind} onValueChange={setKind}
        options={editorKinds.map((name) => {
          const row = drivers?.find((driver) => driver.kind === name)
          const suffix = row?.supported
            ? row.configured ? '' : t(' · not configured', ' · 未配置')
            : row ? t(' · unavailable', ' · 不可用') : ''
          return { value: name, label: name + suffix, disabled: !row?.configured || !row.supported }
        })} />
    </div>
    <div className="grid h-10 grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
      <p id="assistant-capability-status" className="m-0 max-h-full overflow-auto break-words text-xs text-muted" role="status">{driverStatus}</p>
      {canRefresh && <button type="button" className="btn btn--sm btn--ghost size-7 p-0"
        aria-label={refreshLabel} title={refreshLabel} disabled={started !== null} onClick={refreshCapabilities}>
        <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24"
          fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 12a9 9 0 0 1 15.4-6.4L21 8m0-5v5h-5M21 12a9 9 0 0 1-15.4 6.4L3 16m0 5v-5h5" />
        </svg>
      </button>}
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
              {message.elapsed !== undefined && <span className="text-xs text-muted">{message.elapsed}s{receipt?.continued ? t(' · continued once', ' · 自动续跑一轮') : ''}</span>}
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
        <span id="send-state" className="text-xs text-muted">{started !== null && t(`Assistant is working · ${elapsed}s`, `助手处理中 · ${elapsed} 秒`)}</span>
        <button id="send" className="btn btn--primary ml-auto" type="submit" disabled={!canSend || !instruction.trim()}>{t('Send', '发送')}</button>
      </div>
    </form>
  </aside>
}
