import { useEffect, useRef, useState, type ReactNode } from "react";
import { Skeleton } from "../../components/primitives/Feedback";
import SearchInput from "../../components/primitives/SearchInput";
import Select from "../../components/primitives/Select";
import { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { useDomainText } from "./copy";
import type { RunDetail } from "./model";
import {
  display, recordLabel, recordsUrl, rowMeta, type OpenRecord, type RunRecord, type Section,
} from "./runRecords";

type ListSection = Exclude<Section, "delivery">;
type Facet = "status" | "kind" | "purpose" | "category";
type Page = {
  rows: RunRecord[];
  next_page?: number | null;
  total?: number;
  facets?: Partial<Record<Facet, string[]>>;
};
const empty = {
  activity: ["Agent assignments will appear here.", "Agent 开始工作后，这里会显示任务记录。"],
  sources: ["User references, searches and saved materials will appear here.", "提供资料或开始检索后，这里会显示资料记录。"],
  tasks: ["Questions appear as soon as a draft is saved.", "构题 Agent 提交题稿后，这里会显示题目。"],
  evaluation: ["Training and validation results appear once evaluation begins.", "试跑或验证开始后，这里会显示评测记录。"],
  plugins: ["Plugin changes appear when a candidate is assembled.", "组装候选版本后，这里会显示插件改动。"],
} as const;
const searchLabels = {
  activity: ["Search activity records in this run", "搜索本次运行的活动记录"],
  sources: ["Search sources in this run", "搜索本次运行的资料"],
  tasks: ["Search questions in this run", "搜索本次运行的题目"],
  evaluation: ["Search evaluations in this run", "搜索本次运行的评测"],
  plugins: ["Search plugin changes in this run", "搜索本次运行的插件改动"],
} as const;

export default function RunRecordList({ detail, section, active, selected, open, action }: {
  detail: RunDetail; section: ListSection; active: boolean; selected?: string; open: OpenRecord; action?: ReactNode;
}) {
  const { t } = useI18n();
  const { language } = useDomainText();
  const [query, search] = useState("");
  const [term, setTerm] = useState("");
  const [status, chooseStatus] = useState("");
  const [facet, chooseFacet] = useState("");
  const [category, chooseCategory] = useState("");
  const [cited, setCited] = useState(false);
  const [page, turn] = useState(1);
  const facetKey = section === "tasks" || section === "evaluation" ? "purpose" : "kind";
  const path = recordsUrl(detail.id, section, {
    page: String(page),
    ...(term ? { q: term } : {}),
    ...(status ? { status } : {}),
    ...(facet ? { [facetKey]: facet } : {}),
    ...(category ? { category } : {}),
    ...(cited ? { purpose: "cited" } : {}),
  });
  const { data, error, loading, refreshing, refresh, previous } = useResource<Page>(path, { enabled: active });
  useEffect(() => {
    const next = query.trim();
    if (next === term) return;
    const timer = setTimeout(() => { setTerm(next); turn(1); }, 200);
    return () => clearTimeout(timer);
  }, [query, term]);
  const seen = useRef(detail.detail_revision);
  useEffect(() => {
    if (active && (loading || refreshing)) return;
    if (active && data && seen.current !== detail.detail_revision) refresh();
    seen.current = detail.detail_revision;
  }, [detail.detail_revision, data, active, loading, refreshing, refresh]);
  const list = data ?? previous?.data;
  const rows = data?.rows ?? (loading ? previous?.data.rows : undefined) ?? [];
  const filterLabel = facetKey === "purpose" ? t("All splits", "全部用途") : t("All types", "全部类型");
  const values = (key: Facet, choice: string) => [...new Set([
    choice, ...(list?.facets?.[key] ?? rows.map(row => row[key] ?? "")),
  ])].filter(Boolean);
  const options = (key: Facet, first: string, choice: string) => [
    { value: "", label: first },
    ...values(key, choice).map(value => ({ value, label: recordLabel(value, language) })),
  ];
  const statusLabel = t("All statuses", "全部状态");
  const statuses = options("status", statusLabel, status);
  const facets = options(facetKey, filterLabel, facet);
  const categories = values("category", category);
  const allCategories = t("All categories", "全部能力");
  const [searchEn, searchZh] = searchLabels[section];
  const scope = t(searchEn, searchZh);
  const timestamp = new Intl.DateTimeFormat(language, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const hasFilters = Boolean(status || facet || category || cited || query.trim() || term);
  const pending = loading || query.trim() !== term;
  const showSearch = hasFilters || Boolean(list?.rows.length) || page > 1;
  const clear = () => {
    search(""); setTerm(""); chooseStatus(""); chooseFacet(""); chooseCategory(""); setCited(false); turn(1);
  };
  return <div className="run-list" aria-busy={pending || refreshing}>
    {(showSearch || action) && <div className="run-filters">
      {action}
      {showSearch && <>
        {(facet || facets.length > 2) && <Select aria-label={filterLabel} className="input text-xs" value={facet}
          options={facets} onValueChange={value => { chooseFacet(value); turn(1); }} />}
        {(status || statuses.length > 2) && <Select aria-label={statusLabel} className="input text-xs" value={status}
          options={statuses} onValueChange={value => { chooseStatus(value); turn(1); }} />}
        {section === "tasks" && (category || categories.length > 1) && <Select aria-label={allCategories}
          className="input text-xs" value={category} onValueChange={value => { chooseCategory(value); turn(1); }}
          options={[{ value: "", label: allCategories }, ...categories.map(value => ({ value, label: value }))]} />}
        {section === "sources" && <button type="button" className="btn btn--sm domain-activity__filter"
          aria-pressed={cited} onClick={() => { setCited(!cited); turn(1); }}>{t("Cited only", "仅看已引用")}</button>}
        <SearchInput className="ms-auto w-56 max-w-full" label={scope} disabled={!active}
          placeholder={scope} value={query} onChange={search} />
      </>}
    </div>}
    {error && <p role="status" className="run-empty">{t("Could not refresh these records.", "暂时无法更新记录。")}
      <button type="button" className="btn btn--sm" onClick={refresh}>{t("Retry", "重试")}</button></p>}
    {loading && !rows.length && <Skeleton kind="lines" label={t("Loading records", "加载记录")} />}
    {!error && !pending && !rows.length && <p className="run-empty" role="status">
      {page > 1 ? t("No more records on this page.", "这一页暂无记录。")
        : hasFilters ? t("No matching records in this run.", "本次运行没有匹配的记录。") : t(empty[section][0], empty[section][1])}
      {hasFilters && <button type="button" className="btn btn--sm" onClick={clear}>{t("Clear filters", "清除筛选")}</button>}
    </p>}
    {hasFilters && !pending && !error && data?.total != null && rows.length > 0 &&
      <p className="run-match-count" role="status">{t(`${data.total} matching records`, `${data.total} 条匹配记录`)}</p>}
    {rows.map(row => {
      const title = display(row.title, language);
      const subtitle = display(row.subtitle, language);
      const id = section === "tasks" && row.version ? row.id + "@" + row.version : row.id;
      return <button type="button" className="run-record" key={row.id} data-record-id={id}
        aria-current={selected === id || selected === row.id || undefined} onClick={() => open(section, id)}>
        <span className="grid min-w-0 gap-1">
          <span className="line-clamp-2 font-medium">{title}</span>
          {subtitle && subtitle !== title && <span className="line-clamp-2 text-xs text-muted">{subtitle}</span>}
          <span className="run-meta">{rowMeta(row, language, section).map(part => <span key={part}>{part}</span>)}</span>
        </span>
        <span className="grid justify-items-end gap-1 text-xs">
          {row.status && <span className="run-status" data-status={row.status}>{recordLabel(row.status, language)}</span>}
          {row.at != null && <time className="text-muted tabular-nums">{timestamp.format(row.at * 1000)}</time>}
        </span>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" className="text-muted">
          <path d="m6 4 4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>;
    })}
    {(page > 1 || list?.next_page) && <footer className="flex items-center justify-center gap-3 py-3 text-xs">
      <button type="button" className="btn btn--sm" disabled={pending || page <= 1}
        onClick={() => turn(page - 1)}>{t("Previous", "上一页")}</button>
      {t(`Page ${page}`, `第 ${page} 页`)}
      <button type="button" className="btn btn--sm" disabled={pending || !data?.next_page}
        onClick={() => turn(data?.next_page ?? page)}>{t("Next", "下一页")}</button>
    </footer>}
  </div>;
}
