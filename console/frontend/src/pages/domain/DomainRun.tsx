import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import MetricTile from "../../components/MetricTile";
import { ApiError, getJson, postJson } from "../../core/http";
import { useI18n } from "../../core/preferences";
import { commandErrors, comparisonReasons, finalStates, useDomainText, type DomainCopyKey } from "./copy";
import {
  apiRunPath, dateOf, failedRun, formatNumber, stageInfo, stageLabel,
  type RunDetail, type StageGroup,
} from "./model";

type RunAction = "step" | "resume" | "test";
type RunError = { request: unknown } | { path: true };
type LoadState = "loading" | "ready" | "failed";
type MetricRow = { label: DomainCopyKey; value: string; title?: string; prominent?: boolean };
type StageState = "current" | "completed" | "failed" | "pending";

const groups: readonly { id: StageGroup; label: DomainCopyKey }[] = [
  { id: "data", label: "prepareData" },
  { id: "baseline", label: "measureBaseline" },
  { id: "candidates", label: "compareCandidates" },
  { id: "frozen", label: "freeze" },
];
const stageStyle: Record<StageState, string> = {
  pending: "border-line text-muted",
  completed: "border-(--ok-line) bg-(--ok-soft) text-ok",
  current: "border-(--accent-line) bg-accent-soft font-semibold text-accent-ink",
  failed: "border-(--bad-line) bg-(--bad-soft) font-semibold text-bad",
};
const panelClass = "card grid gap-3 p-4 sm:p-5";
const hintClass = "text-xs text-muted";
const errorClass = "error break-words text-sm";

function useRun(runId: string, initialDetail: RunDetail | undefined, onRunChange: (detail: RunDetail) => void) {
  const path = apiRunPath(runId);
  const [detail, setDetail] = useState<RunDetail | null>(initialDetail ?? null);
  const [error, setError] = useState<RunError | null>(null);
  const [busy, setBusy] = useState<RunAction | null>(null);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const latest = useRef<RunDetail | null>(initialDetail ?? null);
  const callback = useRef(onRunChange);
  const requests = useRef({
    mounted: false, verified: false, read: null as AbortController | null, write: null as symbol | null,
  });

  useEffect(() => {
    callback.current = onRunChange;
  }, [onRunChange]);

  const receive = useCallback((next: RunDetail) => {
    requests.current.verified = true;
    latest.current = next;
    setDetail(next);
    setLoadState("ready");
    callback.current(next);
  }, []);

  const refresh = useCallback(async (manual = false) => {
    const current = requests.current;
    if (!current.mounted || current.read || current.write) return;
    const read = new AbortController();
    current.read = read;
    if (manual && !current.verified) setLoadState("loading");
    try {
      const next = await getJson<RunDetail>(path, { signal: read.signal });
      if (current.read !== read) return;
      if (manual || !current.verified) setError(null);
      receive(next);
    } catch (request) {
      if (current.read === read && (manual || !current.verified)) {
        if (!current.verified) setLoadState("failed");
        setError({ request });
      }
    } finally {
      if (current.read === read) current.read = null;
    }
  }, [path, receive]);

  useEffect(() => {
    const current = requests.current;
    current.mounted = true;
    void refresh();
    const timer = window.setInterval(() => {
      const run = latest.current;
      if (!document.hidden && (!current.verified || !run || run.active || run.job || run.final_test === "running")) void refresh();
    }, 2500);
    return () => {
      current.mounted = false;
      current.read?.abort();
      current.read = null;
      current.write = null;
      window.clearInterval(timer);
    };
  }, [refresh]);

  async function act(action: RunAction, body: Record<string, string | boolean>) {
    const current = requests.current;
    if (!current.mounted || !current.verified || !latest.current || latest.current.active || current.write) return false;
    const write = Symbol();
    current.read?.abort();
    current.read = null;
    current.write = write;
    setError(null);
    setBusy(action);
    try {
      const next = await postJson<RunDetail>(path + "/" + action, body);
      if (current.write !== write) return false;
      receive(next);
      return true;
    } catch (request) {
      if (current.write === write) setError({ request });
      return false;
    } finally {
      if (current.write === write) {
        current.write = null;
        setBusy(null);
      }
    }
  }

  return { detail, error, busy, loadState, refresh, act, setError };
}

