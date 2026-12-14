import { useState } from 'react';
import PageHeader from '../../components/primitives/PageHeader';
import Select from '../../components/primitives/Select';
import { EmptyState } from '../../components/primitives/Feedback';
import { navigate, useConsoleLocation } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { usePollingResource } from '../../core/resources';
import { errorText } from './model';
import { versionCaption, versionTitle } from './versionLabels';
import LibraryDetails, { type Version } from './LibraryDetails';
import RegisterVersion, { type RegisteredVersion } from './RegisterVersion';

interface Library { id: string; name: string; versions: Version[] }

function treeHref(library: string, node?: string) {
  return '/#/version?' + new URLSearchParams(node ? { library, node } : { library });
}

export default function HarnessLibrary() {
  const { t } = useI18n();
  const location = useConsoleLocation();
  const params = new URLSearchParams(location.hash.split('?')[1]);
  const resource = usePollingResource<{libraries: Library[]}>('/api/harness/libraries', 5000);
  const libraries = resource.data?.libraries ?? [];
  const requestedLibrary = params.get('library');
  const lib = requestedLibrary ? libraries.find(l => l.id === requestedLibrary) : libraries[0];
  const nodes = lib?.versions ?? [];
  const children = new Map<string | null, Version[]>();
  for (const node of nodes) {
    const siblings = children.get(node.parent) ?? [];
    siblings.push(node);
    children.set(node.parent, siblings);
  }
  const requestedNode = params.get('node');
  const version = requestedNode ? nodes.find(v => v.id === requestedNode) : children.get(null)?.[0];
  const [closed, setClosed] = useState<string[]>([]);
  const [editing, setEditing] = useState<'new' | 'child'>();
  const parent = nodes.find(v => v.id === version?.parent);
  function saved(result: RegisteredVersion) {
    setEditing(undefined);
    setClosed([]);
    resource.refresh();
    navigate(treeHref(result.library, result.version));
  }
  function branch(v: Version) {
    const descendants = children.get(v.id) ?? [];
    const expanded = !closed.includes(v.ref);
    const caption = versionCaption(v, t);
    const title = versionTitle(v, t);
    return <li key={v.id} className="min-w-0">
      <div className={'flex items-center gap-1 rounded-lg px-1 ' + (v.id === version?.id ? 'bg-accent-soft text-accent-ink' : '')}>
        {descendants.length ? <button className="size-7 shrink-0 rounded text-muted" type="button" aria-expanded={expanded}
          aria-label={(expanded ? t('Collapse ', '折叠 ') : t('Expand ', '展开 ')) + title}
          onClick={() => setClosed(prev => expanded ? [...prev, v.ref] : prev.filter(id => id !== v.ref))}>
          <svg aria-hidden="true" viewBox="0 0 20 20" className={'mx-auto size-4 ' + (expanded ? 'rotate-90' : '')}><path fill="none" stroke="currentColor" strokeWidth="1.6" d="m7 4 6 6-6 6"/></svg>
        </button> : <span aria-hidden="true" className="inline-grid size-7 shrink-0 place-items-center"><i className="size-2 rounded-full border border-current"/></span>}
        <a href={treeHref(lib!.id,v.id)} aria-current={v.id === version?.id ? 'true' : undefined} title={v.generated === 'method' ? v.display_name : title}
          className="flex min-w-0 flex-1 items-baseline gap-2 py-2 text-sm font-medium" onClick={() => setEditing(undefined)}>
          {v.number && <span className="shrink-0 font-mono text-xs font-semibold text-accent-ink">{v.number}</span>}
          <span className="min-w-0 break-words">{caption}</span>
        </a>
        {v.measurements?.[0]?.score != null && <span className="shrink-0 px-1 text-xs tabular-nums" title={t('Latest score', '最近一次得分')}>{v.measurements[0].score.toFixed(3)}</span>}
      </div>
      {expanded && !!descendants.length && <ul className="ms-4 space-y-1 border-s border-line ps-1">{descendants.map(branch)}</ul>}
    </li>;
  }
  return <article className="page obs-workspace library-workspace">
    <PageHeader title={t('Harness library','Harness 库')} actions={<>
      <a href="/#/version?view=history" className="btn">{t('Experiment history','实验轮次记录')}</a>
      <button type="button" className="btn btn--primary" disabled={!!editing} onClick={() => setEditing('new')}>{t('New library','新建库')}</button>
    </>} />
    {editing && <RegisterVersion key={editing + (lib?.id ?? '') + (version?.id ?? '')} parent={editing === 'child' && lib && version
      ? { library: lib.id, version: version.id, label: versionTitle(version, t) } : undefined} initialRun={params.get('fromRun') ?? undefined}
      initialRound={params.get('round') ?? undefined} saved={saved} cancel={() => setEditing(undefined)} />}
    {resource.error ? <p role="alert" className="error">{errorText(resource.error)} <button className="btn" onClick={resource.refresh}>{t('Retry','重试')}</button></p>
      : !lib ? resource.loading ? <p role="status">{t('Loading libraries…','正在读取版本库…')}</p>
        : requestedLibrary ? <p role="status">{t('Library unavailable.', '找不到这个库。')} <a className="underline" href="/#/version">{t('All libraries','查看全部库')}</a></p>
        : !editing && <EmptyState className="card" title={t('No Harness libraries yet','还没有 Harness 库')}
          detail={t('Create a library from a built-in Harness, a saved candidate, or a retained experiment round.', '点「新建库」，从内置 Harness、已保存的候选或实验轮次建立初始版本。')} />
      : <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(17rem,0.45fr)_minmax(0,1fr)]">
        <section className="card min-w-0 self-start p-5" aria-labelledby="library-tree-title">
          <label className="mb-4 grid gap-1 text-sm">{t('Harness library','Harness 库')}
            <Select className="input" aria-label={t('Choose library','选择库')} value={lib.id} onValueChange={v => {
              setEditing(undefined); navigate(treeHref(v));
            }} options={libraries.map(l => ({value:l.id,label:l.name}))} /></label>
          <h2 className="mb-2 font-semibold" id="library-tree-title">{t('Version tree','版本树')}</h2>
          <ul className="space-y-1">{(children.get(null) ?? []).map(branch)}</ul>
        </section>
        {requestedNode && !version && !resource.loading && <p role="status">{t('Version unavailable. Choose another version from the tree.', '找不到这个版本，请在树中选择一个版本。')}</p>}
        {version && <LibraryDetails key={version.ref} version={version} library={lib.id} nodes={nodes} parent={parent}
          editing={!!editing} addChild={() => setEditing('child')} />}
      </div>}
  </article>;
}
