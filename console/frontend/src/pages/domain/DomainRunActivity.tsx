import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EmptyState, Skeleton } from "../../components/primitives/Feedback";
import SearchInput from "../../components/primitives/SearchInput";
import SegmentedControl from "../../components/primitives/SegmentedControl";
import Select from "../../components/primitives/Select";
import { Timeline, TimelineChip, TimelineItem, TimelineMarker } from "../../components/primitives/Timeline";
import { useI18n } from "../../core/preferences";
import { usePollingResource, useResource } from "../../core/resources";
import {
  activityContext, activityDetail, activityDuration, activityGroups, activityInProgress, activityIsAnomaly,
  activityIsKey, activityLabel, activityMatches, activityRole, activityStatus, activityTone,
  type ActivityEvent, type ActivityPage,
} from "./activity";
import { apiRunPath, dateOf, formatNumber, type RunDetail } from "./model";
import "./domain-run-activity.css";

function LiveElapsed({ row }: { row: ActivityEvent }) {
  const { t, language } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const duration = activityDuration(Math.max(0, now / 1000 - row.at) + (row.fields.elapsed_s ?? 0), language);
  const waiting = ["model_request", "transport_attempt", "web_response"].includes(row.event);
  return <span aria-live="off" className="tabular-nums">
    {t(`${waiting ? "Waited" : "Elapsed"} ${duration}`, `${waiting ? "已等待" : "已用时"} ${duration}`)}
  </span>;
}

export function DomainRunCurrentActivity({ detail, onViewProcess }: { detail: RunDetail; onViewProcess: () => void }) {
  const { t, language } = useI18n();
  const row = detail.activity?.latest;
  const live = Boolean(row && detail.active && activityInProgress(row.status));
  const startedAt = detail.job?.started_at;
  const hasJobTimer = detail.active && typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0;
  const reason = row?.fields.code === "worker_start_failed" ? activityDetail(row, language).at(-1) : null;
  return <div className="domain-run-current">
    {row && <div id="domain-current-activity" className="domain-run-current__caption">
      <TimelineMarker tone={activityTone(row.status, live)} compact />
      <span aria-live="polite" className="min-w-0 break-words font-medium">{reason ?? activityLabel(row, language, live)}</span>
      {row.fields.host && <TimelineChip>{row.fields.host}</TimelineChip>}
      {!live && <TimelineChip tone={activityTone(row.status)}>{activityStatus(row.status, language)}</TimelineChip>}
      {live && !hasJobTimer && <span className="text-xs text-muted"><LiveElapsed key={row.id} row={row} /></span>}
    </div>}
    <button id="domain-view-process" type="button" className="btn btn--sm btn--ghost ms-auto text-sm"
      aria-controls="domain-activity-card" onClick={onViewProcess}>
      {t("View process", "查看过程")}
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none">
        <path d="M8 3v10m-4-4 4 4 4-4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  </div>;
}

function combineEvents(first: ActivityEvent[], later: ActivityEvent[]) {
  const known = new Set(first.map(row => row.id));
  return [...first, ...later.filter(row => !known.has(row.id))].sort((a, b) => b.id - a.id);
}

function latestView(previous: ActivityPage | undefined, latest: ActivityPage): ActivityPage {
  if (!previous?.events.length) return latest;
  if (!latest.events.length) return { ...previous, incomplete: previous.incomplete || latest.incomplete };
  const previousIds = new Set(previous.events.map(row => row.id));
  if (!latest.events.some(row => previousIds.has(row.id))) return latest;
  const newerCursor = (latest.events.at(-1)?.id ?? 0) < (previous.events.at(-1)?.id ?? 0);
  return { ...latest, events: combineEvents(latest.events, previous.events),
    before: newerCursor ? latest.before : previous.before, incomplete: previous.incomplete || latest.incomplete };
}

