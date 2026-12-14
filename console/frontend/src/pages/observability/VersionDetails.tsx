import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { Copyable, EmptyState, Tooltip } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import { roundPath, runPath, traceHref, useGet, type Baseline, type ChangeStats, type Explanation, type FileContents,
  type RoundState, type RunDetail, type RunRow, type Translate } from './model';
import { parsePatch } from './patch';

function bytes(size?: number | null) {
  if (size == null) return '—';
  if (size < 1024) return size + ' B';
  if (size < 1048576) return (size / 1024).toFixed(1) + ' KB';
  return (size / 1048576).toFixed(1) + ' MB';
}

function totals(stat: ChangeStats | null | undefined, patch: ReturnType<typeof parsePatch>) {
  const changed = stat?.files?.map(file => typeof file === 'string' ? file : file.path).filter(Boolean);
  const sum = (key: 'added' | 'removed') => patch.length ? patch.reduce((total, file) => total + file[key], 0) : null;
  return {
    changed: changed?.length ? changed : patch.map(file => file.path),
    added: stat?.added ?? sum('added'),
    removed: stat?.removed ?? sum('removed'),
  };
}

export function versionHref(run: string, round?: number | null) {
  if (run === '__base__') return '/#/version?start=base';
  return '/#/harness/' + encodeURIComponent(run) + (round == null ? '' : '/' + round);
}

function lineCount(value: number | null, sign: '+' | '−') {
  return value == null ? '—' : sign + value;
}

function PaneHeader({ name, t, children }: { name: ReactNode; t: Translate; children?: ReactNode }) {
  return <div className="diff-head obs-pane-header">
    <strong className="min-w-0 break-all">{name}</strong>
    {children}
    <span className="chip ml-auto">{t('Read-only', '只读')}</span>
  </div>;
}

export { EmptyState };

export function SourcePane({ file, label, t }: { file: FileContents; label: string; t: Translate }) {
  const source = typeof file.text === 'string' ? file.text : '';
  const lines = source ? source.split('\n') : [];
  if (lines.at(-1) === '') lines.pop();
  return <>
    <PaneHeader name={<Copyable value={file.path} label={t('Copy file path', '复制文件路径')} />} t={t}>
      <span className="chip">{label}</span>
      <span className="chip">{bytes(file.size)}</span>
    </PaneHeader>
    {file.truncated || file.note
      ? <EmptyState title={t('File preview unavailable', '文件内容未展开')} detail={file.note || t('The file exceeds the preview limit.', '文件超过预览大小限制。')} />
      : source ? <div className="code file obs-code" tabIndex={0} aria-label={file.path}>
        {lines.map((line, index) => <div className="ln" key={index}>
          <span className="sig" aria-hidden="true"></span>
          <span className="no" aria-hidden="true">{index + 1}</span>
          <span className="txt">{line}</span>
        </div>)}
      </div> : <EmptyState title={t('Empty file', '文件为空')} />}
  </>;
}

