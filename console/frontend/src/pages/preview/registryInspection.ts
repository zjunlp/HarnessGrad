import type { ImportInput, RegistryInspection } from '../../../../../customization/src/registry-contract';
import type { PluginSource } from '../../../../../customization/src/plugin-contract';

type Component = RegistryInspection['components'][number];
type Group = { plugin?: PluginSource; items: Component[] };

// Preserve packages that contain only unsupported native features so their
// compatibility gaps are still visible before a user picks components.
export function inspectionGroups(inspection: RegistryInspection): Group[] {
  const groups = inspection.plugins.map(plugin => ({ plugin, items: [] as Component[] }));
  const byId = new Map(groups.map(group => [group.plugin.id, group]));
  const standalone: Group = { items: [] };
  for (const row of inspection.components) {
    const group = row.pluginId ? byId.get(row.pluginId) : undefined;
    (group ?? standalone).items.push(row);
  }
  return standalone.items.length ? [...groups, standalone] : groups;
}

export function togglePaths(previous: ReadonlySet<string>, paths: string[], checked: boolean) {
  const next = new Set(previous);
  for (const path of paths) {
    if (checked) next.add(path);
    else next.delete(path);
  }
  return next;
}

export const importablePaths = (items: Component[]) => items.filter(row => !row.problem).map(row => row.subdir);

// Paths are relative to the original repository. The empty string is a
// valid root component. Never turn an empty selection into a batch import.
export function selectedPaths(inspection: RegistryInspection, paths: ReadonlySet<string>) {
  const subdirs = importablePaths(inspection.components).filter(path => paths.has(path));
  if (!subdirs.length || subdirs.length !== paths.size || new Set(subdirs).size !== subdirs.length) return;
  return subdirs;
}

export function selectedImport(input: ImportInput, inspection: RegistryInspection, paths: ReadonlySet<string>): ImportInput | undefined {
  const subdirs = selectedPaths(inspection, paths);
  if (!subdirs) return;
  const { batch: _batch, ...source } = input;
  return { ...source, subdirs, ...(input.kind === 'github' && inspection.commit ? { expectedCommit: inspection.commit } : {}) };
}