function ActivityRow({ row, role, live, detailed, time }: {
  row: ActivityEvent; role?: string; live: boolean; detailed: boolean; time: Intl.DateTimeFormat;
}) {
  const { language } = useI18n();
  const date = dateOf(row.at);
  const isLive = live && activityInProgress(row.status);
  const tone = activityTone(row.status, isLive);
  const status = activityStatus(row.status, language);
  const statusShownByMarker = row.status === "completed" || row.status === "succeeded";
  const label = activityLabel(row, language, isLive);
  const roleLabel = activityRole(role, language);
  const context = activityContext(row, language, detailed);
  const notes = activityDetail(row, language, detailed);
  const elapsed = row.fields.elapsed_s;
  return <div className="domain-activity__event">
    <div className="domain-activity__heading">
      <span className="domain-activity__name">{label}</span>
      {roleLabel && roleLabel !== label && <span className="domain-activity__meta">{roleLabel}</span>}
      {tone === "bad" || tone === "warn" ? <TimelineChip tone={tone}>{status}</TimelineChip>
        : <span className={statusShownByMarker ? "sr-only" : "domain-activity__meta"}>{status}</span>}
      {isLive ? <span className="domain-activity__duration"><LiveElapsed key={row.id} row={row} /></span>
        : typeof elapsed === "number" && <span className="domain-activity__duration">{activityDuration(elapsed, language)}</span>}
      {date && <time className="domain-activity__time" dateTime={date.toISOString()}>{time.format(date)}</time>}
    </div>
    {context.length > 0 && <div className="domain-activity__context domain-activity__meta">
      {context.map((label, index) => <span key={`${index}:${label}`}>{label}</span>)}
    </div>}
    {notes.length > 0 && <div className="domain-activity__notes">
      {notes.map((label, index) => <span key={`${index}:${label}`}>{label}</span>)}
    </div>}
  </div>;
}

