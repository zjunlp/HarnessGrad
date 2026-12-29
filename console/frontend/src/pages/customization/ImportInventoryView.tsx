import { useState } from 'react';
import type { ComponentFields } from '../../../../../customization/src/component-contract';
import type { ImportFile, ImportInventory } from '../../../../../customization/src/import-contract';
import type { RegistryEntry } from '../../../../../customization/src/registry-contract';
import { useI18n } from '../../core/preferences';
import { availabilityLabel, dependencyRows, fileGroups } from './importInventory';

type Availability = Pick<RegistryEntry, 'availability'> & { state?: RegistryEntry['state'] };

export function AvailabilityBadge({ availability, state }: Availability) {
  const { t } = useI18n();
  if (!availability) return null;
  const style = availability.status === 'blocked' ? ' badge--warn'
    : availability.status === 'ready' && state === 'published' ? ' badge--ok' : '';
  return <span className={'badge' + style} data-availability={availability.status}>
    {availabilityLabel(availability, t, state)}
  </span>;
}

export function AvailabilityReasons({ availability }: Availability) {
  if (!availability?.reasons.length) return null;
  return <ul className="grid gap-1 text-xs text-warn">
    {availability.reasons.map((reason, i) => <li key={i}>{reason}</li>)}
  </ul>;
}

export function Dependencies({ component, empty }: { component: ComponentFields; empty?: string }) {
  const { t } = useI18n();
  const rows = dependencyRows(component, t);
  if (!rows.length) return empty ? <p className="text-xs text-muted">{empty}</p> : null;
  return <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
    {rows.map(({ label, values }) => <div className="contents" key={label}>
      <dt className="text-muted">{label}</dt>
      <dd>{values.join(t(', ', '、'))}</dd>
    </div>)}
  </dl>;
}

export function InventoryFileList({ files, related }: { files: ImportFile[]; related: ReadonlySet<ImportFile> }) {
  const { t, language } = useI18n();
  return <ul className="mt-1 max-h-60 divide-y divide-line overflow-auto rounded-lg bg-inset px-2">
    {files.map(file => <li key={(related.has(file) ? 'plugin/' : 'component/') + file.path} className="grid gap-1 py-1.5">
      <div className="flex flex-wrap items-baseline gap-x-2">
        {related.has(file) && <span className="badge">{t('Plugin source', '插件原件')}</span>}
        {file.sourcePath && <span className="text-muted">
          {file.action === 'install' && !file.missing ? t('Target path', '安装路径') : t('Component path', '组件内路径')}
        </span>}
        <code className="min-w-0">{file.path}</code>
        {file.bytes !== undefined && <span className="ms-auto text-muted">
          {file.bytes.toLocaleString(language)} {t('bytes', '字节')}
        </span>}
      </div>
      {file.sourcePath && <span className="text-muted">{t('Original path', '原始路径')} <code>{file.sourcePath}</code></span>}
      {file.reason && <span className="text-muted">{file.reason}</span>}
      {file.sha256 && <details className="text-muted">
        <summary className="cursor-pointer">SHA-256</summary>
        <code>{file.sha256}</code>
      </details>}
    </li>)}
  </ul>;
}

export default function ImportInventoryView({ inventory, component, originals, pending }: {
  inventory?: ImportInventory; component?: ComponentFields; originals?: string; pending?: RegistryEntry['availability'];
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  if (!inventory) return component ? <Dependencies component={component} /> : null;
  const preview = inventory.phase === 'preview';
  const related = new Set(inventory.related);
  const files = [...inventory.files, ...related];
  const groups = fileGroups(files.filter(file => !file.missing), t);
  const missing = files.filter(file => file.missing);
  if (missing.length) groups.push({ action: 'missing', label: t('Not retrieved', '未取得'), files: missing });
  const dependencies = <Dependencies component={{ ...component, dependencies: inventory.dependencies }}
    empty={preview ? t('No dependencies detected in the preview.', '预览中暂未发现依赖。')
      : t('No dependencies detected.', '未识别到依赖。')} />;
  return <div className="grid min-w-0 gap-2 text-xs [overflow-wrap:anywhere]" data-inventory={inventory.phase}>
    {!preview && <>
      <h4 className="text-sm font-medium">{t('Dependencies', '运行依赖')}</h4>
      {dependencies}
    </>}
    <details className="min-w-0" onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary className="cursor-pointer text-accent-ink">
        <span>{preview ? t('Files and dependencies', '文件与依赖') : t('Import details', '导入明细')}</span>
        {groups.map(group => <span key={group.action} className={'ms-3 inline-block ' + (group.action === 'missing' ? 'text-warn' : 'text-muted')}>
          {group.label} {group.files.length}
        </span>)}
      </summary>
      {expanded && <div className="mt-2 grid min-w-0 gap-3">
        {preview && dependencies}
        {pending && <AvailabilityReasons availability={pending} />}
        {groups.map(group => <section key={group.action} className="min-w-0" data-file-action={group.action}>
          <h5 className="font-medium">{group.label} {group.files.length}</h5>
          <InventoryFileList files={group.files} related={related} />
        </section>)}
      </div>}
    </details>
    {originals && !preview && groups.some(group => group.action === 'archive') && <div className="flex flex-wrap items-center gap-2">
      <a className="btn btn--sm" href={originals} download>{t('Download archived originals', '下载归档原件')}</a>
      <span className="text-muted">{t('For private review only. Do not install or run these files. See index.json for original paths.',
        '仅供私下核对，请勿安装或执行。原始路径见 index.json。')}</span>
    </div>}
  </div>;
}