export function DiffPane({ data, label, t }: {
  data: { patch: string; hasPatch: boolean; stat?: ChangeStats | null };
  label: string;
  t: Translate;
}) {
  const parsed = useMemo(() => parsePatch(data.patch), [data.patch]);
  const [index, setIndex] = useState(0);
  const file = parsed[index] ?? parsed[0];
  const stat = data.stat;
  const total = totals(stat, parsed);
  return <>
    <PaneHeader name={label} t={t}>
      {data.hasPatch && <>
        <span className="chip">{total.changed.length} {t('files', '个文件')}</span>
        <span className="chip obs-good">{lineCount(total.added, '+')}</span>
        <span className="chip obs-bad">{lineCount(total.removed, '−')}</span>
      </>}
      {stat?.from && stat?.to && <Tooltip description={t('Harness identities before and after the change', '变更前后的 Harness 摘要')}>
        <span className="chip font-mono" tabIndex={0}>{stat.from.slice(0, 8)} → {stat.to.slice(0, 8)}</span>
      </Tooltip>}
    </PaneHeader>
    {!data.hasPatch ? <EmptyState title={t('No patch was retained for this round', '这一轮没有可显示的补丁')}
      detail={t('Round 0 is measured before the first change.', '第 0 轮是在第一次改动之前测量的。')} />
      : !data.patch ? <EmptyState title={t('The recorded patch contains no changes', '记录的补丁没有改动')} />
      : !file ? <pre className="code raw obs-output">{data.patch}</pre>
      : <>
        <div className="file-switch obs-pane-header">
          {parsed.length > 1 ? <Select className="input max-w-full" id="h-patch-file" value={file === parsed[0] && !parsed[index] ? 0 : index}
            aria-label={t('Select a changed file', '选择改动文件')} onValueChange={value => setIndex(Number(value))}
            options={parsed.map((entry, position) => ({
              value: position,
              label: `${entry.path} (${position + 1}/${parsed.length}, +${entry.added}/−${entry.removed})`,
            }))} /> : <span className="chip font-mono break-all">{file.path}</span>}
          <span className="chip">{t('This file', '本文件')} +{file.added} / −{file.removed}</span>
          {file.isNew && <span className="chip obs-good">{t('New file', '新增文件')}</span>}
          {file.isDeleted && <span className="chip obs-bad">{t('Deleted file', '删除文件')}</span>}
          {file.renameFrom && file.renameTo && <span className="chip font-mono break-all">
            {file.renameFrom} → {file.renameTo}
          </span>}
        </div>
        {file.binary ? <EmptyState title={t('Binary change', '二进制改动')} detail={file.path} />
          : !file.rows.length ? <EmptyState title={t('No text hunks were recorded', '没有记录文本差异')} detail={file.path} />
          : <div className="code obs-code obs-diff-code" tabIndex={0} aria-label={file.path}>
            {file.rows.map((row, n) => <div className={'ln ' + row.kind} key={n}>
              <span className="sig" aria-hidden="true">{row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ''}</span>
              <span className="no old" aria-hidden="true">{row.old}</span>
              <span className="no new" aria-hidden="true">{row.new}</span>
              <span className="txt">{row.text}</span>
            </div>)}
          </div>}
      </>}
  </>;
}

function Facts({ label, rows, detail }: { label: string; rows: [string, ReactNode, boolean?][]; detail?: string }) {
  return <div className="space-y-3 p-4">
    <h2 className="text-sm font-semibold">{label}</h2>
    <dl className="kv obs-facts">
      {rows.map(([key, value, fullWidth]) => <Fragment key={key}>
        <dt className={fullWidth ? 'col-span-full' : undefined}>{key}</dt>
        <dd className={fullWidth ? 'col-span-full mb-1' : undefined}>{value}</dd>
      </Fragment>)}
    </dl>
    {detail && <p className="field__hint">{detail}</p>}
  </div>;
}

export function BaselineFacts({ data, t }: { data: Baseline; t: Translate }) {
  return <Facts label={t('Baseline facts', '基线事实')} detail={data.sha_note} rows={[
    [t('Source', '来源'), <Copyable value="base_harness/loop" label={t('Copy baseline path', '复制基线路径')} />],
    ['harness.json', <div>
      <span>{[data.manifest?.name, data.manifest?.version].filter(Boolean).join(' ') || '—'}</span>
      {data.manifest?.entrypoint && <code className="block text-xs text-muted">{data.manifest.entrypoint}</code>}
    </div>],
    ['Harness SHA', '—'],
    [t('Files', '文件'), data.files?.length ?? '—'],
  ]} />;
}

type RoundContext = { mtime?: string | null; snapshot_rounds?: number[] };

export function RecordedRound({ run, round, row }: { run: string; round: number; row?: RoundContext }) {
  const { t } = useI18n();
  const state = useGet<RoundState>(roundPath(run, round));
  const detail = useGet<RunDetail>(row ? null : runPath(run));
  const context = row ?? detail.data?.row;
  const data = state.data;
  return <div className="obs-workspace min-w-0 overflow-hidden rounded-lg border border-line bg-panel"
    data-recorded-run={run} data-recorded-round={round}>
    <div className="break-all border-b border-line bg-inset px-4 py-2 font-mono text-xs">{run} · r{round}</div>
    {data && context ? <>
      <RoundFacts data={data} row={context} round={round} traceLink={traceHref(run, round)} t={t}/>
      <DiffPane data={{ patch: data.patch ?? '', hasPatch: !!data.has_patch, stat: data.stat }}
        label={t('Recorded patch', '原始轮次补丁')} t={t}/>
    </> : <p className="p-4" role="status">{state.error || detail.error || t('Loading round…','读取轮次中…')}</p>}
  </div>;
}