export default function DomainRunActivity({ detail, active }: { detail: RunDetail; active: boolean }) {
  const { t, language } = useI18n();
  const [mode, setMode] = useState<"key" | "all">("key");
  const [role, setRole] = useState("");
  const [anomalies, setAnomalies] = useState(false);
  const [search, setSearch] = useState("");
  const [history, setHistory] = useState<ActivityPage>();
  const [olderCursor, setOlderCursor] = useState<number | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const restoreScroll = useRef<number | null>(null);
  const wasRunning = useRef(Boolean(detail.active));
  const hasActivity = detail.activity?.available === true;
  const path = apiRunPath(detail.id) + "/activity";
  const latest = usePollingResource<ActivityPage>(path, 2500, {
    enabled: active && hasActivity,
    shouldPoll: () => Boolean(detail.active),
  });
  const older = useResource<ActivityPage>(olderCursor === null ? null : `${path}?before=${olderCursor}`, { enabled: active });
  const fresh = latest.data;
  const refreshLatest = latest.refresh;
  const olderPage = older.data;
  const view = history ?? fresh;

  useEffect(() => {
    if (fresh && follow.current) setHistory(previous => latestView(previous, fresh));
  }, [fresh]);

  useEffect(() => {
    if (active && hasActivity && wasRunning.current !== Boolean(detail.active)) refreshLatest();
    wasRunning.current = Boolean(detail.active);
  }, [active, hasActivity, detail.active, refreshLatest]);

  useEffect(() => {
    if (!olderPage || olderCursor === null) return;
    restoreScroll.current = viewport.current?.scrollTop ?? null;
    setHistory(previous => previous?.before === olderCursor ? {
      ...previous,
      events: combineEvents(previous.events, olderPage.events),
      before: olderPage.before === olderCursor ? null : olderPage.before,
      incomplete: Boolean(previous.incomplete || olderPage.incomplete),
    } : previous);
    setOlderCursor(null);
  }, [olderPage, olderCursor]);

  useLayoutEffect(() => {
    if (viewport.current && restoreScroll.current !== null) viewport.current.scrollTop = restoreScroll.current;
    restoreScroll.current = null;
  }, [history]);

  const newActivity = fresh?.events[0] && view?.events[0] && fresh.events[0].id > view.events[0].id;
  const liveId = detail.active ? detail.activity?.latest?.id : undefined;
  function showLatest() {
    follow.current = true;
    if (viewport.current) viewport.current.scrollTop = 0;
    if (fresh) setHistory(previous => latestView(previous, fresh));
  }

  function loadOlder() {
    if (view?.before == null || olderCursor !== null) return;
    follow.current = false;
    if (!history) setHistory(view);
    setOlderCursor(view.before);
  }

  const clearFilters = useCallback(() => {
    setRole("");
    setAnomalies(false);
    setSearch("");
    searchInput.current?.focus();
  }, []);

  const query = search.trim().toLocaleLowerCase(language);
  const anomalyCount = formatNumber(view?.events.filter(activityIsAnomaly).length ?? 0, language);
  const seenRoles = new Set((view?.events ?? []).flatMap(row => row.fields.role ? [row.fields.role] : []));
  if (role) seenRoles.add(role);
  const roles = [{ value: "", label: t("All roles", "全部角色") },
    ...Array.from(seenRoles, value => ({ value, label: activityRole(value, language) ?? value }))
      .sort((a, b) => a.label.localeCompare(b.label, language))];
  const error = latest.error || older.error;
  const loading = latest.loading && !view;

  return <section id="domain-activity-history-content" className="domain-activity" aria-label={t("Run timeline", "运行时间轴")}>
    <div className="domain-activity__toolbar">
      <SegmentedControl id="domain-activity-mode" label={t("Activity detail level", "活动详情级别")} selection={mode}>
        <button className="btn btn--sm" type="button" aria-pressed={mode === "key"} onClick={() => setMode("key")}>
          {t("Key progress", "关键进程")}
        </button>
        <button className="btn btn--sm" type="button" aria-pressed={mode === "all"} onClick={() => setMode("all")}>
          {t("All details", "全部明细")}
        </button>
      </SegmentedControl>
      <Select id="domain-activity-role" aria-label={t("Agent role", "Agent 角色")} className="input text-sm"
        disabled={roles.length === 1} options={roles} value={role} onValueChange={setRole} />
      <button type="button" className="btn btn--sm domain-activity__filter" aria-pressed={anomalies}
        aria-label={t("Anomalies only", "仅看异常")} aria-describedby="domain-activity-anomaly-count"
        onClick={() => setAnomalies(value => !value)}>
        {t("Anomalies only", "仅看异常")}
        <span className="domain-activity__filter-count" aria-hidden="true">{anomalyCount}</span>
      </button>
      <span id="domain-activity-anomaly-count" className="sr-only">
        {t(`Anomalies in loaded records: ${anomalyCount}`, `已加载记录中的异常数 ${anomalyCount}`)}
      </span>
      <SearchInput id="domain-activity-search" inputRef={searchInput} className="domain-activity__search"
        label={t("Search activity", "搜索活动")} placeholder={t("Search activity or task ID", "搜索活动或题号")}
        value={search} onChange={setSearch} disabled={!active || !view?.events.length} />
      {newActivity && <button id="domain-activity-newest" type="button" className="btn btn--sm domain-activity__newest"
        onClick={showLatest}><span aria-hidden="true">↑</span>{t("Jump to latest activity", "回到最新动态")}</button>}
    </div>
    <div id="domain-activity-scroll" className="domain-activity__scroll" ref={viewport} tabIndex={0}
      aria-label={t("Activity records", "活动记录")} aria-busy={loading || older.loading}
      onScroll={event => {
        follow.current = event.currentTarget.scrollTop <= 1 && !newActivity;
      }}>
      {loading && <Skeleton kind="lines" label={t("Loading activity…", "正在读取活动记录…")} />}
      {error && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        <span className="error">{t("Activity could not be loaded.", "无法读取活动记录。")}</span>
        <button type="button" className="btn btn--sm" onClick={older.error ? older.refresh : latest.refresh}>{t("Retry", "重试")}</button>
      </div>}
      {(detail.activity?.incomplete || view?.incomplete) && <p className="text-sm text-muted">
        {t("Some activity may be missing from the record.", "部分活动可能没有写入记录。")}
      </p>}
      <ActivityEvents view={view} liveId={liveId} mode={mode} role={role} query={query}
        anomalies={anomalies} showEmpty={!loading && !error} clearFilters={clearFilters} />
      {view?.before != null && <div className="domain-activity__older">
        <button id="domain-activity-older" type="button" className="btn btn--sm" disabled={olderCursor !== null} onClick={loadOlder}>
          {olderCursor !== null && !older.error ? t("Loading…", "正在读取…") : t("Load older activity", "加载更早的记录")}
        </button>
      </div>}
    </div>
  </section>;
}