function StageList({ detail, loading }: { detail: RunDetail | null; loading: boolean }) {
  const { tx } = useDomainText();
  const frozen = detail?.stage === "frozen";
  const failed = Boolean(detail && !frozen && failedRun(detail));
  const prepared = (detail?.data_counts?.train ?? 0) > 0 && (detail?.data_counts?.validation ?? 0) > 0;
  const measured = Number.isFinite(detail?.validation?.score) || (detail?.progress?.completed_comparisons ?? 0) > 0;
  const currentGroup = stageInfo(detail?.stage)?.group || stageInfo(detail?.job?.operation)?.group;
  const failedGroup = failed && (stageInfo(detail?.failed_operation)?.group || currentGroup || (
    measured ? "candidates" : prepared ? "baseline" : "data"
  ));
  const group = failedGroup || currentGroup;
  const previous = groups.findIndex(({ id }) => id === group) - 1;
  const completed = frozen ? groups.length - 1 : Math.max(previous, measured ? 1 : prepared ? 0 : -1);

  return <ul id="domain-stages" className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label={tx("workflowStages")}>
    {groups.map(({ id, label }, index) => {
      const current = !frozen && id === group;
      const state: StageState = current ? (failed ? "failed" : "current") : index <= completed ? "completed" : "pending";
      return <li
        key={id}
        data-stage-group={id}
        data-state={state}
        aria-current={current ? "step" : undefined}
        className={"grid min-w-0 content-start gap-1 rounded-md border p-2.5 text-xs " + stageStyle[state]}
      >
        <span>{tx(label)}</span>
        <small>{loading ? <LoadingLine width="w-11" /> : tx(state)}</small>
      </li>;
    })}
  </ul>;
}

function LoadingLine({ width = "w-28" }: { width?: string }) {
  return <span className={"inline-block h-3 max-w-full rounded bg-inset align-middle " + width} aria-hidden="true" />;
}

function Metrics({ id, rows, loading = false }: { id: string; rows: MetricRow[]; loading?: boolean }) {
  const { tx } = useDomainText();
  return <dl id={id} hidden={rows.length === 0} className="grid grid-cols-2 gap-3 tabular-nums sm:grid-cols-3 lg:grid-cols-4">
    {rows.map(({ label, value, title, prominent }) => (
      <MetricTile key={label} label={tx(label)} title={title} prominent={prominent}
        value={loading ? <LoadingLine width="w-11" /> : value} />
    ))}
  </dl>;
}

function ActionError({ error }: { error: RunError | null }) {
  const { tx } = useDomainText();
  const { t } = useI18n();
  const display = useRef<HTMLParagraphElement>(null);
  let message = "";
  if (error && "path" in error) {
    message = tx("absolutePath");
  } else if (error?.request instanceof ApiError) {
    const { status, payload } = error.request;
    const code = payload && typeof payload === "object" && "error" in payload ? payload.error : null;
    if (code === "domain-run-active") {
      message = t("This run already has an active action.", "此运行已有一项正在执行的操作。");
    } else if (code === "domain-not-initialized") {
      message = t("Correct the initialization issue and create a new run.", "请修正初始化问题后新建运行。");
    } else if (code === "domain-not-frozen") {
      message = tx("testLocked");
    } else if (code === "bad-final-dataset") {
      message = tx("absolutePath");
    } else if (code === "domain-environment-unavailable") {
      message = tx("badEnvironment");
    } else if (code === "domain-controller-unavailable") {
      message = tx("commandSpawn");
    } else if (code === "domain-final-action-unavailable") {
      message = t("Use resume only for an incomplete final test.", "仅在最终测试未完成时使用恢复操作。");
    } else if (status === 404) {
      message = t("The domain run was not found.", "找不到此领域运行。");
    } else if (status === 409) {
      message = t("This action is unavailable at the current workflow stage.", "当前工作流阶段无法执行此操作。");
    } else {
      message = tx("requestFailed");
    }
  } else if (error) {
    message = tx("requestFailed");
  }
  useEffect(() => {
    if (message) display.current?.scrollIntoView({ block: "nearest" });
  }, [message]);
  return <p ref={display} id="domain-request-error" role="alert" hidden={!message} className={errorClass}>{message}</p>;
}

