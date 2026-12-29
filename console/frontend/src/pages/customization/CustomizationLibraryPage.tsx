import { useState } from 'react';
import { Drawer } from '../../components/patterns/Drawer';
import PageHeader from '../../components/primitives/PageHeader';
import { Skeleton } from '../../components/primitives/Feedback';
import SearchInput from '../../components/primitives/SearchInput';
import SegmentedControl from '../../components/primitives/SegmentedControl';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import { useQueryState } from '../../core/query-state';
import { useResource } from '../../core/resources';
import type { CatalogEntry, RunSummary, Skill } from '../../../../../customization/contract';
import { componentKinds } from '../../../../../customization/src/component-contract';
import { catalogPlugin, componentLabel, groupComponents, harnessLimit, licenseLabel, matchesComponent } from './componentTypes';
import { SourceLabel, SourcePath } from './CustomizationCatalog';
import { Dependencies } from './ImportInventoryView';
import { attachmentPreview } from './fileTransport.ts';
import RegistryPanel from './RegistryPanel';
import DiscoveryPanel from './DiscoveryPanel';
import PluginHeading from './PluginHeading';
import ServiceError from './ServiceError';
import { customizationHref, runsPath, serviceUnavailable } from './service';

const catalogPath = '/api/customization/catalog';

function Contents({ url }: { url: string }) {
  const { t } = useI18n();
  const query = useResource<Pick<Skill, 'markdown' | 'files' | 'fileEncodings'>>(url);
  const [path, setPath] = useState('SKILL.md');
  if (query.error) return <div className="flex items-center justify-between" role="alert">
    {t('Component unavailable. Refresh the catalog.', '组件暂不可用，请刷新目录。')}
    <button className="btn btn--sm" onClick={query.refresh}>{t('Retry', '重试')}</button>
  </div>;
  if (!query.data) return <Skeleton label={t('Loading files…', '正在读取文件…')} />;
  const files = query.data.files ?? {};
  const options = ['SKILL.md', ...Object.keys(files).sort()].map(value => ({ value, label: value }));
  return <>
    <Select id="customization-component-file" aria-label={t('Component files', '组件文件')}
      value={path} options={options} onValueChange={setPath} />
    <pre className="max-w-full whitespace-pre-wrap rounded-lg bg-inset p-3 text-xs leading-relaxed [overflow-wrap:anywhere]">
      {path === 'SKILL.md' ? query.data.markdown : attachmentPreview(files[path], query.data.fileEncodings?.[path])}
    </pre>
  </>;
}

