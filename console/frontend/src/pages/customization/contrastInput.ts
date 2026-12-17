import { removedComponents, supportsHarness } from '../../../../../customization/src/component-selection.ts';
import type { CatalogEntry, Component, Harness, Run, StartRequest } from '../../../../../customization/contract';
import type { Variant } from '../../../../../customization/src/contrast-contract';
import { legacyHarness } from './answerHarness.ts';

export function replacements(component: Component, catalog: CatalogEntry[], harness: Harness = legacyHarness) {
  return catalog.filter(entry => {
    const kind = entry.component?.kind ?? 'skill';
    return entry.name === component.name && kind === (component.kind ?? 'skill') &&
      entry.id !== component.origin?.id && supportsHarness(entry.component, harness);
  });
}

// Missing keys keep the installed component. Null removes one. Strings name
// exact catalog IDs. Serialize in installation order for idempotent retries.
export function contrastPlan(items: Component[], edits: ReadonlyMap<string, string | null>, prune: boolean, catalog: CatalogEntry[] = []) {
  const remove: string[] = [];
  const replace: NonNullable<Variant['replace']> = [];
  for (const { name } of items) {
    const id = edits.get(name);
    if (id === null) remove.push(name);
    else if (id) replace.push({ name, catalogId: id });
  }
  const proposed = items.map(item => {
    const id = edits.get(item.name);
    const entry = id && catalog.find(c => c.id === id);
    return entry ? { name: item.name, kind: item.kind, requires: entry.component?.requires } : item;
  });
  const removed = removedComponents(proposed, remove, true, items);
  const orphans = [...removed].slice(remove.length);
  const pruneUnusedTools = prune && orphans.length > 0;
  const hidden = pruneUnusedTools ? removed : new Set(remove);
  const retained = proposed.filter(item => !hidden.has(item.name));
  const conflict = replace.find(item => hidden.has(item.name));
  const missing = retained.find(item => item.requires?.some(dep => !dep.optional && hidden.has(dep.name)));
  return {
    variant: { remove, replace, pruneUnusedTools },
    orphans,
    empty: !retained.length,
    conflict: conflict?.name,
    dependent: missing?.name,
    dependency: missing?.requires?.find(dep => !dep.optional && hidden.has(dep.name))?.name,
  };
}

export function contrastInput(run: Run, variant: Variant): StartRequest {
  return {
    reuseSkill: true, parentId: run.id, goal: run.goal, harness: run.harness,
    ...(run.actorWireApi && { actorWireApi: run.actorWireApi }),
    harnessVersion: run.harnessVersion, trial: run.trial, fileTask: run.fileTask, variant,
  };
}