export function RoundFacts({ data, round, row, traceLink, t }: {
  data: RoundState;
  round: number;
  row: RoundContext;
  traceLink: string;
  t: Translate;
}) {
  const parsed = useMemo(() => parsePatch(data.patch ?? ''), [data.patch]);
  const total = totals(data.stat, parsed);
  return <Facts label={t('Recorded facts', '事实卡')} rows={[
    [t('Changed files', '改动文件'), total.changed.length ? (
      <ul className="flex flex-wrap gap-1.5" role="list">
        {total.changed.map(path => <li className="min-w-0 max-w-full rounded-md border border-line bg-inset px-2 py-0.5 font-mono text-xs" key={path}>{path}</li>)}
      </ul>
    ) : '—', total.changed.length > 0],
    [t('Lines', '增删行数'), (total.added == null && total.removed == null)
      ? '—' : lineCount(total.added, '+') + ' / ' + lineCount(total.removed, '−')],
    [t('Snapshot', '状态快照'), data.has_state ? 'state_after_round' + round + '/'
      : row.snapshot_rounds?.includes(round) ? t('Recoverable copy', '可恢复副本') : t('Not saved', '未保存')],
    [t('Traces / Verdicts', '轨迹 / 判定'), <>
      {data.traces ?? '—'} {t('traces', '条')} / {data.verdicts ?? '—'} {t('verdicts', '条')}
      {(data.traces ?? 0) > 0 && <a className="ms-2 text-xs" href={traceLink}>{t('Open trace', '查看轨迹')}</a>}
    </>],
    ['patch', data.has_patch ? bytes(data.patch_size) : t('Not saved', '未保存')],
    [t('Updated', '更新'), row.mtime || '—'],
  ]} />;
}

const curveStates: Record<string, [string, string]> = {
  missing: ['missing', '未写入'], empty: ['empty', '为空'], unparseable: ['no readable data', '没有可解析记录'],
  unreadable: ['unreadable', '不可读取'], ok: ['readable', '可读取'],
};

export function NoRoundFacts({ row, t }: { row: RunRow; t: Translate }) {
  const state = curveStates[row.curve_state ?? ''];
  return <Facts label={t('Run facts', '运行事实')} rows={[
    ['benchmark', <>{row.dataset || '—'} {row.pool && <span className="text-xs text-muted">{row.pool}</span>}</>],
    ['task-agent', <>{row.harness || '—'} {row.agent_model && <span className="text-xs text-muted">{row.agent_model}</span>}</>],
    ['curve.jsonl', <>{state ? t(...state) : '—'} {row.curve_errors ? (
      <span className="text-xs text-muted">{row.curve_errors} {t('invalid records', '条无效记录')}</span>
    ) : null}</>],
    [t('Status', '状态'), row.status || '—'],
    [t('Updated', '更新'), row.mtime || '—'],
  ]} />;
}

export function ExplanationPanel({ data, canExplainRange, onRange, t }: {
  data: Explanation;
  canExplainRange: boolean;
  onRange: () => void;
  t: Translate;
}) {
  if (data.degraded) return <div className="space-y-2 p-4">
    <h2 className="text-sm font-semibold">{t('Could not parse the explanation', '解释未通过格式检查')}</h2>
    <p className="field__hint">{data.parse_error || t('Unknown parse issue', '未知解析问题')}</p>
    <pre className="wlog obs-output">{data.raw}</pre>
  </div>;
  return <div className="space-y-3 break-words p-4">
    <h2 className="text-sm font-semibold">{data.range
      ? 'r' + data.range.from + ' → r' + data.range.to : t('Round explanation', '轮次解释')}</h2>
    {data.claim && <p className="whitespace-pre-wrap font-medium">{data.claim}</p>}
    {(data.evidence?.length ?? 0) > 0 && <div>
      <h3 className="field__label">{t('Evidence', '证据')}</h3>
      <ul className="list-disc pl-4">{data.evidence?.map((entry, index) => <li key={index}>{entry}</li>)}</ul>
    </div>}
    {data.risk && <div><h3 className="field__label">{t('Risk', '风险')}</h3><p className="whitespace-pre-wrap">{data.risk}</p></div>}
    {data.next && <div><h3 className="field__label">{t('Next step', '下一步')}</h3><p className="whitespace-pre-wrap">{data.next}</p></div>}
    {(data.model || data.elapsed_ms != null || data.cache_hit) && <p className="field__hint flex flex-wrap items-baseline gap-x-2">
      {data.model && <span>{data.model}</span>}
      {data.elapsed_ms != null && <span className="tabular-nums">{data.elapsed_ms} ms</span>}
      {data.cache_hit && <span className="font-medium">{t('Cached', '缓存命中')}</span>}
    </p>}
    {!data.range && canExplainRange && <button className="btn btn--sm" id="h-range-btn" type="button" onClick={onRange}>
      {t('Explain the trend from r0', '解释 r0 到本轮的走势')}
    </button>}
  </div>;
}
