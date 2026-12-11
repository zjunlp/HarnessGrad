import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Copyable, Skeleton } from "../../components/primitives/Feedback";
import { ApiError } from "../../core/http";
import { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { useDomainText } from "./copy";
import DomainRunPrompt from "./DomainRunPrompt";
import type { RunDetail } from "./model";
import {
  display, recordLabel, recordsUrl, rowMeta, sectionLabels, type Label, type OpenRecord,
  type RecordBlock, type RecordLink, type RunRecord, type Target,
} from "./runRecords";

function Value({ value, open }: { value: Label | RecordLink; open: OpenRecord }) {
  const { language } = useDomainText();
  if (value && typeof value === "object" && "section" in value) {
    return <button type="button" className="run-related"
      onClick={() => open(value.section, value.id)}>{display(value.label, language) || value.id}</button>;
  }
  return <>{display(value, language) || "—"}</>;
}

function Content({ block, open }: { block: RecordBlock; open: OpenRecord }) {
  const { t } = useI18n();
  const { language } = useDomainText();
  const [expanded, expand] = useState(false);
  const label = display(block.label, language);
  const isText = "text" in block;
  const text = isText ? display(block.text, language) : "";
  const [long, setLong] = useState(false);
  const content = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => { expand(false); }, [text, isText]);
  useLayoutEffect(() => {
    const pre = content.current;
    if (!pre) {
      setLong(false);
      return;
    }
    if (expanded) return;
    const measure = () => setLong(pre.scrollHeight > pre.clientHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(pre);
    measure();
    return () => observer.disconnect();
  }, [text, isText, expanded]);
  return <section className="run-block">
    <div className="flex items-center gap-2">
      <h4 className="text-sm font-semibold">{label}</h4>
      {text && <Copyable value={text} label={t("Copy content", "复制内容")} children="" />}
      {isText && long && <button type="button" className="run-related ms-auto" aria-expanded={expanded}
        onClick={() => expand(!expanded)}>{expanded ? t("Collapse", "收起") : t("Show all", "展开全文")}</button>}
    </div>
    {"rows" in block ? <div className="run-table-scroll" tabIndex={0} aria-label={label}>
      <table className="run-table" aria-label={label}>
        <thead><tr>{block.headers.map((header, i) => <th key={i} scope="col">{display(header, language)}</th>)}</tr></thead>
        <tbody>{block.rows.map((cells, i) => <tr key={i}>{cells.map((cell, j) =>
          <td key={j}><Value value={cell} open={open} /></td>)}</tr>)}</tbody>
      </table>
    </div> : <pre ref={content} className="run-text" data-code={block.code || undefined}
      data-expanded={expanded || undefined}>
      {text || t("Not recorded", "未记录")}
    </pre>}
  </section>;
}

function RecordBody({ data, target, open }: { data: RunRecord; target: Target; open: OpenRecord }) {
  const { t } = useI18n();
  const { language } = useDomainText();
  const subtitle = display(data.subtitle, language);
  const labels = rowMeta(data, language, target.view);
  const groups = [...new Set((data.blocks ?? []).flatMap(block => block.group ? [block.group] : []))];
  const [selected, setSelected] = useState(groups[0]);
  const activeGroup = selected && groups.includes(selected) ? selected : groups[0];
  const tabs = {
    question: t("Question and answer", "题面与答案"), review: t("Review", "验题记录"),
    scores: t("Scores", "实际评分"), revisions: t("Changes", "版本差异"),
  };
  return <>
    <header className="grid gap-1.5">
      <h3 className="text-base font-semibold">{display(data.title, language)}</h3>
      <div className="run-meta">
        {data.status && <span className="run-status" data-status={data.status}>{recordLabel(data.status, language)}</span>}
        {labels.map(text => <span key={text}>{text}</span>)}
        {data.at != null && <time>{new Date(data.at * 1000).toLocaleString(language)}</time>}
        {typeof data.version === "string" && data.version.length > 12 &&
          <Copyable value={data.version} label={t("Copy full version", "复制完整版本")} children="" />}
      </div>
      {subtitle && <p className="text-sm text-muted whitespace-pre-wrap">{subtitle}</p>}
    </header>
    {groups.length > 1 && <nav className="run-sections run-subsections" aria-label={t("Question details", "题目详情")}>
      {groups.map(key => <button type="button" key={key} aria-pressed={activeGroup === key}
        onClick={() => setSelected(key)}>{tabs[key]}</button>)}
    </nav>}
    {data.blocks?.map((block, i) => (!block.group || block.group === activeGroup)
      && <Content key={i} block={block} open={open} />)}
    {Boolean(data.links?.length) && <section className="run-block">
      <h4 className="text-sm font-semibold">{t("Related records", "相关记录")}</h4>
      <div className="flex flex-wrap gap-x-4 gap-y-2">{data.links?.map((link, i) =>
        <Value key={i} value={link} open={open} />)}</div>
    </section>}
    {!data.blocks?.length && !data.links?.length && !subtitle &&
      <p className="text-sm text-muted">{t("No further details recorded.", "没有记录更多详情。")}</p>}
  </>;
}

function useNewerDraft(detail: RunDetail, { view, item }: Target, record?: RunRecord) {
  const pinned = view === "tasks" ? /^(.+)@([1-9]\d*)$/.exec(item) : null;
  const shown = pinned ? Number(pinned[2]) : record?.version;
  const caseId = view === "tasks" && typeof shown === "number" ? (pinned?.[1] ?? item) : null;
  const path = caseId && recordsUrl(detail.id, "tasks", { revision_of: caseId });
  const { data, refresh } = useResource<{ latest_version: number | null }>(path);
  const revision = detail.detail_revision;
  const seen = useRef({ path, revision });
  useEffect(() => {
    if (path && seen.current.path === path && seen.current.revision !== revision) refresh();
    seen.current = { path, revision };
  }, [path, revision, refresh]);
  const latest = data?.latest_version;
  return caseId && typeof shown === "number" && typeof latest === "number" && latest > shown ? caseId + "@" + latest : undefined;
}

export default function RunInspector({ detail, target, open, close, back, goBack, split, wide, toggle }: {
  detail: RunDetail; target: Target; open: (view: string, id: string, from?: string) => void;
  close: () => void; back?: string; goBack: () => void;
  split: boolean; wide: boolean; toggle?: () => void;
}) {
  const { t } = useI18n();
  const { language } = useDomainText();
  const { view, item } = target;
  const runId = detail.id;
  const { data, error, refresh, loading, refreshing } = useResource<RunRecord>(recordsUrl(runId, view, { id: item }));
  const newer = useNewerDraft(detail, target, data);
  const live = detail.active && detail.insights?.active_jobs.some(job => view === "event"
    ? job.artifact_id === item : view === "activity" && job.id === item);
  const wasLive = useRef<string | null>(null);
  const recordKey = view + ":" + item;
  useEffect(() => {
    // Read the final tool result once. Do not poll large details or swap the draft under the reader.
    if (wasLive.current === recordKey && !live) refresh();
    wasLive.current = live ? recordKey : null;
  }, [live, recordKey, refresh]);
  const body = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLElement>(null);
  const focusDetail = useRef(false);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [recordKey]);
  useLayoutEffect(() => {
    if (!split || focusDetail.current) heading.current?.focus({ preventScroll: true });
    focusDetail.current = false;
    if (split) return;
    const box = heading.current?.getBoundingClientRect();
    if (box && (box.top < 0 || box.top > window.innerHeight * .6)) {
      heading.current?.scrollIntoView({ block: "start" });
    }
  }, [recordKey, split]);
  const status = error instanceof ApiError ? error.status : 0;
  const label = t(sectionLabels[view as keyof typeof sectionLabels][0], sectionLabels[view as keyof typeof sectionLabels][1]);
  const title = data && display(data.title, language);
  function follow(section: string, id: string) {
    if (section === view && id === item) return;
    focusDetail.current = true;
    open(section, id, title || label);
  }
  function dismiss(action: () => void) {
    focusDetail.current = true;
    action();
  }
  return <aside id="run-inspector" ref={heading} aria-label={label} tabIndex={-1} className="run-inspector">
    <header className="run-inspector-bar">
      {back !== undefined ? <button type="button" className="run-related truncate" onClick={() => dismiss(goBack)}>
        {back ? t("← Back to ", "← 返回") + back : t("← Back to details", "← 返回详情")}
      </button> : <span className="text-xs font-medium text-muted">{label}</span>}
      <span className="ms-auto" />
      {toggle && <button type="button" className="btn btn--ghost btn--sm" onClick={toggle}>
        {wide ? t("Split view", "分栏") : t("Expand", "展开")}</button>}
      <button type="button" className="btn btn--ghost size-8 shrink-0 p-0" id="run-inspector-close"
        onClick={() => dismiss(close)} aria-label={t("Close details", "关闭详情")}>
        <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true">
          <path d="m4 4 12 12M4 16 16 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      </button>
    </header>
    <div ref={body} className="run-inspector-body" aria-busy={loading || refreshing} tabIndex={0}>
      {newer && <button type="button" className="run-related" onClick={() => follow("tasks", newer)}>
        {t("A newer draft is available. View it", "已有新版题稿，查看新版")}</button>}
      {loading && <Skeleton kind="lines" label={t("Loading details", "加载详情")} />}
      {error && <p className="run-empty" role="status">
        {status === 403 ? t("Permission required.", "没有查看权限。")
          : status === 404 ? t("This record was not retained or is no longer available.", "这份记录未保存或已不可用。")
            : t("Could not load details.", "暂时无法读取详情。")}
        <button type="button" className="btn btn--sm" onClick={refresh}>{t("Retry", "重试")}</button>
      </p>}
      {view === "overview" && item === "config" && <DomainRunPrompt runId={runId} />}
      {data && <RecordBody key={recordKey} data={data} target={target} open={follow} />}
    </div>
  </aside>;
}
