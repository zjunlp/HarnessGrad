import { useRef, useState } from "react";
import Popover from "../../components/primitives/Popover";
import { SelectChevron } from "../../components/primitives/Select";
import { useI18n } from "../../core/preferences";
import { LibraryGroup } from "../observability/LibraryGroup";
import { matches, useLibraries } from "../observability/RunPicker";
import { launchVersionTitle } from "../observability/versionLabels";
import type { Catalogue } from "./launch";

export type LaunchVersion = NonNullable<Catalogue["library_versions"]>[number];

export default function LaunchVersionPicker({ catalogue, value, disabled, select }: {
  catalogue: Catalogue; value: string; disabled: boolean; select: (ref: string, version?: LaunchVersion) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const resource = useLibraries(open);
  const libraries = resource.data?.libraries ?? [];
  const candidates = catalogue.candidates ?? [];
  const term = query.trim();
  const saved = candidates.filter(c => matches(term, c.name));
  const version = catalogue.library_versions?.find(v => v.ref === value);
  const candidate = candidates.find(c => "candidate:" + c.name === value);
  const label = version ? launchVersionTitle(version, t) : candidate?.name ||
    (value ? t("Unavailable Harness", "此 Harness 暂不可用") : t("Choose a version or saved candidate", "选择版本或已保存的候选"));
  const filters = [
    { id: "all", name: t("All", "全部") },
    { id: "tree", name: t("Version trees", "版本树"), count: libraries.reduce((n, lib) => n + lib.versions.length, 0) },
    { id: "saved", name: t("Saved candidates", "已保存的候选"), count: candidates.length },
  ];
  return <Popover anchorId="f-harness" anchorValue={value} anchorLabel={t("Choose a Harness version", "选择 Harness 版本")}
    id="launch-versions" panelClassName="version-chooser" containerClassName="min-w-0"
    anchorClassName="input dropdown-trigger w-full text-sm" width={560} maxHeight={520}
    label={<><span className="truncate" title={label}>{label}</span><SelectChevron /></>}
    initialFocus={input} open={open} onOpenChange={next => {
      setOpen(next);
      if (next) { setQuery(""); setFilter("all"); }
    }}>
    {close => open && <>
      <input className="input w-full" ref={input} type="search" aria-label={t("Search versions", "搜索版本")}
        placeholder={t("Search library, version, method or candidate", "搜索库名、版本号、改进方法或候选名")}
        value={query} onChange={event => setQuery(event.target.value)} />
      <div className="picker-filters" role="group" aria-label={t("Version source", "版本来源")}>
        {filters.map(f => <button type="button" key={f.id} data-filter={f.id} aria-pressed={filter === f.id}
          onClick={() => setFilter(f.id)}>{f.name} {f.count != null && <small>{f.count}</small>}</button>)}
      </div>
      <div className="picker-results" key={filter + ":" + term}>
        {filter !== "saved" && <>
          {resource.loading && <p role="status" className="picker-empty">{t("Loading libraries…", "正在读取版本库…")}</p>}
          {resource.error && <p className="picker-empty">{t("Library unavailable.", "版本库暂不可用。")} <button
            type="button" className="underline" onClick={resource.refresh}>{t("Retry", "重试")}</button></p>}
          {libraries.map((lib, index) => <LibraryGroup key={lib.id} library={lib} current={value} query={term}
            initial={value.startsWith("library:") ? lib.versions.some(v => v.ref === value) : !candidate && index === 0}
            disabled={disabled} select={v => { select(v.ref, { ...v, library: lib.name }); close(); }} />)}
        </>}
        {filter !== "tree" && saved.length > 0 && <section className="picker-group">
          <h3 className="picker-heading"><span>{t("Saved candidates", "已保存的候选")}</span><span>{saved.length}</span></h3>
          {saved.map(c => <button className="picker-option" type="button" key={c.name} disabled={disabled}
            data-source={"candidate:" + c.name} aria-pressed={candidate === c}
            onClick={() => { select("candidate:" + c.name); close(); }}>
            <span className="min-w-0 flex-1 truncate">{c.name}</span>
            {candidate === c && <span className="picker-tag">{t("Current", "当前")}</span>}
          </button>)}
        </section>}
        <p className="picker-empty picker-no-matches">{t("No matching versions", "没有匹配的版本")}</p>
      </div>
    </>}
  </Popover>;
}