// The detail and activity polls have independent loading states. Rebuild
// the timeline only when the displayed events or their presentation change.
const ActivityEvents = memo(function ActivityEvents({ view, liveId, mode, role, query, anomalies, showEmpty, clearFilters }: {
  view?: ActivityPage;
  liveId?: number;
  mode: "key" | "all";
  role: string;
  query: string;
  anomalies: boolean;
  showEmpty: boolean;
  clearFilters: () => void;
}) {
  const { t, language } = useI18n();
  const time = useMemo(() => new Intl.DateTimeFormat(language, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }), [language]);

  const activity = useMemo(() => activityGroups(view?.events ?? []), [view?.events]);
  const matchingGroups = activity.flatMap(group => {
    const matching = group.entries.filter(row => {
      const eventRole = row.fields.role ?? group.role;
      return (!role || eventRole === role) && (!anomalies || activityIsAnomaly(row))
        && (!query || activityMatches(row, query, language, eventRole, row.id === liveId));
    });
    const anchor = mode === "key" ? (matching.find(row => row === group.anchor && activityIsKey(row))
      ?? matching.find(activityIsKey) ?? (group.job || query ? matching[0] : undefined))
      : matching.find(row => row === group.anchor) ?? matching[0];
    if (!anchor) return [];
    const children = matching.filter(row => row !== anchor);
    return [{ ...group, anchor, children }];
  });
  // Full details preserve the original ordering when jobs run concurrently.
  const groups = mode === "all" ? matchingGroups.flatMap(group => [group.anchor, ...group.children].map(anchor => ({
    key: `event:${anchor.id}`, job: undefined, anchor, role: anchor.fields.role ?? group.role, children: [],
  }))).sort((a, b) => b.anchor.id - a.anchor.id) : matchingGroups;
  const hasFilters = Boolean(role || anomalies || query);
  return <>
    {showEmpty && groups.length === 0 && <EmptyState className="domain-activity__empty"
      title={view?.events.length || hasFilters ? t("No matching activity", "没有匹配的活动")
        : t("No activity recorded yet", "暂无活动记录")}
      detail={hasFilters && view?.before != null
        ? t("Load older records to extend the search.", "可以加载更早的记录，扩大查找范围。") : undefined}
      actions={hasFilters && <button className="btn btn--sm" type="button" onClick={clearFilters}>
        {t("Clear filters", "清空筛选")}
      </button>} />}
    {groups.length > 0 && <Timeline className="domain-activity__timeline" aria-label={t("Run activities", "运行活动")}>
      {groups.map(group => {
        const live = group.anchor.id === liveId && activityInProgress(group.anchor.status);
        const tone = activityTone(group.anchor.status, live);
        const childAnomalies = group.children.filter(activityIsAnomaly).length;
        return <TimelineItem key={group.key} className="domain-activity__entry" tone={tone} data-job={group.job}>
          <ActivityRow row={group.anchor} role={group.anchor.fields.role ?? group.role} time={time}
            detailed={mode === "all" || Boolean(query || anomalies) || !activityIsKey(group.anchor)} live={live} />
          {group.children.length > 0 && <details className="domain-activity__substeps" open={Boolean(query) || anomalies}>
            <summary>
              {t(`${group.children.length} ${group.children.length === 1 ? "step" : "steps"}`, `${group.children.length} 条步骤`)}
              {childAnomalies > 0 && <span className="domain-activity__substep-anomalies">
                {t(`${childAnomalies} ${childAnomalies === 1 ? "anomaly" : "anomalies"}`, `${childAnomalies} 条异常`)}
              </span>}
            </summary>
            <Timeline className="domain-activity__steps">
              {group.children.map(row => <TimelineItem key={row.id} tone={activityTone(row.status, row.id === liveId)}>
                <ActivityRow row={row} detailed time={time} live={row.id === liveId}
                  role={row.fields.role !== group.role ? row.fields.role : undefined} />
              </TimelineItem>)}
            </Timeline>
          </details>}
        </TimelineItem>;
      })}
    </Timeline>}
  </>;
});
