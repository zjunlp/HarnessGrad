import { useEffect, useState, type ReactNode } from "react";
import { useI18n } from "../../core/preferences";
import { activityDuration, activityLabel, activityRole, activityStatus, toolLabel } from "./activity";
import { useDomainText } from "./copy";
import { formatNumber, type RunDetail } from "./model";
import { recordLabel, type OpenRecord, type RunInsights, type Section } from "./runRecords";
import "./run-overview.css";

type Job = RunInsights["active_jobs"][number];

function DetailChevron() {
  return <svg className="run-overview-chevron" aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none">
    <path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

function CurrentJob({ job, jobs, open, now }: { job: Job; jobs: Job[]; open: OpenRecord; now: number }) {
  const { t } = useI18n();
  const { language } = useDomainText();
  const parent = job.parent === "main" ? "main" : jobs.find(other => other.id === job.parent)?.kind;
  const parentRole = parent && (activityRole(parent, language) || parent);
  const start = job.at ?? job.started_at;
  const network = job.network;
  const received = network?.bytes_received;
  const total = network?.bytes_total;
  const progress = received == null ? null : total && total >= received
    ? t(`${Math.floor(received * 100 / total)}% received`, `已接收 ${Math.floor(received * 100 / total)}%`)
    : t(`${received.toLocaleString(language)} bytes received`, `已接收 ${received.toLocaleString(language)} 字节`);
  const role = activityRole(job.kind, language) || job.kind;
  const peers = jobs.filter(other => other.kind === job.kind);

  const networkActive = network && ["started", "progress"].includes(network.status);
  function action() {
    if (job.status === "queued") return t("Queued", "排队中");
    if (network) return activityLabel({ id: 0, ...network, fields: network }, language, networkActive);
    switch (job.action) {
      case "model": return t("Waiting for model response", "等待模型回复");
      case "command": return t("Running a command", "正在执行命令");
      case "retry": return t("Retrying the model request", "正在重试模型请求");
      case "tool": return job.tool ? toolLabel(job.tool, language) : t("Using a tool", "调用工具中");
      case "wait_jobs": {
        const waiting = jobs.filter(other => job.job_ids?.includes(other.id))
          .map(other => activityRole(other.kind, language) ?? other.kind);
        return waiting.length ? t("Waiting for ", "正在等待 ") + [...new Set(waiting)].join(language === "zh" ? "、" : ", ")
          : t("Waiting for background jobs", "等待后台任务");
      }
      default: return recordLabel(job.status || "running", language);
    }
  }
  const route = network?.route === "proxy" ? t("Proxy", "代理") : network?.route === "direct" ? t("Direct", "直连") : null;
  const networkStatus = network && !networkActive
    ? activityStatus(network.status, language) : null;

  return <li>
    <button type="button" className="run-overview-job" onClick={() =>
      job.artifact_id ? open("event", job.artifact_id) : open("activity", job.id)}>
      <span className="run-overview-job__role" data-queued={job.status === "queued" || undefined}>
        {role}{peers.length > 1 && <span className="font-mono text-xs text-muted">{job.id.slice(-8)}</span>}
      </span>
      <span className="run-overview-job__detail">
        <span className="run-overview-job__action">
          <span>{action()}</span>
          {networkStatus && <span>{networkStatus}</span>}
          {network?.host && <span className="run-overview-job__host">{network.host}</span>}
          {route && <span className="run-overview-job__route">{route}</span>}
          {progress && <span className="run-overview-job__progress">{progress}</span>}
        </span>
        <span className="run-overview-job__meta">
          {Boolean(job.case_ids?.length) && <span>{job.case_ids?.join(", ")}</span>}
          {parentRole && (job.kind === "fetch" || job.kind === "search") &&
            <span>{t(`Requested by ${parentRole}`, `来自 ${parentRole}`)}</span>}
        </span>
      </span>
      <span className="run-overview-job__time">
        {start != null && <span>{activityDuration(now - start, language)}</span>}
        <DetailChevron />
      </span>
    </button>
  </li>;
}

function CurrentJobs({ jobs, open, now }: { jobs: Job[]; open: OpenRecord; now: number }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const queued = jobs.filter(job => job.status === "queued");
  const running = jobs.filter(job => job.status !== "queued");
  const ordered = [...running, ...queued];
  const previewSize = 3;
  return <section className="run-overview-jobs" aria-label={t("Current jobs", "当前任务")}>
    <div className="run-overview-jobs__heading">
      <h3>{t("Current jobs", "当前任务")}</h3>
      {running.length > 0 && <span>{t(`${running.length} active`, `${running.length} 项进行中`)}</span>}
      {queued.length > 0 && <span>{t(`${queued.length} queued`, `${queued.length} 项排队中`)}</span>}
    </div>
    <ul>
      {(expanded ? ordered : ordered.slice(0, previewSize)).map(job =>
        <CurrentJob key={job.id} job={job} jobs={jobs} open={open} now={now} />)}
    </ul>
    {ordered.length > previewSize && <button type="button" className="run-overview-link" aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}>
      {expanded ? t("Show fewer jobs", "收起部分任务")
        : t(`Show ${ordered.length - previewSize} more jobs`, `查看其余 ${ordered.length - previewSize} 项任务`)}
    </button>}
  </section>;
}

