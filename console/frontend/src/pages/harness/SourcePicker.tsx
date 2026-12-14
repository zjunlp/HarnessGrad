import { useRef, useState, type ReactNode } from "react";
import Popover from "../../components/primitives/Popover";
import { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { LibraryGroup } from "../observability/LibraryGroup";
import { matches, RunGroups, useLibraries } from "../observability/RunPicker";
import { versionTitle } from "../observability/versionLabels";
import { errorText, type Catalogue, type Source } from "./model";

type Props = {
  catalogue: Catalogue | null;
  current: Source | null;
  copying: boolean;
  onSource: (source: Source) => Promise<boolean>;
  onCopy: (run: string, round: number) => Promise<boolean>;
};

function SourceGroup({ label, count, children }: { label: string; count: number; children: ReactNode }) {
  const [expanded, setExpanded] = useState(true);
  return <section className="picker-group">
    <button type="button" className="picker-heading" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <span>{label}</span><span>{count}</span>
    </button>
    {expanded && children}
  </section>;
}

export function SourcePicker({ catalogue, current, copying, onSource, onCopy }: Props) {
  const { t } = useI18n();
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [run, setRun] = useState<string | null>(null);
  const resource = useLibraries(open);
  const libraries = resource.data?.libraries ?? [];
  const roundResource = useResource<{ rounds?: { round: number }[]; curve?: { round: number }[] }>(
    open && run ? "/api/runs/" + encodeURIComponent(run) : null,
  );
  const result = roundResource.data;
  const rounds = [...new Set((result?.rounds ?? result?.curve ?? []).map(entry => entry.round).filter(Number.isInteger))];
  const term = query.trim();
  const groups = [
    { key: "candidate", label: t("Candidates", "候选"), items: catalogue?.candidates ?? [] },
    { key: "builtin", label: t("Built-in", "内置"), items: catalogue?.builtins ?? [] },
  ];
  const filters = [
    { key: "all", label: t("All", "全部"), count: null },
    { key: "library", label: t("Library", "版本库"), count: libraries.reduce((n, lib) => n + lib.versions.length, 0) },
    ...groups.map(g => ({ ...g, count: g.items.length })),
    { key: "run", label: t("Runs", "实验"), count: catalogue?.runs.length ?? 0 },
  ];
  const show = (key: string) => filter === "all" || filter === key;
  return (
    <Popover anchorId="source-picker-button" id="source-picker-options" containerClassName="harness-source-picker min-w-0"
      panelClassName="harness-source-menu version-chooser" label={t("Switch version", "切换版本")}
      open={open} onOpenChange={setOpen} initialFocus={search} width={560} maxHeight={565} align="end">
      {close => open && <>
        <input ref={search} className="input w-full" type="search" id="source-search"
          aria-label={t("Search versions", "搜索版本")} placeholder={t("Search library, version, method or run ID", "搜索库名、版本号、改进方法或实验 ID")}
          value={query} onChange={event => setQuery(event.target.value)} />
        <div className="picker-filters" role="group" aria-label={t("Version source", "版本来源")}>
          {filters.map(g => <button type="button" key={g.key} data-filter={g.key} aria-pressed={filter === g.key}
            onClick={() => { setFilter(g.key); setRun(null); }}>{g.label} {g.count != null && <small>{g.count}</small>}</button>)}
        </div>
        <div id="source-list" key={filter + ":" + term} className="picker-results" aria-label={t("Harness versions", "Harness 版本")}>
          {show("library") && <>
            {resource.loading && <p className="picker-empty" role="status">{t("Loading libraries…", "正在读取版本库…")}</p>}
            {resource.error && <p className="picker-empty">{t("Library unavailable.", "版本库暂不可用。")} <button
              className="underline" type="button" onClick={resource.refresh}>{t("Retry", "重试")}</button></p>}
            {libraries.map((lib, index) => <LibraryGroup key={lib.id} library={lib} query={term} current={current?.id}
              initial={current?.kind === "library" ? lib.versions.some(v => v.ref === current.id) : index === 0}
              disabled={copying} select={async v => {
                if (await onSource({ id: v.ref, name: v.id, label: versionTitle(v, t), version: v, library: lib.name,
                  endpoint: "/api/harness/libraries/" + lib.id + "/" + v.id, kind: "library", files: [] })) close();
              }} />)}
          </>}
          {groups.map(group => {
            if (!show(group.key)) return null;
            const items = group.items.filter(item => matches(term, item.name, item.label, item.snapshot));
            return items.length > 0 && <SourceGroup key={group.key} label={group.label} count={items.length}>
              {items.map(item => <button key={item.id} type="button" data-source={item.id} data-kind={item.kind} disabled={copying}
                className="picker-option" title={item.label} aria-pressed={current?.id === item.id}
                onClick={async () => { if (await onSource(item)) close(); }}>
                <span className="min-w-0 flex-1 truncate font-mono">{item.label}</span>
                {current?.id === item.id && <span className="picker-tag">{t("Current", "当前")}</span>}
                <span className="text-xs text-muted">{item.kind === "builtin" ? t("Read-only", "只读")
                  : t(item.files.length + " files", item.files.length + " 个文件")}</span>
              </button>)}
            </SourceGroup>;
          })}
          {show("run") && !!catalogue?.runs.length && <RunGroups runs={catalogue.runs} libraries={libraries} query={term}
            selected={run} disabled={copying} select={id => setRun(id === run ? null : id)}
            rounds={id => <div className="flex min-h-11 flex-wrap items-center gap-2 px-2 py-2">
              {roundResource.loading || roundResource.refreshing
                ? <p role="status" className="text-sm text-muted">{t("Loading rounds…", "读取轮次…")}</p>
                : roundResource.error
                  ? <p role="status" className="text-sm text-muted">{errorText(roundResource.error)}</p>
                  : rounds.length
                    ? <><span className="text-xs text-muted">{t("Copy as candidate", "复制为候选")}</span>
                      {rounds.map(round => <button key={round} type="button" className="btn btn--sm" data-copy={id} data-round={round}
                        disabled={copying} aria-label={t("Copy round " + round, "复制第 " + round + " 轮")}
                        onClick={async () => { if (await onCopy(id, round)) close(); }}>r{round}</button>)}</>
                    : <p className="text-sm text-muted">{t("No recorded rounds", "没有记录轮次")}</p>}
            </div>} />}
          <p className="picker-empty picker-no-matches">{catalogue ? t("No matching versions", "没有匹配的版本") : t("Loading versions…", "读取版本…")}</p>
        </div>
      </>}
    </Popover>
  );
}
