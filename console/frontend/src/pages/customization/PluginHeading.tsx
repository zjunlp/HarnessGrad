import type { PluginSource } from '../../../../../customization/src/plugin-contract';
import { useI18n } from '../../core/preferences';

export default function PluginHeading({ plugin, expandGaps = false }: { plugin: PluginSource; expandGaps?: boolean }) {
  const { t } = useI18n();
  const format = {
    codex: 'Codex', claude: 'Claude', native: t('Native', '原生'),
    project: t('Project', '项目'), catalog: t('Catalog', '目录'),
  }[plugin.format];
  return <div className="grid min-w-0 gap-1 rounded-lg bg-inset px-3 py-2 text-xs [overflow-wrap:anywhere]"
    data-plugin={plugin.id} data-plugin-version={plugin.version}>
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      <span className="font-medium text-ink">{plugin.name}</span>
      <span className="text-muted">{format} {t('plugin', '插件')}</span>
      <span className="ms-auto text-muted">{t('Upstream version', '上游版本')} {plugin.version}</span>
    </div>
    <details className="text-muted">
      <summary className="cursor-pointer">{t('Source details', '来源详情')}</summary>
      <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt>{t('Plugin ID', '插件标识')}</dt><dd><code>{plugin.id}</code></dd>
        {plugin.manifest && <><dt>{t('Manifest', '清单')}</dt><dd><code>{plugin.manifest}</code></dd></>}
        {plugin.revision && <><dt>{t('Revision', '修订号')}</dt><dd><code>{plugin.revision}</code></dd></>}
      </dl>
    </details>
    {!!plugin.gaps?.length && <details open={expandGaps} className="text-warn">
      <summary className="cursor-pointer">{t('Compatibility gaps', '适配缺口')} {plugin.gaps.length}</summary>
      <ul className="mt-1 grid list-disc gap-1 ps-4 text-muted">
        {plugin.gaps.map((gap, i) => <li key={i}>{gap}</li>)}
      </ul>
    </details>}
  </div>;
}
