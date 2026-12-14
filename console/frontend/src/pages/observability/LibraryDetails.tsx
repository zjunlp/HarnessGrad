import { useRef, useState } from 'react';
import SegmentedControl from '../../components/primitives/SegmentedControl';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import { methodCaption, versionTitle, type VersionLabel } from './versionLabels';
import { useGet, usePanelHeight, type ChangeStats, type FileContents } from './model';
import { DiffPane, RecordedRound, SourcePane } from './VersionDetails';

interface Measurement {
  run: string; round: number; at: number; score: number | null; tasks: number; dataset: string;
  method: string | null; method_id?: string | null; model: string; backend: string; jobs?: number; trials?: number; cached?: number;
  side?: string; sampling?: string; improver?: string; improver_model?: string; settings?: Record<string,number>;
  checkpoint: string;
}
export interface Version extends VersionLabel {
  id: string; ref: string; parent: string | null; created: number; files: number;
  git_tree: string | null; checkpoint?: string; snapshot_id: string; snapshot_parent: string | null;
  source_sha: string; filesystem_sha: string; measurements?: Measurement[];
  origin: { kind: string; name?: string; run?: string; round?: number; artifact?: string };
}

interface Snapshot {
  files: { path: string; size: number; executable: boolean }[];
  manifest: { name?: string; version?: string; entrypoint?: string; backend?: string; install?: string };
}
interface Comparison { patch: string; hasPatch: boolean; stat: ChangeStats; omitted: string[] }

function Files({ path, snapshot }: { path: string; snapshot: Snapshot }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState(snapshot.files.find(f => f.path === 'harness.json')?.path ?? snapshot.files[0]?.path);
  const source = useGet<FileContents & { unavailable?: string }>(selected ? path + '?' + new URLSearchParams({ file: selected }) : null);
  const reason = source.data?.unavailable;
  const note = reason === 'private' ? t('Sensitive file', '敏感文件不提供预览') : reason === 'binary'
    ? t('Binary file', '二进制文件不提供预览') : reason ? t('File exceeds preview limits', '文件超出预览上限') : undefined;
  return <div className="grid min-w-0 gap-3 xl:grid-cols-[minmax(9rem,0.32fr)_minmax(0,1fr)]">
    <div className="obs-tree max-h-56 overflow-auto rounded-lg border border-line xl:max-h-[60vh]" aria-label={t('Snapshot files','快照文件')}>
      {snapshot.files.map(f => <button key={f.path} type="button" className="obs-tree-item w-full break-all text-left font-mono text-xs"
        data-active={f.path === selected} aria-pressed={f.path === selected} onClick={() => setSelected(f.path)}
        title={f.size + ' B' + (f.executable ? ' · +x' : '')}>{f.path}</button>)}
    </div>
    <div className="min-w-0 overflow-hidden rounded-lg border border-line">
      {source.data ? <SourcePane file={{...source.data, note}} label={t('Snapshot','快照')} t={t} />
        : <p className="p-4" role="status">{source.error || t('Loading file…','读取文件中…')}</p>}
    </div>
  </div>;
}

function Compare({ version, others, target, setTarget, diff }: {
  version: Version; others: Version[]; target: string; setTarget: (id: string) => void;
  diff: ReturnType<typeof useGet<Comparison>>;
}) {
  const { t } = useI18n();
  if (!others.length) return <p className="text-muted">{t('No other versions in this library.', '库中暂时只有这一个版本。')}</p>;
  return <div className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <label htmlFor="library-compare">{t('Compare from', '对比基准')}</label>
      <Select id="library-compare" className="input min-w-0 max-w-full flex-1" aria-label={t('Compare from', '对比基准')}
        value={target} onValueChange={setTarget} options={others.map(n => ({ value:n.id,
          label: versionTitle(n, t) + (n.id === version.parent ? t(' (parent)', '（父版本）') : '') }))} />
      <span className="text-muted">→ {t('Current version','当前版本')}</span>
    </div>
    {diff.data ? <>
      {!!diff.data.omitted.length && <p role="status" className="break-all text-sm">{t('Excluded from line totals and preview: ', '以下文件受大小或隐私限制，未计入行数和预览：')}{diff.data.omitted.join(', ')}</p>}
      {!diff.data.stat.files?.length ? <p className="text-muted">{t('Identical snapshots', '两个版本的文件完全一致。')}</p>
        : !!diff.data.patch && <div className="min-w-0 overflow-hidden rounded-lg border border-line">
          <DiffPane key={target} data={diff.data} label={t('Snapshot diff', '快照差异')} t={t} />
        </div>}
    </> : <p role="status">{diff.error || t('Comparing…', '正在对比…')}</p>}
  </div>;
}

