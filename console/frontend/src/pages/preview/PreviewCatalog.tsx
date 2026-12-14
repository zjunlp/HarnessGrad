import { useState } from 'react';
import Popover from '../../components/primitives/Popover';
import { SelectChevron } from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { CatalogEntry, Origin } from '../../../../../customization/contract';

export function SourceLabel({ origin }: { origin: Origin }) {
  const { t } = useI18n();
  if (/^hg-project(?:-[a-f0-9]{24})?\//.test(origin.id)) return t('Project library', '项目库');
  if (/^hg-private(?:-[a-f0-9]{24})?\//.test(origin.id)) return t('Private library', '私人库');
  return t('Catalog', '组件目录');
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

export default function PreviewCatalog({ entries }: { entries: CatalogEntry[] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const text = filter.trim().toLowerCase();
  const rows = text ? entries.filter(entry =>
    [entry.id, entry.name, entry.description, entry.author, entry.source, ...(entry.tags ?? [])].join(' ').toLowerCase().includes(text)) : entries;
  return <Popover id="preview-catalog" open={open} onOpenChange={setOpen}
    width={408} maxHeight={434} align="end" anchorClassName="btn btn--ghost btn--sm gap-1 rounded-full text-muted"
    panelClassName="text-sm [overflow-wrap:anywhere]"
    label={<>{t('Available components', '可用组件')} {entries.length} <SelectChevron /></>}>
    {() => <>
      {entries.length > 5 && <div className="border-b border-line px-4 py-2">
        <input type="search" className="input w-full text-sm" value={filter} aria-label={t('Filter components', '筛选组件')}
          placeholder={t('Find a component or source', '搜索组件或来源')} onChange={e => setFilter(e.currentTarget.value)} />
      </div>}
      <ul className="divide-y divide-line px-4">
        {rows.map(entry => <li key={entry.id} data-component={entry.id} className="grid min-w-0 gap-1 py-3">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-medium">{entry.name}</span>
            <span className="text-xs text-muted">{entry.version}</span>
            <span className="ms-auto text-xs text-accent-ink"><SourceLabel origin={entry} /></span>
          </div>
          <p>{entry.description}</p>
          {entry.component?.entry && <p className="text-xs text-muted">{t('Tool', '工具')} <code>{entry.component.entry}</code></p>}
          {!!entry.component?.requires?.length && <p className="text-xs text-muted">
            {t('Requires', '依赖')} {entry.component.requires.map(item => item.name).join(', ')}
          </p>}
          {entry.upstreamId && <p className="text-xs text-muted">{t('Upstream', '上游版本')} {entry.upstreamId}</p>}
          <div className="flex flex-wrap gap-x-2 text-xs text-muted">
            {entry.author && <span>{entry.author}</span>}
            {entry.license && <span>{entry.license}</span>}
          </div>
          <p className="text-xs text-muted">{t('Source', '来源')} <SourcePath origin={entry} /></p>
          {entry.componentSha256 && <details className="text-xs text-muted">
            <summary className="cursor-pointer">{t('Component hash', '组件摘要')} SHA-256</summary>
            <code>{entry.componentSha256}</code>
          </details>}
        </li>)}
      </ul>
      {!rows.length && <p className="px-4 py-3 text-muted">{t('No matching components.', '没有符合条件的组件。')}</p>}
    </>}
  </Popover>;
}
