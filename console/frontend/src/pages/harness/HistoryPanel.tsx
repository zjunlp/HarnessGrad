import { useEffect, useEffectEvent, useState } from 'react'
import { Tooltip } from '../../components/primitives/Feedback'
import Select from '../../components/primitives/Select'
import { getJson } from '../../core/http'
import { useI18n } from '../../core/preferences'
import { useResource } from '../../core/resources'
import { errorText, requireResult, sourceRound } from './model'
import type { ApiProblem, HistoryRound, Patch, Source } from './model'

type HistoryProps = {
  source: Source
  history: HistoryRound[]
  loading: boolean
  loadError: string
  attached: boolean
  onAttached: (value: boolean) => void
  onPatch: (patch: Patch) => void
}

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
type PatchQuery = { path: string; round?: number }

function formatComparison(result: RoundComparison, round: number, t: ReturnType<typeof useI18n>['t']): Patch {
  const list = (rows: VerdictChange[]) => rows.slice(0, 40)
    .map(({ task, direction }) => `  ${task}  ${direction}`).join('\n') || t('  None', '  无')
  const title = t(`Task outcomes from r0 to r${round}`, `r0 → r${round} 的逐题对照`)
  const onlyBefore = result.only_in_a ?? []
  const onlyAfter = result.only_in_b ?? []
  const text = [
    `r0 (n=${result.a.n}) → r${round} (n=${result.b.n})`,
    t(`${result.gained.length} improved, ${result.lost.length} regressed, ${result.changed} changed`,
      `${result.gained.length} 题涨分，${result.lost.length} 题掉分，${result.changed} 题有变化`),
    '', t('Improved', '涨分'), list(result.gained), '', t('Regressed', '掉分'), list(result.lost),
    onlyBefore.length ? `\n${t('Only in r0', '只在 r0 里')}: ${onlyBefore.slice(0, 10).join(', ')}` : '',
    onlyAfter.length ? `\n${t(`Only in r${round}`, `只在 r${round} 里`)}: ${onlyAfter.slice(0, 10).join(', ')}` : '',
  ].join('\n').trim()
  return { title, text }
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
  const [query, setQuery] = useState<PatchQuery | null>(null)
  const comparison = useResource<Patch>(query?.path ?? null, {
    async load(path, signal) {
      if (query?.round !== undefined) {
        const result = requireResult(await getJson<RoundComparison>(path, { signal }))
        return formatComparison(result, query.round, t)
      }
      const result = requireResult(await getJson<RangeDiff>(path, { signal }))
      const title = t(`Changes from r${result.from} to r${result.to}`, `r${result.from} → r${result.to} 的净改动`)
      const summary = `${result.files.join(', ')}  +${result.added}/−${result.removed}`
      return { title, text: result.diff ? `${summary}\n\n${result.diff}` : t('No changes in this range.', '这两轮之间没有改动。') }
    },
  })
  const pending = comparison.loading || comparison.refreshing
  const error = comparison.error
  const showPatch = useEffectEvent((patch: Patch) => {
    setQuery(null)
    onPatch(patch)
  })
  useEffect(() => {
    if (comparison.data && !pending && !error) showPatch(comparison.data)
  }, [comparison.data, pending, error])

  function openRound(row: HistoryRound) {
    setQuery(null)
    onPatch({
      title: t(`Changes in r${row.round}`, `r${row.round} 的改动`),
      text: row.patch || t('No patch recorded for this round.', '这一轮没有记录补丁。'),
    })
  }

  function requestPatch(next: PatchQuery) {
    setQuery(next)
    comparison.refresh()
  }

  function diffRange() {
    if (!origin || first === undefined || last === undefined || first >= last) return
    const query = new URLSearchParams({ from: String(first), to: String(last) })
    requestPatch({ path: `/api/runs/${encodeURIComponent(origin.run)}/range-diff?${query}` })
  }

  function compareVerdicts() {
    if (!origin) return
    const query = new URLSearchParams({ with: origin.run, round: '0', round_b: String(origin.round) })
    requestPatch({ path: `/api/runs/${encodeURIComponent(origin.run)}/compare?${query}`, round: origin.round })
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
        {history.map((row) => {
          const names = row.files.join(', ')
          const button = <button type="button" className="btn w-full min-w-0 justify-start text-left" data-round={row.round}
            onClick={() => openRound(row)}>
            <span className="shrink-0 font-mono">r{row.round}</span>
            <span className="min-w-0 flex-1 truncate">{names || '—'}</span>
            <span className="shrink-0 font-mono">+{row.added}/−{row.removed}</span>
          </button>
          return <li key={row.round} className="harness-history-round">
            {names ? <Tooltip description={names}>{button}</Tooltip> : button}
          </li>
        })}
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
    {error && <p className="error m-0 break-words" role="alert">{errorText(error)}</p>}
  </section>
}
