import { useState } from 'react';
import Popover from '../../components/primitives/Popover';
import Select, { SelectChevron } from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { CatalogEntry, Harness, Origin } from '../../../../../customization/contract';
import { componentKinds } from '../../../../../customization/src/component-contract';
import { supportsHarness } from '../../../../../customization/src/component-selection';
import { catalogPlugin, componentLabel, componentUsage, groupComponents, harnessLimit, licenseLabel, matchesComponent, requiredHarness } from './componentTypes';
import { Dependencies } from './ImportInventoryView';
import PluginHeading from './PluginHeading';

export function SourceLabel({ origin }: { origin: Origin }) {
  const { t } = useI18n();
  if (/^hg-project(?:-[a-f0-9]{24})?\//.test(origin.id)) return t('Project library', '项目库');
  if (/^hg-private(?:-[a-f0-9]{24})?\//.test(origin.id)) return t('Private library', '私人库');
  return origin.source?.startsWith('customization/catalog/') ? t('Built in', '内置') : t('Catalog', '组件目录');
}

export function SourcePath({ origin }: { origin: Origin }) {
  const source = origin.source || origin.id;
  try {
    const url = new URL(source);
    if (url.protocol === 'https:' && !url.username && !url.password) {
      return <a href={url.href} target="_blank" rel="noopener noreferrer">{source}</a>;
    }
  } catch {
    // Bundled components have repository paths.
  }
  return <code>{source}</code>;
}

export function ComponentFilters({ id, filter, onFilter, kind, onKind }: {
  id: string; filter: string; onFilter: (value: string) => void; kind: string; onKind: (value: string) => void;
}) {
  const { t } = useI18n();
  return <div className="flex min-w-0 items-center gap-2">
    <input type="search" className="input min-w-0 flex-1 text-sm" value={filter} aria-label={t('Filter components', '筛选组件')}
      placeholder={t('Plugin, component or source', '插件、组件或来源')} onChange={e => onFilter(e.currentTarget.value)} />
    <Select id={id + '-kind'} value={kind} aria-label={t('Component type', '组件类型')} onValueChange={onKind}
      options={[{ value: '', label: t('All types', '全部类型') },
        ...componentKinds.map(value => ({ value, label: componentLabel(value, t) }))]} />
  </div>;
}

export default function CustomizationCatalog({ entries, harness }: { entries: CatalogEntry[]; harness: Harness }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState('');
  const rows = entries.filter(entry => matchesComponent(entry, kind, filter, t));
  const groups = groupComponents(rows, catalogPlugin, entry => entry.catalogGroup ?? '');
  const available = entries.filter(entry => supportsHarness(entry.component, harness));
  return <Popover id="customization-catalog" open={open} onOpenChange={setOpen}
    width={408} maxHeight={434} align="end" anchorClassName="btn btn--ghost btn--sm gap-1 rounded-full text-muted"
    panelClassName="text-sm [overflow-wrap:anywhere]"
    label={<>{t('Available components', '可用组件')} {available.length} <SelectChevron /></>}>
    {() => <>
      {!!entries.length && <div className="border-b border-line px-4 py-2">
        <ComponentFilters id="customization-catalog" filter={filter} onFilter={setFilter} kind={kind} onKind={setKind} />
      </div>}
      <div className="divide-y divide-line px-4">
        {groups.map(({ plugin, items }) => <div key={items[0].id}>
          {plugin && <div className="pt-3"><PluginHeading plugin={plugin} /></div>}
          <ul className="divide-y divide-line">
            {items.map(entry => {
              const required = requiredHarness(entry.component);
              const unavailable = !supportsHarness(entry.component, harness);
              return <li key={entry.id} data-component={entry.id} data-kind={entry.component?.kind ?? 'skill'}
                data-compatible={!unavailable} className="grid min-w-0 gap-1 py-3 data-[compatible=false]:text-muted">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{entry.name}</span>
                  <span className="badge" title={componentUsage(entry.component?.kind, t)}>{componentLabel(entry.component?.kind, t)}</span>
                  <span className="text-xs text-muted">{plugin && t('Component ', '组件版本 ')}{entry.version}</span>
                  <span className="ms-auto text-xs text-accent-ink"><SourceLabel origin={entry} /></span>
                </div>
                {required && <span className={unavailable ? 'text-xs text-warn' : 'text-xs text-muted'}>
                  {harnessLimit(entry.component, t)}
                </span>}
                <p>{entry.description}</p>
                {entry.component?.entry && <p className="text-xs text-muted">{t('Entry file', '入口文件')} <code>{entry.component.entry}</code></p>}
                {entry.component && <Dependencies component={entry.component} />}
                {entry.upstreamId && <p className="text-xs text-muted">{t('Upstream component', '上游组件')} {entry.upstreamId}</p>}
                {entry.component?.derivedFrom && <p className="text-xs text-muted">
                  {t('Derived from', '改编自')} <SourcePath origin={entry.component.derivedFrom} />
                </p>}
                <div className="flex flex-wrap gap-x-2 text-xs text-muted">
                  {entry.author && <span>{entry.author}</span>}
                  {entry.license && <span>{licenseLabel(entry.license, t)}</span>}
                </div>
                <p className="text-xs text-muted">{t('Source', '来源')} <SourcePath origin={entry} /></p>
                {entry.componentSha256 && <details className="text-xs text-muted">
                  <summary className="cursor-pointer">{t('Component hash', '组件摘要')} SHA-256</summary>
                  <code>{entry.componentSha256}</code>
                </details>}
              </li>;
            })}
          </ul>
        </div>)}
      </div>
      {!rows.length && <p className="px-4 py-3 text-muted">{entries.length
        ? t('No matching components.', '没有符合条件的组件。')
        : t('No published components yet. Import one in the plugin library.', '暂无已发布的组件，可在插件管理中导入。')}</p>}
    </>}
  </Popover>;
}