function Metric({ label, value, note, open, emphasis }: {
  label: string; value?: string | number; note?: ReactNode; open?: () => void; emphasis?: boolean;
}) {
  const content = <>
    <span className="run-overview-metric__label">{label}{open && <DetailChevron />}</span>
    {value != null && <strong className="run-overview-metric__value">{value}</strong>}
    {note && <span className="run-overview-metric__note">{note}</span>}
  </>;
  return open
    ? <button type="button" className="run-overview-metric" data-emphasis={emphasis || undefined} onClick={open}>{content}</button>
    : <div className="run-overview-metric run-overview-metric--static">{content}</div>;
}

export default function RunOverview({ detail, open, select }: {
  detail: RunDetail; open: OpenRecord; select: (section: Section) => void;
}) {
  const { t } = useI18n();
  const { language } = useDomainText();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!detail.active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [detail.active]);
  const { elapsed_s, running_since, drafts, active_jobs: jobs, blocker, plan_revision: planRevision } = detail.insights!;
  const elapsed = (elapsed_s ?? 0) + (running_since ? Math.max(0, now / 1000 - running_since) : 0);
  const draftStates = Object.entries(drafts).filter(([state, n]) => state !== "published" && n > 0);
  const pending = draftStates.reduce((sum, [, n]) => sum + n, 0);
  const published = (detail.data_counts?.train ?? 0) + (detail.data_counts?.validation ?? 0);
  const comparisons = detail.progress?.completed_comparisons ?? 0;
  const adopted = detail.progress?.adopted_candidates ?? 0;
  const score = detail.validation?.score;
  const frozen = detail.stage === "frozen";

  const questions = published > 0 ? {
    label: t("Published questions", "已发布题目"), value: published, open: () => select("tasks"),
    note: <><span>{t("Training", "训练")} {detail.data_counts?.train}</span>
      <span>{t("Validation", "验证")} {detail.data_counts?.validation}</span></>,
  } : pending > 0 ? {
    label: t("Submitted drafts", "已提交题稿"), value: pending, open: () => select("tasks"),
  } : {
    label: t("Questions", "评测题目"), note: t("None published yet", "尚未发布"),
  };

  return <div className="run-overview">
    <div className="run-overview-metrics" role="group" aria-label={t("Run results so far", "当前运行成果")}>
      <Metric {...questions} />
      <Metric label={t("Validation score", "验证得分")} emphasis
        value={typeof score === "number" ? formatNumber(score, language, true) : undefined}
        open={typeof score === "number" ? () => select("evaluation") : undefined}
        note={typeof score !== "number" ? t("Not measured yet", "尚未测量") : undefined} />
      <Metric label={t("Adopted candidates", "已采纳候选")} emphasis
        value={comparisons > 0 ? adopted : undefined} open={comparisons > 0 ? () => select("plugins") : undefined}
        note={comparisons > 0 ? t(`${comparisons} compared`, `已比较 ${comparisons} 次`)
          : t("No comparisons yet", "尚未比较")} />
      <Metric label={t("Delivery", "交付产物")}
        note={frozen ? t("Harness frozen", "Harness 已冻结") : t("Harness not frozen", "Harness 尚未冻结")}
        open={frozen ? () => select("delivery") : undefined} />
    </div>
    {draftStates.length > 0 && <div className="run-overview-drafts" role="group" aria-label={t("Draft status", "题稿状态")}>
      <span>{t("Draft status", "题稿状态")}</span>
      <ul>
        {draftStates.map(([state, n]) => <li key={state}>{recordLabel(state, language)} <strong>{n}</strong></li>)}
      </ul>
    </div>}
    <div className="run-overview-links">
      {(elapsed_s != null || running_since) && <span>{t("Run time", "已运行")} {activityDuration(elapsed, language)}</span>}
      <button type="button" className="run-overview-link" onClick={() => open("overview", "usage")}>
        {t("Time and usage", "耗时与用量")}<DetailChevron />
      </button>
      {planRevision != null && <button type="button" className="run-overview-link" onClick={() => open("overview", "plan")}>
        {t("Question plan", "构题规划")}<DetailChevron />
      </button>}
      {blocker && <button type="button" className="run-overview-link" onClick={() => open("overview", "blocker")}>
        {t("View cause and affected jobs", "查看原因和受影响的任务")}<DetailChevron />
      </button>}
      {detail.outcome === "needs_material" && <button type="button" className="run-overview-link" onClick={() => select("sources")}>
        {t("Provide materials", "补充资料")}<DetailChevron />
      </button>}
    </div>
    {jobs.length > 0 && <CurrentJobs key={detail.id} jobs={jobs} open={open} now={now / 1000} />}
  </div>;
}
