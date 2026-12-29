import type { CatalogEntry, Harness, Run, Skill } from '../../../../../customization/contract';
import type { ComponentKind } from '../../../../../customization/src/component-contract';
import { componentHarness as requiredHarness, supportsHarness } from '../../../../../customization/src/component-selection.ts';
import { mcpPaths } from '../../../../../customization/src/harness.ts';
import type { PluginSource } from '../../../../../customization/src/plugin-contract';
import { isLicenseConflict } from '../../../../../customization/src/registry-contract.ts';
import { harnessName, isHarness, legacyHarness } from './answerHarness.ts';

export { requiredHarness };

type Translate = (en: string, zh: string) => string;

export function licenseLabel(license: string | undefined, t: Translate) {
  return isLicenseConflict(license) ? t('Conflicting license declarations', '许可声明不一致') : license;
}

export function components(run: Run) {
  return run.skills ?? (run.skill ? [run.skill] : []);
}

export function deliveryConfigPaths(run: Run) {
  if (run.stage !== 'ready' || !(run.delivery?.archiveSha256 || run.downloadUrl)) return [];
  const harness = run.harness ?? legacyHarness;
  const kinds = new Set(components(run).map(item => item.kind));
  return [
    ...(kinds.has('instruction') ? [{ archive: 'AGENTS.md', project: 'AGENTS.md' }] : []),
    ...(kinds.has('mcp') && isHarness(harness) ? [mcpPaths(harness)] : []),
  ];
}

export function deliveryConfigs(run: Run) {
  return deliveryConfigPaths(run).map(item => item.archive);
}

// Interpret a recorded name only against its own revision. A tool's SKILL.md
// read does not prove that the script ran, nor does a load prove improvement.
export function usageLabel(item: Skill | undefined, t: Translate) {
  if (!item) return t('Component material read', '已读取组件材料');
  return {
    instruction: t('Instructions loaded', '已加载指令'),
    mcp: t('MCP instructions read', '已读取 MCP 说明'),
    reference: t('Reference read', '已读取资料'),
    template: t('Template read', '已读取模板'),
    skill: t('Skill read', '已读取技能'),
    tool: t('Tool instructions read', '已读取工具说明'),
  }[item.kind ?? 'skill'];
}

export function componentLabel(kind: ComponentKind = 'skill', t: Translate) {
  return {
    skill: t('Skill', '技能'),
    instruction: t('Project instructions', '项目指令'),
    reference: t('Reference', '参考资料'),
    template: t('Output template', '输出模板'),
    tool: t('Python tool', 'Python 工具'),
    mcp: t('Local MCP server', '本地 MCP 服务'),
  }[kind];
}

export function componentUsage(kind: ComponentKind = 'skill', t: Translate) {
  return {
    skill: t('Read SKILL.md for the workflow.', '按需读取 SKILL.md 中的操作步骤。'),
    instruction: t('Merge into AGENTS.md at the project root to load at session start.', '合并到项目根目录的 AGENTS.md 后，会话启动时自动加载。'),
    reference: t('Consult the reference file as needed.', '按需查阅资料文件。'),
    template: t('Use the template file to format the output.', '按模板文件组织输出。'),
    tool: t('Run the Python script as needed.', '按需运行 Python 脚本。'),
    mcp: t('The local MCP server uses stdio and requires Linux, Bubblewrap and the Python 3 standard library.',
      '本地 MCP 服务通过标准输入输出通信，需要 Linux、Bubblewrap 和 Python 3 标准库。'),
  }[kind];
}

export function harnessLimit(component: CatalogEntry['component'], t: Translate) {
  const required = requiredHarness(component);
  return required ? t(harnessName(required) + ' only', '仅支持 ' + harnessName(required)) : undefined;
}

export function incompatibleWith(skills: Skill[], harness: Harness) {
  return skills.find(skill => !supportsHarness(skill, harness));
}

// RegistryEntry.kind describes the import source (GitHub, ZIP, etc.). Only
// component.kind describes what the agent can use. Legacy rows are Skills.
export function matchesComponent(entry: CatalogEntry, kind: string, search: string, t: Translate, extra: unknown[] = []) {
  const type = entry.component?.kind ?? 'skill';
  if (kind && type !== kind) return false;
  const term = search.trim().toLowerCase();
  if (!term) return true;
  const plugin = catalogPlugin(entry);
  return [entry.id, entry.name, entry.description, entry.source, entry.author, entry.license, licenseLabel(entry.license, t),
    plugin?.id, plugin?.name, plugin?.version, plugin?.format, plugin?.revision, plugin?.manifest,
    entry.upstreamId, entry.component?.derivedFrom?.id, entry.component?.derivedFrom?.source, entry.component?.entry,
    type, componentLabel(type, t), requiredHarness(entry.component), ...(entry.tags ?? []), ...extra]
    .join(' ').toLowerCase().includes(term);
}

export function catalogPlugin(entry: CatalogEntry) {
  return entry.plugin ?? entry.component?.plugin;
}

export type ComponentGroup<T> = { plugin?: PluginSource; items: T[] };

// Keep independent entries in place. Package names alone are not unique, and a
// publisher can move the same version to a different revision.
export function groupComponents<T>(items: T[], source: (item: T) => PluginSource | undefined,
  scope?: (item: T) => string): ComponentGroup<T>[] {
  const groups: ComponentGroup<T>[] = [];
  const packages = new Map<string, ComponentGroup<T>>();
  for (const item of items) {
    const plugin = source(item);
    if (!plugin) {
      groups.push({ items: [item] });
      continue;
    }
    const key = JSON.stringify([scope?.(item), plugin.format, plugin.id, plugin.version, plugin.revision, plugin.manifest]);
    const existing = packages.get(key);
    if (existing) existing.items.push(item);
    else {
      const group = { plugin, items: [item] };
      packages.set(key, group);
      groups.push(group);
    }
  }
  return groups;
}
