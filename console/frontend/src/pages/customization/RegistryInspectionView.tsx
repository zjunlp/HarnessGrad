import type { RegistryInspection } from '../../../../../customization/src/registry-contract';
import { useI18n } from '../../core/preferences';
import ImportInventoryView, { AvailabilityBadge, AvailabilityReasons } from './ImportInventoryView';
import PluginHeading from './PluginHeading';
import { importablePaths, inspectionGroups, togglePaths } from './registryInspection';

export default function RegistryInspectionView({ inspection, picked, onPick, busy }: {
  inspection: RegistryInspection; picked: ReadonlySet<string>; onPick: (paths: Set<string>) => void; busy: boolean;
}) {
  const { t } = useI18n();
  const groups = inspectionGroups(inspection);
  const available = importablePaths(inspection.components);
  const count = available.length;
  return <section id="customization-import-inspection" className="grid min-w-0 gap-3 rounded-lg border border-line p-3">
    {!!inspection.components.length && <div className="flex flex-wrap items-baseline gap-2 text-xs">
      <strong>{t('Selected components', '已选组件')} {picked.size}/{count}</strong>
      {count < inspection.components.length && <span className="text-warn">
        {t('Cannot import', '无法导入')} {inspection.components.length - count}
      </span>}
      {!!count && <button className="btn btn--ghost btn--sm ms-auto" type="button" disabled={busy}
        onClick={() => onPick(new Set(picked.size === count ? [] : available))}>
        {picked.size === count ? t('Clear all', '取消全选') : t('Select all', '全选')}
      </button>}
    </div>}
    {inspection.commit && <p className="text-xs text-muted">{t('Commit', '提交号')} <code>{inspection.commit}</code></p>}
    {inspection.problem && <p role="status" className="text-xs text-warn">{inspection.problem}</p>}
    {inspection.incomplete && !inspection.sourceFiles && <p className="text-xs text-warn">
      {t('The list of source files is incomplete.', '来源文件清单不完整。')}
    </p>}
    {inspection.sourceFiles && <details className="min-w-0 text-xs">
      <summary className="cursor-pointer text-accent-ink">
        {t('Source files', '来源文件')} {inspection.sourceFiles.length}
        {inspection.incomplete && <span className="ms-2 text-warn">{t('Partial list', '清单不完整')}</span>}
      </summary>
      {!!inspection.sourceFiles.length && <pre className="mt-2 max-h-60 overflow-auto rounded-lg bg-inset p-2 whitespace-pre-wrap [overflow-wrap:anywhere]">
        {inspection.sourceFiles.join('\n')}
      </pre>}
    </details>}
    {inspection.components.some(item => item.inventory?.phase === 'preview') &&
      <p className="text-xs text-muted">{t('The preview uses file names and declarations. Import to check file contents and dependencies.',
        '预览依据文件名和声明，导入后会检查文件内容和运行依赖。')}</p>}
    {!groups.length && !inspection.problem && <p className="text-sm text-muted">{t('No components found here.', '当前目录下未找到组件。')}</p>}
    <div className="grid max-h-[38vh] min-w-0 gap-3 overflow-y-auto">
      {groups.map(({ plugin, items }) => {
        const paths = importablePaths(items);
        const all = paths.every(path => picked.has(path));
        return <div key={plugin?.id ?? ''} className="grid min-w-0 gap-2">
          {plugin ? <PluginHeading plugin={plugin} expandGaps />
            : !!inspection.plugins.length && <h4 className="text-xs text-muted">{t('Standalone components', '独立组件')}</h4>}
          {!paths.length ? <p className="text-xs text-muted">{t('No importable components in this group.', '这组暂无可导入的组件。')}</p>
            : plugin && <button type="button" className="btn btn--sm justify-self-start" data-select-plugin={plugin.id}
              disabled={busy} aria-pressed={all} onClick={() => onPick(togglePaths(picked, paths, !all))}>
              {all ? t('Deselect plugin components', '取消本包选择')
                : paths.length === items.length ? t('Select plugin components', '选择整包组件')
                  : t('Select available components', '选择本包可选组件')}
            </button>}
          {items.map(row => <div key={row.subdir} className="grid min-w-0 gap-1.5">
            <label className="flex items-start gap-2">
              <input type="checkbox" disabled={busy || !!row.problem} className="mt-1" checked={picked.has(row.subdir)}
                data-component-path={row.subdir} onChange={e => onPick(togglePaths(picked, [row.subdir], e.currentTarget.checked))} />
              <span className="grid min-w-0 gap-0.5 text-xs">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{row.name}</span>
                  {row.problem ? <span className="badge badge--warn">{t('Cannot import', '无法导入')}</span>
                    : <AvailabilityBadge availability={row.availability} />}
                </span>
                <span>{row.description}</span>
                <code className="text-muted">{row.subdir || t('Repository root', '根目录')}</code>
                {row.problem && <span className="text-warn">{row.problem}</span>}
              </span>
            </label>
            <div className="ms-5 grid min-w-0 gap-1">
              {!row.problem && row.availability?.status === 'blocked' && <AvailabilityReasons availability={row.availability} />}
              <ImportInventoryView inventory={row.inventory}
                pending={!row.problem && row.availability?.status === 'unverified' ? row.availability : undefined} />
            </div>
          </div>)}
        </div>;
      })}
    </div>
  </section>;
}
