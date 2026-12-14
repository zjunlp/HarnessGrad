import type { Version } from './LibraryDetails';

// Keep the path to each match even when the filter excludes its ancestors.
export function versionTree(versions: Version[], matches: (version: Version) => boolean) {
  const nodes = new Map(versions.map(v => [v.id, v]));
  const visible = new Set<string>();
  for (const v of versions) {
    if (!matches(v)) continue;
    let item: Version | undefined = v;
    while (item && !visible.has(item.id)) {
      visible.add(item.id);
      item = item.parent ? nodes.get(item.parent) : undefined;
    }
  }
  const children = new Map<string | null, Version[]>();
  for (const v of versions) {
    if (!visible.has(v.id)) continue;
    const parent = v.parent && nodes.has(v.parent) ? v.parent : null;
    const siblings = children.get(parent) ?? [];
    siblings.push(v);
    children.set(parent, siblings);
  }
  return { children, size: visible.size };
}
