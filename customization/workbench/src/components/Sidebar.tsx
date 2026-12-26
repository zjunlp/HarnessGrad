import {
  Archive,
  ArchiveRestore,
  Check,
  ListChecks,
  LoaderCircle,
  MoreHorizontal,
  PanelLeftClose,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { PendingInteraction, Thread } from "../types";
import { webLabel, projectLabel } from "../delivery";
import { threadIsRunning } from "../thread-status";
import { CodexLogo } from "./CodexLogo";
import { ThreadList } from "./ThreadList";

const timeZone = "Asia/Shanghai";
const calendarDate = new Intl.DateTimeFormat("en-CA", {
  timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function when(time: number, project: boolean) {
  const now = Date.now();
  const date = new Date(time * 1000);
  const label = project ? projectLabel : webLabel;
  if (!Number.isFinite(date.getTime())) return label("Unknown time", "时间未知");
  const day = calendarDate.format(date);
  if (day === calendarDate.format(now)) return label("Today", "今天");
  // Shanghai's previous calendar day is 24 hours before the current time.
  if (day === calendarDate.format(now - 86_400_000)) return label("Yesterday", "昨天");
  return date.toLocaleDateString(project ? label("en-US", "zh-CN") : undefined, {
    timeZone,
    month: "short",
    day: "numeric",
  });
}

type Props = {
  project?: boolean;
  threads: Thread[];
  archivedThreads: Thread[];
  active?: string;
  select: (id: string) => void;
  create: () => void;
  archive: (id: string) => void;
  unarchive: (id: string) => void;
  remove: (id: string) => void;
  onCollapse?: () => void;
  onDismiss?: () => void;
  pendingInteractions?: PendingInteraction[];
  moreRecent?: boolean;
  moreArchived?: boolean;
  loadMore?: (view: "recent" | "archived") => void;
};

export function Sidebar({
  project = false,
  threads,
  archivedThreads,
  active,
  select,
  create,
  archive,
  unarchive,
  remove,
  onCollapse,
  onDismiss,
  pendingInteractions = [],
  moreRecent,
  moreArchived,
  loadMore,
}: Props) {
  const label = project ? projectLabel : webLabel;
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"recent" | "archived">("recent");
  const [menu, setMenu] = useState<string>();
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const source = view === "recent" ? threads : archivedThreads;
  const visibleThreads = source.filter((thread) =>
    (thread.name || thread.preview || label("New thread", "新会话"))
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  const readOnly = (thread: Thread) => project && thread.deliveryReadOnly;
  const selectable = visibleThreads.filter((thread) => !readOnly(thread));
  useEffect(() => {
    setSelected(new Set());
    setSelecting(false);
    setMenu(undefined);
  }, [view]);
  useEffect(() => {
    if (view === "archived" && !archivedThreads.length) loadMore?.("archived");
  }, [view, archivedThreads.length]);
  const toggle = (id: string) =>
    setSelected((old) => {
      const next = new Set(old);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  const finishSelection = () => {
    setSelected(new Set());
    setSelecting(false);
  };
  const batchMove = () => {
    selected.forEach((id) => (view === "recent" ? archive(id) : unarchive(id)));
    finishSelection();
  };
  const batchDelete = () => {
    if (
      selected.size &&
      window.confirm(
        label(
          `Delete ${selected.size} selected ${selected.size === 1 ? "thread" : "threads"} permanently?`,
          `永久删除选中的 ${selected.size} 条会话？`,
        ),
      )
    )
      selected.forEach(remove);
    finishSelection();
  };
  const deleteThread = (id: string) => {
    if (window.confirm(label("Delete this thread permanently?", "永久删除这条会话？"))) remove(id);
    setMenu(undefined);
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <div>
          <span className="brand-icon">
            <CodexLogo />
          </span>
          <b>{project ? label("Custom Codex", "定制 Codex") : "Codex"}</b>
        </div>
        <button
          className="sidebar-collapse"
          aria-label={onDismiss ? "Close threads" : "Collapse threads"}
          onClick={onDismiss || onCollapse}
        >
          <PanelLeftClose />
        </button>
      </div>
      <button className="new-thread" onClick={create}>
        <Plus />
        <span>{label("New thread", "新建会话")}</span>
        {!project && <kbd>⌘ N</kbd>}
      </button>
      <label className="search-threads">
        <Search />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={label("Search threads", "搜索项目会话")}
        />
      </label>
      <div className="thread-tab-row">
        <div className="thread-tabs">
          <button className={view === "recent" ? "active" : ""} onClick={() => setView("recent")}>
            {label("Recent", "最近")} <small>{threads.length}</small>
          </button>
          <button
            className={view === "archived" ? "active" : ""}
            onClick={() => setView("archived")}
          >
            {label("Archived", "已归档")} <small>{archivedThreads.length}</small>
          </button>
        </div>
        <button
          disabled={project && !selecting && !selectable.length}
          className={`select-threads ${selecting ? "active" : ""}`}
          aria-label={selecting ? "Cancel selection" : "Select threads"}
          onClick={() => {
            setSelecting(!selecting);
            setSelected(new Set());
          }}
        >
          <ListChecks />
        </button>
      </div>
      {selecting && (
        <div className="bulk-actions">
          <button
            className="bulk-select-all"
            onClick={() =>
              setSelected(
                selected.size === selectable.length
                  ? new Set()
                  : new Set(selectable.map((thread) => thread.id)),
              )
            }
          >
            <span
              className={`thread-check ${selected.size === selectable.length && selectable.length ? "checked" : ""}`}
            >
              {selected.size === selectable.length && selectable.length ? <Check /> : null}
            </span>
            {label(`${selected.size} selected`, `已选 ${selected.size} 项`)}
          </button>
          <button
            aria-label={view === "recent" ? "Archive selected" : "Restore selected"}
            disabled={!selected.size}
            onClick={batchMove}
          >
            {view === "recent" ? <Archive /> : <ArchiveRestore />}
          </button>
          <button
            className="danger"
            aria-label="Delete selected"
            disabled={!selected.size}
            onClick={batchDelete}
          >
            <Trash2 />
          </button>
          <button aria-label="Cancel selection" onClick={finishSelection}>
            <X />
          </button>
        </div>
      )}
      <ThreadList view={view} query={query}>
        {visibleThreads.length ? (
          <>
            {visibleThreads.map((thread) => (
              <div
                className={`thread ${active === thread.id ? "active" : ""} ${selecting ? "selecting" : ""}`}
                key={thread.id}
                data-thread-id={thread.id}
              >
                <button
                  className="thread-main"
                  disabled={selecting && readOnly(thread)}
                  onClick={() => {
                    if (selecting) toggle(thread.id);
                    else {
                      select(thread.id);
                      onDismiss?.();
                    }
                  }}
                >
                  {selecting && !readOnly(thread) && (
                    <span className={`thread-check ${selected.has(thread.id) ? "checked" : ""}`}>
                      {selected.has(thread.id) && <Check />}
                    </span>
                  )}
                  <span>
                    <span className="thread-title">
                      <b>{thread.name || thread.preview || label("New thread", "新会话")}</b>
                      {pendingInteractions.some((item) => item.threadId === thread.id) ? (
                        <span
                          className="thread-attention"
                          title="This conversation needs your attention"
                        >
                          {pendingInteractions.some(
                            (item) => item.threadId === thread.id && item.type === "approval",
                          )
                            ? "Approval"
                            : "Answer"}
                        </span>
                      ) : (
                        threadIsRunning(thread) && (
                          <span
                            className="thread-running"
                            aria-label="Running"
                            title="Codex is working"
                          >
                            <LoaderCircle />
                            {label("Running", "处理中")}
                          </span>
                        )
                      )}
                    </span>
                    <small>
                      {readOnly(thread)
                        ? label("Read-only · ", "只读 · ")
                        : thread.cwd
                          ? `${thread.cwd.split("/").filter(Boolean).pop()} · `
                          : ""}
                      {when(thread.updatedAt, project)}
                    </small>
                  </span>
                </button>
                {!selecting && !readOnly(thread) && (
                  <button
                    className="thread-more"
                    aria-label="Thread actions"
                    onClick={() => setMenu(menu === thread.id ? undefined : thread.id)}
                  >
                    <MoreHorizontal />
                  </button>
                )}
                {menu === thread.id && !readOnly(thread) && (
                  <div className="thread-menu">
                    {view === "recent" ? (
                      <button
                        onClick={() => {
                          archive(thread.id);
                          setMenu(undefined);
                        }}
                      >
                        <Archive />
                        {label("Archive", "归档")}
                      </button>
                    ) : (
                      <button
                        onClick={() => {
                          unarchive(thread.id);
                          setMenu(undefined);
                        }}
                      >
                        <ArchiveRestore />
                        {label("Restore", "恢复")}
                      </button>
                    )}
                    <button className="danger" onClick={() => deleteThread(thread.id)}>
                      <Trash2 />
                      {label("Delete", "删除")}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </>
        ) : (
          <div className="thread-empty">
            {query
              ? label("No matching threads", "没有匹配的会话")
              : view === "archived"
                ? label("No archived threads", "暂无归档会话")
                : label("No recent threads", "暂无项目会话")}
          </div>
        )}
        {(view === "recent" ? moreRecent : moreArchived) && !query && (
          <button className="load-more-threads" onClick={() => loadMore?.(view)}>
            {label("Load more", "加载更多")}
          </button>
        )}
      </ThreadList>
    </aside>
  );
}
