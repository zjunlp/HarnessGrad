import { useState } from 'react';
import Popover from '../../components/primitives/Popover';
import { SelectChevron } from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { CatalogEntry } from '../../../../../customization/contract';

export default function PreviewCatalog({ entries }: { entries: CatalogEntry[] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return <Popover id="preview-catalog" open={open} onOpenChange={setOpen}
    width={408} maxHeight={434} align="end" anchorClassName="btn btn--ghost btn--sm gap-1 rounded-full text-muted"
    panelClassName="text-sm [overflow-wrap:anywhere]"
    label={<>{t('Available plugins', '可用插件')} {entries.length} <SelectChevron /></>}>
    {() => <>
      <p className="border-b border-line px-4 py-3 text-xs text-muted">
        {t('The customization agent chooses plugins for each task. It can also create a new one.',
          '定制 Agent 会按任务自行选用插件，也可以新建。')}
      </p>
      <ul className="divide-y divide-line px-4">
        {entries.map(entry => <li key={entry.id} className="grid min-w-0 gap-1 py-3">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-medium">{entry.name}</span>
            <span className="text-xs text-muted">{entry.version}</span>
          </div>
          <p>{entry.description}</p>
          <div className="flex flex-wrap gap-x-2 text-xs text-muted">
            {entry.author && <span>{entry.author}</span>}
            {entry.license && <span>{entry.license}</span>}
          </div>
          <p className="text-xs text-muted">{t('Source', '来源')} <code>{entry.source || entry.id}</code></p>
        </li>)}
      </ul>
      {!entries.length && <p className="px-4 py-3 text-muted">{t('No plugins in the catalog.', '目录里暂时没有插件。')}</p>}
    </>}
  </Popover>;
}
