import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import Popover from '../../components/primitives/Popover';
import { SelectChevron } from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import type { Version } from './LibraryDetails';
import { versionCaption, versionTitle } from './versionLabels';
import { versionTree } from './versionTree';
import { scoreText, type RunRow, type Translate } from './model';
import './picker.css';

export interface Library { id: string; name: string; versions: Version[] }

export function useLibraries(enabled = true) {
  return useResource<{ libraries?: Library[] }>(enabled ? '/api/harness/libraries' : null);
}

export function matches(query: string, ...fields: (string | undefined)[]) {
  const text = fields.filter(Boolean).join(' ').toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(part => text.includes(part));
}

function customName(row: RunRow) {
  const name = row.experiment_name;
  return name?.startsWith(row.dataset + ' · ') && name.endsWith(' · ' + row.id.slice(-6)) ? undefined : name;
}

function title(row: RunRow, version: Version | undefined, t: Translate) {
  const custom = customName(row);
  if (custom) return custom;
  if (version) return versionTitle(version, t);
  const name = row.experiment_name;
  if (name && !/ · [a-f0-9]{30} · /.test(name)) return name;
  return row.pretty || row.id;
}

function kindLabel(kind: string | undefined, t: Translate) {
  return kind === 'eval' ? t('Evaluation', '只评测') : kind === 'study' ? t('Study', '多轮改进') : t('Run', '实验');
}

function versionsById(libraries: Library[]) {
  return new Map(libraries.flatMap(library => library.versions.map(version =>
    [library.id + ':' + version.id, { library, version }] as const)));
}

function versionKey(row: RunRow) {
  return row.versioning?.library + ':' + row.versioning?.version;
}

function RunTree({ library, rows, render }: {
  library: Library; rows: RunRow[]; render: (row: RunRow) => ReactNode;
}) {
  const { t } = useI18n();
  const [closed, setClosed] = useState<string[]>([]);
  // A study can measure several ancestors. Place it once, at its archived version.
  const byVersion = new Map<string, RunRow[]>();
  for (const row of rows) {
    const id = row.versioning?.version;
    if (!id) continue;
    const entries = byVersion.get(id) ?? [];
    entries.push(row);
    byVersion.set(id, entries);
  }
  const { children } = versionTree(library.versions, v => byVersion.has(v.id));

  function branch(v: Version): ReactNode {
    const expanded = !closed.includes(v.id);
    return <li key={v.id} data-version={v.id}>
      <button className="picker-option picker-version" type="button" aria-expanded={expanded} title={versionTitle(v, t)}
        onClick={() => setClosed(prev => expanded ? [...prev, v.id] : prev.filter(id => id !== v.id))}>
        <span className="shrink-0 font-mono text-xs text-accent-ink">{v.number}</span>
        <span className="truncate">{versionCaption(v, t)}</span>
      </button>
      {expanded && <ul>
        {byVersion.get(v.id)?.map(row => <li key={row.id}>{render(row)}</li>)}
        {children.get(v.id)?.map(branch)}
      </ul>}
    </li>;
  }
  return <ul className="picker-tree picker-run-tree" data-library={library.id}>{children.get(null)?.map(branch)}</ul>;
}