export default function CustomizationLibraryPage() {
  const { t, language } = useI18n();
  const { query, setQuery } = useQueryState();
  const discover = query.get('discover') === '1';
  const filter = query.get('q') ?? '';
  const kind = componentKinds.find(value => value === query.get('kind')) ?? '';
  const [run, setRun] = useState('');
  const [panel, setPanel] = useState<'manage' | CatalogEntry>();
  const history = useResource<RunSummary[]>(runsPath);
  const url = catalogPath + (run ? '?runId=' + encodeURIComponent(run) : '');
  const catalog = useResource<CatalogEntry[]>(url);
  const unavailable = serviceUnavailable(catalog.error);
  const rows = (catalog.data ?? []).filter(row => matchesComponent(row, kind, filter, t));
  const groups = groupComponents(rows.filter(row => catalogPlugin(row)), catalogPlugin, row => row.catalogGroup ?? '');
  const standalone = rows.filter(row => !catalogPlugin(row));
  if (standalone.length) groups.unshift({ items: standalone });
  const title = t('Plugin library', '插件库');
  const discovery = t('Discover plugins', '发现插件');
  const manage = t('Import & manage', '导入与管理');
  function setFilter(name: 'q' | 'kind' | 'discover', value: string) {
    void setQuery(params => {
      if (value) params.set(name, value); else params.delete(name);
    }, { replace: name === 'q' });
  }
  const close = () => {
    if (panel === 'manage') catalog.refresh();
    setPanel(undefined);
  };
  return <section className="page content-start" aria-labelledby="customization-library-title">
    <PageHeader title={title} titleId="customization-library-title"
      subtitle={discover
        ? t('Review public plugins and import selected components as drafts.', '搜索公开插件，检查后将所选组件导入为草稿。')
        : t('Components available to the customization agent.', '定制 Harness 时，Agent 可以从这里选择组件。')}
      actions={<>
        <a className="btn" href={customizationHref}>{t('New customization', '新建定制')}</a>
        <button type="button" className="btn btn--primary" id="customization-manage" disabled={unavailable}
          onClick={() => setPanel('manage')}>{manage}</button>
      </>} />
    <div className="flex flex-wrap items-center justify-between gap-2">
      <SegmentedControl label={title} selection={discover ? 'discover' : 'catalog'}>
        <button type="button" className="btn btn--sm" aria-pressed={!discover}
          onClick={() => setFilter('discover', '')}>{t('Available components', '可用组件')}</button>
        <button type="button" className="btn btn--sm" id="customization-discover" aria-pressed={discover}
          onClick={() => setFilter('discover', '1')}>{discovery}</button>
      </SegmentedControl>
      {!!history.data?.length && <Select id="customization-library-scope" className="max-w-72" value={run}
        aria-label={discover ? t('Project from a previous run', '选择历史运行对应的项目')
          : t('Include components from a run’s project', '同时查看所选运行的项目组件')} detailsInMenu
        options={[{ value: '', label: t('Shared across projects', '所有项目通用') },
          ...history.data.map(row => ({ value: row.id, label: row.title, detail: new Date(row.createdAt).toLocaleString(language) }))]}
        onValueChange={setRun} />}
      {history.error && !unavailable && <button className="btn btn--ghost" onClick={history.refresh}>
        {t('Retry loading projects', '重新读取项目列表')}</button>}
    </div>
    {catalog.error && (!discover || unavailable) ? <ServiceError error={catalog.error}
      message={t('Could not read the catalog.', '无法读取组件目录。')}
      retry={() => { catalog.refresh(); if (history.error) history.refresh(); }} />
    : discover ? <DiscoveryPanel runId={run} onManage={() => setPanel('manage')} /> : <>
    <div className="flex flex-wrap items-center gap-2">
      <SearchInput id="customization-library-search" className="min-w-52 grow basis-64"
        label={t('Search components', '搜索组件')} placeholder={t('Plugin, component or source', '插件、组件或来源')}
        value={filter} onChange={value => setFilter('q', value)} disabled={!!panel} />
      <Select id="customization-available-kind" value={kind} onValueChange={value => setFilter('kind', value)}
        aria-label={t('Component type', '组件类型')}
        options={[{ value: '', label: t('All types', '全部类型') },
          ...componentKinds.map(value => ({ value, label: componentLabel(value, t) }))]} />
    </div>
    {!catalog.data ? <Skeleton label={t('Loading components…', '正在读取组件…')} />
      : !rows.length ? <p className="p-10 text-center text-muted">{t('No matching components.', '没有符合条件的组件。')}</p>
      : groups.map(({ plugin, items }) => <div key={items[0].id} className="grid gap-3">
        {plugin && <PluginHeading plugin={plugin} />}
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-3">
          {items.map(entry => <li key={entry.id} className="min-w-0">
            <button type="button" aria-haspopup="dialog" data-component={entry.id}
              className="flex h-full w-full flex-col items-start gap-2 rounded-xl border border-line bg-panel p-4 text-start text-sm hover:border-accent [overflow-wrap:anywhere]"
              onClick={() => setPanel(entry)}>
              <span className="flex w-full flex-wrap items-center gap-2">
                <strong>{entry.name}</strong><span className="ml-auto text-xs text-muted">{entry.version}</span>
              </span>
              <span className="mb-2 line-clamp-3 leading-relaxed text-muted">{entry.description}</span>
              <span className="mt-auto flex w-full flex-wrap items-center gap-2 text-xs">
                <span className="badge">{componentLabel(entry.component?.kind, t)}</span>
                <span className="text-muted">{harnessLimit(entry.component, t)}</span>
                <span className="ml-auto text-accent-ink"><SourceLabel origin={entry} /></span>
              </span>
            </button>
          </li>)}
        </ul>
      </div>)}
    </>}
    {panel && <Drawer open id="customization-library-panel" onClose={close} closeLabel={t('Close', '关闭')}
      labelledBy="customization-library-heading" header={<h2 id="customization-library-heading">{panel === 'manage' ? manage : panel.name}</h2>}>
      {panel === 'manage' ? <RegistryPanel runId={run || undefined} harness={history.data?.find(row => row.id === run)?.harness} /> :
        <div className="grid min-w-0 gap-3 text-sm [overflow-wrap:anywhere]">
          <p>{panel.description}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <span className="badge">{componentLabel(panel.component?.kind, t)}</span>
            <span>{panel.version}</span><span>{panel.author}</span><span>{licenseLabel(panel.license, t)}</span>
          </div>
          <p className="text-xs text-muted">{t('Source', '来源')} <SourcePath origin={panel} /></p>
          {panel.component && <Dependencies component={panel.component} />}
          {panel.plugin && <PluginHeading plugin={panel.plugin} expandGaps />}
          <Contents url={url + (run ? '&' : '?') + 'id=' + encodeURIComponent(panel.id)} />
        </div>}
    </Drawer>}
  </section>;
}