type RoundRef = Pick<Measurement, 'run' | 'round'>;

function Measurements({ entries, showRound }: { entries: Measurement[]; showRound: (entry: RoundRef) => void }) {
  const { t, language } = useI18n();
  if (!entries.length) return <p className="text-muted">{t('No measurements recorded for this version.', '此版本还没有关联的评测记录。')}</p>;
  return <div className="overflow-auto">
    <table id="library-measurements" className="w-full text-left text-sm">
      <thead><tr>{[t('Run / round','实验 / 轮次'),t('Dataset','数据集'),t('Solver','求解器'),t('Score','得分')].map(h =>
        <th key={h} className="px-2 pb-2 font-medium text-muted">{h}</th>)}</tr></thead>
      <tbody>{entries.map(m => <tr key={m.run + ':' + m.round} className="border-t border-line align-top">
        <td className="p-2"><a href={'/#/runs/' + encodeURIComponent(m.run)} className="underline" title={m.run}>
          {m.method ? methodCaption(m.method, m.method_id, t) : t('Evaluation', '评测')} · {m.run.slice(-6)}</a>
          <button className="ms-2 underline" type="button" title={t('Show original round','查看原始轮次')}
            aria-label={m.run + ' · r' + m.round} onClick={() => showRound(m)}>r{m.round}</button>
          <div className="text-xs text-muted">{new Date(m.at).toLocaleString(language === 'zh' ? 'zh-CN' : 'en')}</div>
          <details className="mt-1 text-xs"><summary className="cursor-pointer">{t('Run configuration','运行配置')}</summary>
            <dl className="obs-facts mt-2">
              <dt>Git tree</dt><dd className="max-w-48 break-all font-mono">{m.checkpoint}</dd>
              <dt>{t('Split / sampling','分组 / 采样')}</dt><dd>{[m.side,m.sampling].filter(Boolean).join(' / ') || '—'}</dd>
              <dt>{t('Improver','改进端')}</dt><dd>{[m.improver,m.improver_model].filter(Boolean).join(' / ') || '—'}</dd>
              {Object.entries(m.settings ?? {}).map(([name,value]) => <div key={name} className="contents"><dt>{name}</dt><dd>{value}</dd></div>)}
            </dl>
          </details></td>
        <td className="p-2">{m.dataset} · {m.tasks} {t('tasks','题')}
          {!!m.cached && <div className="text-xs text-muted">{t('Cached','缓存')} {m.cached}</div>}</td>
        <td className="p-2">{[m.backend,m.model].filter(Boolean).join(' / ') || '—'}
          <div className="text-xs text-muted">{t('Jobs','并发')} {m.jobs ?? '—'} · {t('Trials','每题次数')} {m.trials ?? '—'}</div></td>
        <td className="p-2 font-semibold tabular-nums">{m.score?.toFixed(3) ?? t('Incomplete', '未完整测得')}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export default function LibraryDetails({version, nodes, parent, library, editing, addChild}: {
  version: Version; nodes: Version[]; parent?: Version; library: string; editing: boolean; addChild: () => void;
}) {
  const { t, language } = useI18n();
  const [tab, setTab] = useState(parent ? 'diff' : 'files');
  const path = '/api/harness/libraries/' + library + '/' + version.id;
  const snapshot = useGet<Snapshot>(path);
  const others = nodes.filter(n => n.id !== version.id);
  // Keep the selected baseline and its response while another tab is open.
  const [selected, setTarget] = useState(version.parent);
  const target = selected ?? others[0]?.id ?? '';
  const diff = useGet<Comparison>(target && (selected || tab === 'diff') ? path + '?compare=' + target : null);
  const panel = usePanelHeight<HTMLDivElement>(tab === 'diff' && diff.loading);
  const [reserve, setReserve] = useState(0);
  function selectTab(key: string) {
    const body = panel.current;
    const main = body?.closest('main');
    // A shorter tab must not clamp a partially scrolled workspace back to the top.
    setReserve(body && main && main.scrollTop > 0
      ? Math.max(0, main.getBoundingClientRect().bottom - body.getBoundingClientRect().top) : 0);
    if (key === 'diff' && target) setTarget(target);
    setTab(key);
  }
  const manifest = snapshot.data?.manifest;
  const { origin, measurements = [] } = version;
  const latest = measurements[0];
  const source = origin.run && origin.round != null ? { run: origin.run, round: origin.round } : undefined;
  const [picked, setPicked] = useState<RoundRef>();
  const recorded = picked ?? source ?? latest;
  const roundTab = useRef<HTMLButtonElement>(null);
  function showRound({ run, round }: RoundRef) {
    setPicked({ run, round });
    selectTab('round');
    // The selected row may be far below the tabs in a long measurement history.
    roundTab.current?.focus();
  }
  const tabs = [['diff', t('Compare versions','版本对比')], ['files',t('Source files','源码文件')], ['scores',t('Measurements','评测记录')]];
  if (recorded) tabs.push(['round',t('Original round','原始轮次')]);
  return <section className="card grid min-w-0 gap-4 self-start p-5" aria-labelledby="library-version-title">
    <header className="flex flex-wrap items-center gap-2">
      <h2 className="me-auto min-w-0 break-words text-lg font-semibold" id="library-version-title">{versionTitle(version, t)}</h2>
      <button type="button" className="btn" disabled={editing} onClick={addChild}>{t('Add child version','添加子版本')}</button>
      <a className="btn btn--primary" href={'/launch.html?' + new URLSearchParams({version:version.ref.slice('library:'.length)})}>{t('Evaluate this version','评测此版本')}</a>
    </header>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <dl className="obs-facts min-w-0 text-sm">
        <dt>{t('Source','版本来源')}</dt><dd>{source
          ? <button type="button" className="text-start underline" title={t('Show original round','查看原始轮次')}
              onClick={() => showRound(source)}>{source.run} · r{source.round}</button>
          : (origin.kind === 'base' ? t('Built-in Harness','内置 Harness') : t('Saved candidate','已保存的候选')) + ' · ' + origin.name}</dd>
        {version.generated === 'method' && <><dt>{t('Method ID','方法标识')}</dt>
          <dd className="font-mono text-xs">{version.method_id?.replace(/^custom:/, '') || version.display_name}</dd></>}
        <dt>{t('Parent','父版本')}</dt><dd>{parent ? <a className="underline" href={'/#/version?' + new URLSearchParams({ library, node:parent.id })}>{versionTitle(parent, t)}</a> : t('Root','根版本')}</dd>
        <dt>harness.json</dt><dd>{[manifest?.name,manifest?.version,manifest?.entrypoint,manifest?.backend].filter(Boolean).join(' · ') || '—'}</dd>
        <dt>{t('Snapshot','快照')}</dt><dd>{version.files} {t('files','个文件')} · {new Date(version.created).toLocaleString(language === 'zh' ? 'zh-CN' : 'en')}</dd>
      </dl>
      <button className="grid gap-1 text-right" type="button" onClick={() => selectTab('scores')}>
        <span className="text-xs text-muted">{t('Latest score','最近得分')} · {measurements.length} {t('records','条记录')}</span>
        <strong className="text-xl tabular-nums">{latest?.score?.toFixed(3) ?? '—'}</strong>
        <span className="text-xs text-muted">{latest ? latest.dataset + ' · ' + latest.model : t('No measurements','暂无评测记录')}</span>
      </button>
    </div>
    <details className="text-sm"><summary className="cursor-pointer font-medium">{t('Checkpoint and snapshot','检查点与快照')}</summary>
      <dl className="obs-facts mt-3 font-mono text-xs">
        <dt>Git tree</dt><dd>{version.git_tree || version.checkpoint || t('No recorded Git checkpoint','无已记录的 Git 检查点')}</dd>
        <dt>{t('Snapshot ID','快照 ID')}</dt><dd>{version.snapshot_id}</dd>
        {version.snapshot_parent && <><dt>{t('Parent snapshot','父快照')}</dt><dd>{version.snapshot_parent}</dd></>}
        <dt>Source SHA256</dt><dd>{version.source_sha}</dd><dt>Filesystem SHA256</dt><dd>{version.filesystem_sha}</dd>
      </dl>
    </details>
    <div className="min-w-0 overflow-x-auto border-t border-line pt-4">
      <SegmentedControl selection={tab} label={t('Version details','版本详情')}>
        {tabs.map(([key, label]) => <button type="button" className="btn btn--sm" key={key} ref={key === 'round' ? roundTab : undefined}
          aria-pressed={tab === key} onClick={() => selectTab(key)}>{label}</button>)}
      </SegmentedControl>
    </div>
    <div className="min-w-0" style={{minHeight: reserve}}>
      <div ref={panel} className="min-w-0">
        {tab === 'diff' && <Compare version={version} others={others} target={target} setTarget={setTarget} diff={diff}/>}
        {tab === 'files' && (snapshot.data ? <Files snapshot={snapshot.data} path={path}/> : <p role="status">{snapshot.error || t('Reading snapshot…', '正在读取快照…')}</p>)}
        {tab === 'scores' && <Measurements entries={measurements} showRound={showRound}/>}
        {tab === 'round' && recorded && <RecordedRound key={recorded.run + ':' + recorded.round}
          run={recorded.run} round={recorded.round}/>}
      </div>
    </div>
  </section>;
}
