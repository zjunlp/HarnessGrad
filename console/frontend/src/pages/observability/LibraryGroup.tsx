import { useState, type ReactNode } from "react";
import { useI18n } from "../../core/preferences";
import type { Version } from "./LibraryDetails";
import { matches, type Library } from "./RunPicker";
import { versionCaption, versionTitle } from "./versionLabels";
import { versionTree } from "./versionTree";

export function LibraryGroup({ library, query, current, disabled, select, initial }: {
  library: Library; query: string; current?: string; disabled: boolean; select: (version: Version) => void; initial: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(initial || !!query);
  const [closed, setClosed] = useState<string[]>([]);
  const { children, size } = versionTree(library.versions, v => matches(query, library.name, v.number, v.label,
    v.display_name, v.method_id ?? undefined, versionTitle(v, t), v.origin.run, v.origin.name, v.git_tree ?? v.checkpoint));
  if (!size) return null;

  function branch(v: Version): ReactNode {
    const descendants = children.get(v.id) ?? [];
    const show = !closed.includes(v.id);
    const title = versionTitle(v, t);
    return <li key={v.id}>
      <div className="picker-branch">
        {descendants.length ? <button type="button" className="picker-toggle" aria-expanded={show}
          aria-label={(show ? t("Collapse ", "折叠 ") : t("Expand ", "展开 ")) + title}
          onClick={() => setClosed(prev => show ? [...prev, v.id] : prev.filter(id => id !== v.id))} />
          : <span className="picker-leaf" aria-hidden="true" />}
        <button className="picker-option" type="button" data-kind="library" data-source={v.ref}
          title={title} aria-pressed={current === v.ref} disabled={disabled}
          onClick={() => select(v)}>
          <span className="shrink-0 font-mono text-xs text-accent-ink">{v.number}</span>
          <span className="min-w-0 flex-1 truncate">{versionCaption(v, t)}</span>
          {current === v.ref && <span className="picker-tag">{t("Current", "当前")}</span>}
        </button>
      </div>
      {show && descendants.length > 0 && <ul>{descendants.map(branch)}</ul>}
    </li>;
  }

  const open = expanded;
  return <section className="picker-group">
    <button className="picker-heading" type="button" aria-expanded={open} onClick={() => setExpanded(!open)}>
      <span>{library.name}</span><span>{size}</span>
    </button>
    {open && <ul className="picker-tree">{children.get(null)?.map(branch)}</ul>}
  </section>;
}