export default function DomainRun({ runId, initialDetail, onRunChange }: {
  runId: string;
  initialDetail?: RunDetail;
  onRunChange: (detail: RunDetail) => void;
}) {
  const { language, tx } = useDomainText();
  const { detail, error, busy, loadState, refresh, act, setError } = useRun(runId, initialDetail, onRunChange);
  const [note, setNote] = useState("");
  const [dataset, setDataset] = useState("");
  const format = (value?: number | null, percent = false) => formatNumber(value, language, percent);
  const gain = (value?: number | null) => typeof value === "number" && Number.isFinite(value)
    ? (value > 0 ? "+" : "") + format(value * 100) : format(null);
  const pValue = (value?: number | null) => typeof value === "number" && value > 0 && value < 0.0001
    ? value.toExponential(2) : format(value);
  const decision = (adopted: boolean) => tx(adopted ? "adopted" : "rejected");
  const reasonLabel = (reason?: string | null) => reason && Object.hasOwn(comparisonReasons, reason)
    ? tx(comparisonReasons[reason]) : null;
  const frozen = detail?.stage === "frozen";
  const incomplete = detail?.stage === "incomplete";
  const disabled = Boolean(busy || detail?.active || loadState !== "ready");
  const pendingDetail = !detail && loadState === "loading";
  const canContinue = Boolean(detail && !frozen && !["initializing", "initialization_failed"].includes(detail.stage));
  const finalState = detail?.final_test ?? "not_run";
  const reconnect = finalState === "running" && !detail?.active;
  const canTest = frozen && (reconnect || finalState === "not_run" || finalState === "incomplete");
  const labelIndex = language === "zh" ? 1 : 0;
  const finalMessage = frozen ? (finalStates[finalState] ?? finalStates.not_run)[labelIndex] : tx("testLocked");
  const heading = detail?.title || tx("overview");

  const calendar = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
  const dates = (["created_at", "updated_at"] as const).flatMap((field) => {
    const date = dateOf(detail?.[field]);
    const label = field === "created_at" ? "createdAt" : "updatedAt";
    return date ? [tx(label).replace("{date}", calendar.format(date))] : [];
  });
  const command = detail?.command;
  const issue = (command?.error_code && commandErrors.get(command.error_code)) ||
    (command?.status === "failed" ? "commandFailed" : command?.status === "interrupted" ? "commandInterrupted" : null) ||
    (detail?.issue ? "workflowIssue" : null);
  const operation = stageInfo(detail?.failed_operation) ? tx("operation") + " · " + stageLabel(detail?.failed_operation, language) : "";
  const issueMessage = [issue ? tx(issue) : "", operation].filter(Boolean).join(" ");
  const job = detail?.job;
  const jobName = stageInfo(job?.operation) ? stageLabel(job?.operation, language) : tx("workPending");
  const completedJobs = job?.completed;
  const totalJobs = job?.total;
  const showJobProgress = typeof completedJobs === "number" && typeof totalJobs === "number" &&
    completedJobs >= 0 && totalJobs > 0 && completedJobs <= totalJobs;

  const runMetrics: MetricRow[] = detail || pendingDetail ? [
    { label: "validationScore", value: format(detail?.validation?.score, true), prominent: true },
    { label: "phase", value: format(detail?.phase) },
    { label: "attempts", value: format(detail?.attempt) },
    { label: "adoptedCount", value: format(detail?.progress?.adopted_candidates) },
    { label: "trainCount", value: format(detail?.data_counts?.train) },
    { label: "validationCount", value: format(detail?.data_counts?.validation) },
    { label: "comparisonCount", value: format(detail?.progress?.completed_comparisons) },
  ] : [];
  if (frozen && detail.current_sha256) {
    runMetrics.push({ label: "version", value: detail.current_sha256.slice(0, 12), title: detail.current_sha256 });
  }
  const summaryFields = [
    ["source_count", "sourceCount"], ["import_count", "importCount"], ["questions", "questionCount"], ["trials", "trials"],
  ] as const;
  const summaryRows = summaryFields.flatMap(([field, label]) => {
    const count = detail?.summary?.[field];
    return Number.isFinite(count) ? [{ label, value: format(count) }] : [];
  });
  const comparison = detail?.comparison;
  const reason = reasonLabel(comparison?.reason);
  const comparisonRows: MetricRow[] = comparison ? [
    { label: "incumbentScore", value: format(comparison.incumbent_score, true) },
    { label: "candidateScore", value: format(comparison.candidate_score, true) },
    { label: "scoreGain", value: gain(comparison.gain), prominent: true },
    { label: "pValue", value: pValue(comparison.p_value) },
  ] : [];
  const earlier = detail?.comparisons?.slice(0, -1).reverse() ?? [];
  const finalRows: MetricRow[] = finalState === "completed" && detail?.final_result ? [
    { label: "finalScore", value: format(detail.final_result.score, true) },
    { label: "finalCount", value: format(detail.final_result.count) },
  ] : [];
  const submissionStatus = busy && <p id="domain-action-status" className={hintClass} role="status">{tx("sending")}</p>;

  async function handleContinue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canContinue || disabled) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const recovery = incomplete ? note.trim() : "";
    if (submitter?.id === "domain-step" && !incomplete) await act("step", {});
    if (submitter?.id === "domain-resume" && await act("resume", recovery ? { recovery_note: recovery } : {})) setNote("");
  }

  function handleTest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canTest || disabled) return;
    const path = dataset.trim();
    if (!path.startsWith("/")) {
      setError({ path: true });
      return;
    }
    void act("test", { dataset: path, resume: finalState === "incomplete" });
  }

  return <section id="domain-detail" aria-busy={loadState === "loading"} className="grid min-w-0 gap-4">
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 id="domain-overview" className="break-words text-lg font-semibold">{heading}</h2>
        {detail?.base_harness_name && <p id="domain-base-harness" className="mt-1 text-sm text-muted [overflow-wrap:anywhere]">
          {tx("harness")} · <span className="font-medium text-ink">{detail.base_harness_name}</span>
        </p>}
        <p id="domain-run-id" className="mt-1 break-all font-mono text-xs text-muted">{detail?.id ?? runId}</p>
        <p id="domain-run-dates" hidden={!dates.length} className={hintClass}>{dates.join(" · ")}</p>
      </div>
      <button id="domain-refresh" type="button" className="btn" disabled={Boolean(busy)} onClick={() => void refresh(true)}>{tx("refresh")}</button>
    </div>
    <ActionError error={error} />
    <div className={panelClass}>
      <p id="domain-stage-status" aria-live="polite" className="text-sm font-semibold">
        {detail ? stageLabel(detail.stage, language) : loadState === "loading" ? tx("loadingRun") : null}
        {detail?.active && " · " + tx("controllerRunning")}
      </p>
      <StageList detail={detail} loading={pendingDetail} />
      <p id="domain-run-issue" aria-live="polite" hidden={!issueMessage} className={errorClass}>{issueMessage}</p>
      <div id="domain-job" hidden={!job} className="grid gap-2">
        <p id="domain-job-label" className="text-sm">{showJobProgress
          ? tx("progress").replace("{job}", jobName).replace("{completed}", format(completedJobs)).replace("{total}", format(totalJobs))
          : jobName}</p>
        <progress
          id="domain-job-progress" aria-labelledby="domain-job-label" className="w-full accent-accent"
          hidden={!showJobProgress} max={showJobProgress ? totalJobs : undefined} value={showJobProgress ? completedJobs : undefined}
        />
      </div>
      <Metrics id="domain-metrics" rows={runMetrics} loading={pendingDetail} />
    </div>

    <div id="domain-summary" className={panelClass} hidden={!summaryRows.length}>
      <h3 className="text-sm font-semibold">{tx("configurationSummary")}</h3>
      <Metrics id="domain-summary-metrics" rows={summaryRows} />
    </div>

    <div className={panelClass}>
      <h3 className="text-sm font-semibold">{tx("lastComparison")}</h3>
      <p id="domain-comparison-summary" className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        {pendingDetail ? <LoadingLine /> : comparison ? <>
          {Number.isFinite(comparison.attempt) && <span className="tabular-nums text-muted">
            {tx("attempt")} {format(comparison.attempt)}
          </span>}
          <span className={comparison.adopted ? "badge badge--ok" : "badge"}>{decision(comparison.adopted)}</span>
          {reason && <span className="text-muted">{reason}</span>}
        </> : detail && tx("noComparison")}
      </p>
      <Metrics id="domain-comparison-metrics" rows={comparisonRows} />
      <details id="domain-history" hidden={!earlier.length} className="rounded-md border border-line p-3 text-sm">
        <summary className="cursor-pointer font-medium">{tx("comparisonHistory")} ({earlier.length})</summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left text-sm tabular-nums">
            <thead><tr>{(["attempt", "incumbentScore", "candidateScore", "scoreGain", "pValue", "decision"] as const)
              .map((label) => <th key={label} scope="col" className="px-2 py-1">{tx(label)}</th>)}</tr></thead>
            <tbody id="domain-history-rows">{earlier.map((entry, index) => {
              const comparisonReason = reasonLabel(entry.reason);
              return <tr key={index} className="border-t border-line align-top">
                <th scope="row" className="px-2 py-2 font-medium">{format(entry.attempt)}</th>
                <td className="px-2 py-2">{format(entry.incumbent_score, true)}</td>
                <td className="px-2 py-2">{format(entry.candidate_score, true)}</td>
                <td className="px-2 py-2">{gain(entry.gain)}</td>
                <td className="px-2 py-2">{pValue(entry.p_value)}</td>
                <td className="px-2 py-2">
                  <span className={entry.adopted ? "badge badge--ok" : "badge"}>{decision(entry.adopted)}</span>
                  {comparisonReason && <p className={"mt-1 " + hintClass}>{comparisonReason}</p>}
                </td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </details>
    </div>

    <div id="domain-actions" className={panelClass} hidden={!canContinue}>
      <h3 className="text-sm font-semibold">{tx("controls")}</h3>
      <form id="domain-action-form" className="grid gap-3" onSubmit={handleContinue}>
        <label id="domain-recovery-label" className="grid gap-1 text-sm" hidden={!incomplete}>
          <span className="font-medium">{tx("recoveryNote")}</span>
          <input
            id="domain-recovery-note" className="input w-full" placeholder={tx("recoveryExample")}
            disabled={disabled} value={note} onChange={(event) => setNote(event.target.value)}
          />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          {!incomplete && <button id="domain-step" type="submit" value="step" className="btn" disabled={disabled}>{tx("step")}</button>}
          <button id="domain-resume" type="submit" value="resume" className="btn btn--primary" disabled={disabled}>{tx("resume")}</button>
          {busy !== "test" && submissionStatus}
        </div>
      </form>
    </div>
    <div className={panelClass}>
      <h3 className="text-sm font-semibold">{tx("finalTest")}</h3>
      <p id="domain-final-status" className="min-h-5 text-sm">
        {pendingDetail ? <LoadingLine /> : detail && finalMessage}{frozen && reconnect && " " + tx("reconnectHint")}
      </p>
      <Metrics id="domain-final-metrics" rows={finalRows} />
      <form id="domain-final-form" className="grid gap-3" hidden={!canTest} onSubmit={handleTest}>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">{tx("testDataset")}</span>
          <input
            id="domain-test-dataset" className="input w-full" placeholder="/path/to/final-questions.json" required spellCheck={false}
            disabled={disabled} value={dataset} onChange={(event) => setDataset(event.target.value)}
          />
        </label>
        <p className={hintClass}>{tx("finalHint")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button id="domain-test-submit" type="submit" className="btn btn--primary" disabled={disabled}>
            {tx(reconnect ? "reconnectTest" : finalState === "incomplete" ? "resumeTest" : "startTest")}
          </button>
          {busy === "test" && submissionStatus}
        </div>
      </form>
    </div>
  </section>;
}
