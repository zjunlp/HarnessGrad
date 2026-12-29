import type { ComponentFields } from '../../../../../customization/src/component-contract';
import type { ImportFile } from '../../../../../customization/src/import-contract';
import type { RegistryEntry } from '../../../../../customization/src/registry-contract';

type Translate = (en: string, zh: string) => string;
type Availability = RegistryEntry['availability'];

export function canStage({ availability }: Pick<RegistryEntry, 'availability'>) {
  return availability?.status !== 'blocked';
}

export function canDistribute({ availability }: Pick<RegistryEntry, 'availability'>) {
  return !availability || availability.status === 'ready';
}

export function availabilityLabel(availability: Availability, t: Translate, state?: RegistryEntry['state']) {
  switch (availability?.status) {
    case 'blocked': return t('Library only', '仅收录');
    case 'unverified': return t('Not verified', '待核验');
    case 'ready': return state === 'published' ? t('Available', '可用')
      : state === 'draft' ? t('Ready for review', '可审核发布') : t('Checks passed', '检查通过');
  }
}

export function fileGroups(files: ImportFile[], t: Translate) {
  const groups: Record<ImportFile['action'], ImportFile[]> = { install: [], archive: [], exclude: [] };
  for (const file of files) groups[file.action].push(file);
  return [
    { action: 'install', label: t('For delivery', '随组件交付'), files: groups.install },
    { action: 'archive', label: t('Archive only', '仅归档'), files: groups.archive },
    { action: 'exclude', label: t('Excluded', '不导入'), files: groups.exclude },
  ].filter(group => group.files.length);
}

// Group explicit requirements and detected dependencies without treating detection
// as proof of availability. The service reports readiness independently.
export function dependencyRows(component: ComponentFields, t: Translate) {
  const { runtime, requires, dependencies: deps } = component;
  const rows: { label: string; values: string[] }[] = [];
  const add = (label: string, values?: string[]) => {
    if (values?.length) rows.push({ label, values: [...new Set(values)] });
  };
  add(t('Components', '依赖组件'), requires?.map(r => r.name + (r.optional ? t(' (optional)', '（可选）') : '')));
  add('Python', [...(runtime?.python ? [runtime.python] : []), ...(deps?.python ?? [])]);
  add(t('Packages', '依赖包'), [...(runtime?.packages ?? []), ...(deps?.packages ?? [])]);
  add(t('Commands', '命令'), deps?.commands);
  add(t('Services', '外部服务'), deps?.services);
  if (deps?.network) add(t('Network', '联网'), [t('Required', '需要')]);
  add(t('Notes', '说明'), deps?.notes);
  return rows;
}

export function importSummary(created: string[], entries: RegistryEntry[], t: Translate) {
  if (!created.length) return t('The source files have not changed.', '来源文件没有变化。');
  const keys = new Set(created);
  const rows = entries.filter(entry => keys.has(entry.key));
  const parts = [t(`New drafts ${created.length}`, `新增草稿 ${created.length}`)];
  for (const status of ['ready', 'blocked', 'unverified'] as const) {
    const count = rows.filter(entry => entry.availability?.status === status).length;
    if (count) parts.push(availabilityLabel({ status, reasons: [] }, t, 'draft') + ' ' + count);
  }
  return parts.join(t(', ', '，'));
}