export function RunGroups({ runs, libraries, query, selected, select, rounds, disabled, kind = '' }: {
  runs: RunRow[]; libraries: Library[]; query: string; selected?: string | null; select: (run: string) => void;
  rounds?: (run: string) => ReactNode; disabled?: boolean; kind?: string;
}) {
  const { t } = useI18n();
  const [closed, setClosed] = useState<string[]>([]);
  const [more, setMore] = useState<string[]>([]);
  const versions = versionsById(libraries);
  const groups = new Map<string, { dataset: string; library?: Library; rows: RunRow[] }>();
  for (const row of runs) {
    if (kind && row.kind !== kind) continue;
    const entry = versions.get(versionKey(row));
    const v = entry?.version;
    const library = rounds ? undefined : entry?.library;
    const dataset = row.dataset || t('Other runs', '其他实验');
    if (!matches(query, row.id, row.pretty, row.experiment_name, dataset, library?.name, row.harness, row.agent_model, row.mtime,
        kindLabel(row.kind, t), v?.display_name, v?.method_id ?? undefined, v && versionTitle(v, t))) continue;
    const key = JSON.stringify([dataset, library?.id]);
    const group = groups.get(key) ?? { dataset, library, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  if (!groups.size) return rounds ? null : <p className="picker-empty">{t('No matching runs', '没有匹配的实验')}</p>;
  return <>{[...groups].map(([key, { dataset, rows, library }]) => {
    const expanded = !closed.includes(key);
    const limit = more.includes(key) ? rows.length : 24;
    const visible = rows.filter((row, index) => index < limit || row.id === selected);
    function renderRun(row: RunRow) {
      const v = versions.get(versionKey(row))?.version;
      const active = row.id === selected;
      const name = library ? customName(row) : title(row, v, t);
      const summary = [kindLabel(row.kind, t), !library && row.harness, row.agent_model,
        row.rounds != null ? t(row.rounds + (row.rounds === 1 ? ' round' : ' rounds'), row.rounds + ' 轮') : '']
        .filter(Boolean).join(' · ');
      return <div key={row.id}>
        <button className="picker-run" type="button" data-source={'run:' + row.id} data-kind="run" title={row.id}
          aria-expanded={rounds ? active : undefined} aria-current={!rounds && active ? 'true' : undefined}
          disabled={disabled} onClick={() => select(row.id)}>
          <span className="grid min-w-0 gap-1">
            {(name || row.status === 'failed' || row.status === 'running') && <span className="flex min-w-0 items-center gap-2">
              {name && <span className="truncate font-medium">{name}</span>}
              {row.status === 'failed' && <span className="shrink-0 text-xs text-bad">{t('Failed', '失败')}</span>}
              {row.status === 'running' && <span className="shrink-0 text-xs text-accent-ink">{t('Running', '运行中')}</span>}
            </span>}
            <span className="picker-run-meta text-xs text-muted">
              <span className="truncate">{summary}</span>
              {row.mtime && <span className="shrink-0">{row.mtime}</span>}
            </span>
          </span>
          <span className="picker-run-score grid shrink-0 gap-1 text-right text-xs tabular-nums">
            <span className="font-mono text-muted">{row.id.slice(-6)}</span>
            {rounds ? <span className="text-accent-ink">{active ? t('Collapse', '收起') : t('Choose round', '选轮次')}</span>
              : <span>{active ? '✓ ' : ''}{t('Best', '最佳')} {scoreText(row.best)}</span>}
          </span>
        </button>
        {active && rounds?.(row.id)}
      </div>;
    }
    return <section key={key} className="picker-group" aria-label={dataset}>
      <button className="picker-heading" type="button" aria-expanded={expanded} data-dataset={dataset}
        onClick={() => setClosed(old => expanded ? [...old, key] : old.filter(item => item !== key))}>
        <span>{dataset}</span>
        {!rounds && <span className="truncate font-normal text-muted">{library?.name ?? t('Unlinked runs', '未关联版本')}</span>}
        <span>{rows.length}</span>
      </button>
      {expanded && (library ? <RunTree library={library} rows={visible} render={renderRun} /> : visible.map(renderRun))}
      {expanded && visible.length < rows.length && <button className="picker-more" type="button"
        onClick={() => setMore(prev => [...prev, key])}>{t('Show all ', '显示全部 ')}{rows.length}</button>}
    </section>;
  })}</>;
}

export default function RunPicker({ runs, current, loading, select }: {
  runs: RunRow[]; current?: RunRow; loading: boolean; select: (id: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const resource = useLibraries();
  const libraries = resource.data?.libraries ?? [];
  useLayoutEffect(() => {
    if (!open || query || kind) return;
    const list = results.current;
    const active = list?.querySelector<HTMLElement>('[aria-current="true"]');
    if (list && active && active.getBoundingClientRect().bottom > list.getBoundingClientRect().bottom) {
      active.scrollIntoView({ block: 'nearest' });
    }
  }, [open, query, kind, current?.id, resource.data]);
  const version = current && versionsById(libraries).get(versionKey(current))?.version;
  const caption = current ? [current.dataset, title(current, version, t), version ? current.id.slice(-6) : ''].filter(Boolean).join(' · ')
    : loading ? t('Loading runs…', '读取实验…') : t('No runs with traces', '没有带轨迹的实验');
  return <Popover id="trace-run-options" anchorId="run" anchorValue={current?.id ?? ''} anchorLabel={t('Run', '实验')}
    containerClassName="min-w-0 max-w-full" anchorClassName="input dropdown-trigger picker-trigger" panelClassName="version-chooser"
    label={<><span className="truncate" title={current?.id}>{caption}</span><SelectChevron /></>}
    open={open} onOpenChange={setOpen} initialFocus={input} width={530} maxHeight={576}>
    {close => open && <>
      <input ref={input} className="input w-full" type="search" aria-label={t('Search runs', '搜索实验')}
        placeholder={t('Search library, version, model or run ID', '搜索数据集、库名、版本、模型或实验 ID')} value={query}
        onChange={event => setQuery(event.target.value)} />
      <div className="picker-filters" role="group" aria-label={t('Run type', '实验类型')}>
        {['', 'eval', 'study'].map(k => <button key={k} type="button" aria-pressed={kind === k}
          onClick={() => setKind(k)}>{k ? kindLabel(k, t) : t('All', '全部')} <small>{runs.filter(row => !k || row.kind === k).length}</small></button>)}
      </div>
      <div ref={results} className="picker-results" key={query + ':' + kind}>
        <RunGroups runs={runs} libraries={libraries} selected={current?.id} query={query} kind={kind}
          select={id => { if (current?.id !== id) select(id); setQuery(''); close(); }} />
      </div>
    </>}
  </Popover>;
}
