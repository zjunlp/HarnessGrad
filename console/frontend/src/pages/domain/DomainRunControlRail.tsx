import { useEffect, useRef, useState, type FormEvent } from "react";
import { Skeleton } from "../../components/primitives/Feedback";
import { ApiError, asRecord } from "../../core/http";
import { useI18n } from "../../core/preferences";
import type { ModelSettingsDestination } from "../../shell/settingsNavigation";
import { commandErrors, useDomainText, type DomainCopyKey } from "./copy";
import { DomainModelSettingsButton } from "./DomainModelSettingsButton";
import {
  failedRun, missingJudgeSettingsLabel, modelSettingsDestination, modelSetupErrorLabel, scoringSettingsDestination,
  stageInfo, stageLabel, type RunDetail, type StageGroup,
} from "./model";
import DomainRunJobProgress from "./DomainRunJobProgress";
import { DomainRunCurrentActivity } from "./DomainRunActivity";
import type { RunError } from "./useDomainRun";
import "./domain-run-hero.css";

type StageState = "current" | "completed" | "failed" | "pending" | "blocked";

const groups: readonly { id: StageGroup; label: DomainCopyKey }[] = [
  { id: "data", label: "prepareData" },
  { id: "baseline", label: "measureBaseline" },
  { id: "candidates", label: "compareCandidates" },
  { id: "frozen", label: "freeze" },
];
function StageList({ detail }: { detail: RunDetail }) {
  const { tx } = useDomainText();
  const frozen = detail?.stage === "frozen";
  const blocked = detail?.outcome === "needs_material" || ["scoring_blocked", "main_blocked"].includes(detail.stage);
  const failed = Boolean(detail && !frozen && !blocked && failedRun(detail));
  const prepared = (detail?.data_counts?.train ?? 0) > 0 && (detail?.data_counts?.validation ?? 0) > 0;
  const measured = Number.isFinite(detail?.validation?.score) || (detail?.progress?.completed_comparisons ?? 0) > 0;
  const currentGroup = stageInfo(detail?.stage)?.group || stageInfo(detail?.job?.operation)?.group;
  const failedGroup = (failed || blocked) && (stageInfo(detail?.failed_operation)?.group || currentGroup || (
    measured ? "candidates" : prepared ? "baseline" : "data"
  ));
  const group = failedGroup || currentGroup;
  const previous = groups.findIndex(({ id }) => id === group) - 1;
  const completed = frozen ? groups.length - 1 : Math.max(previous, measured ? 1 : prepared ? 0 : -1);

  return <ol id="domain-stages" role="list" className="domain-run-hero__stages" aria-label={tx("workflowStages")}>
    {groups.map(({ id, label }, index) => {
      const current = !frozen && id === group;
      const state: StageState = current ? (blocked ? "blocked" : failed ? "failed" : "current")
        : index <= completed ? "completed" : "pending";
      return <li
        key={id}
        data-stage-group={id}
        data-state={state}
        aria-current={current ? "step" : undefined}
        className="domain-run-hero__stage"
      >
        <span className="domain-run-hero__stage-marker" aria-hidden="true">
          {state === "completed" ? "✓" : state === "failed" || state === "blocked" ? "!" : index + 1}
        </span>
        <span className="domain-run-hero__stage-label">{tx(label)}</span>
        <span className="sr-only">{tx(state)}</span>
      </li>;
    })}
  </ol>;
}

function ActionError({ error, destination }: { error: RunError | null; destination?: ModelSettingsDestination }) {
  const { tx, language } = useDomainText();
  const { t } = useI18n();
  const display = useRef<HTMLDivElement>(null);
  let message = "";
  if (error?.request instanceof ApiError) {
    const { status } = error.request;
    const payload = asRecord(error.request.payload);
    const code = payload?.error;
    const setupError = modelSetupErrorLabel(payload, tx, language);
    if (code === "domain-run-active") {
      message = t("This run already has an active action.", "此运行已有一项正在执行的操作。");
    } else if (code === "domain-not-initialized") {
      message = t("Correct the initialization issue and create a new run.", "请修正初始化问题后新建运行。");
    } else if (code === "domain-environment-unavailable") {
      message = tx("badEnvironment");
    } else if (setupError) {
      message = setupError;
    } else if (code === "domain-controller-unavailable") {
      message = tx("commandSpawn");
    } else if (code === "domain-pause-unavailable") {
      message = tx("pauseUnavailable");
    } else if (code === "domain-reference-invalid") {
      message = tx("invalidReplacement");
    } else if (code === "domain-add-reference-invalid") {
      message = t("Enter one reference as text, a server file path, or a public HTTPS link.", "请填写一份参考资料，可以粘贴文本、填写服务器文件路径或公开 HTTPS 链接。");
    } else if (code === "domain-workflow-model-change-unavailable") {
      message = t("The workflow model change is unavailable. Refresh the run and check the model settings.", "暂时无法切换流程模型。请刷新运行页面并检查模型设置。");
    } else if (code === "domain-reference-not-retryable") {
      message = tx("referenceRetryUnavailable");
    } else if (code === "domain-reference-snapshot-exists") {
      message = tx("referenceSnapshotExists");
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
  return <div ref={display} hidden={!message} className="error flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
    <p id="domain-request-error" role="alert" className="min-w-0 break-words">{message}</p>
    {destination && <DomainModelSettingsButton destination={destination} />}
  </div>;
}

export default function DomainRunControlRail({ detail, loadState, busy, error, onPause, onAdvance, onViewProcess }: {
  detail: RunDetail | null;
  loadState: "loading" | "ready" | "failed";
  busy: boolean;
  error: RunError | null;
  onPause: () => void;
  onViewProcess: () => void;
  onAdvance: (action: "step" | "resume", recovery?: string, modelChange?: string) => Promise<boolean>;
}) {
  const { language, tx } = useDomainText();
  const { t } = useI18n();
  const [note, setNote] = useState("");
  const frozen = detail?.stage === "frozen";
  const scoringBlocked = detail?.stage === "scoring_blocked";
  const scoringIssue = scoringBlocked ? detail?.scoring_issue : null;
  const incomplete = detail?.stage === "incomplete";
  const mainBlocked = detail?.stage === "main_blocked";
  const needsMaterial = detail?.outcome === "needs_material";
  const disabled = busy || loadState !== "ready";
  const checkingActor = detail?.stage === "preflight";
  const cancelledPreflight = detail?.stage === "preflight_cancelled";
  const canContinue = Boolean(detail && !detail.active && !frozen &&
    !["preflight", "preflight_failed", "preflight_cancelled", "initializing", "initialization_failed"].includes(detail.stage));
  const command = detail?.command;
  const paused = command?.status === "paused";
  const pausing = command?.status === "pausing";
  const canStep = !paused && !incomplete && !mainBlocked && !scoringBlocked;
  const hasRecoveryNote = incomplete || mainBlocked || needsMaterial || paused || command?.status === "interrupted";
  const actionProblem = error?.request instanceof ApiError ? asRecord(error.request.payload) : null;
  const actionSettings = modelSettingsDestination(actionProblem);
  const modelChange = actionProblem && Object.hasOwn(actionProblem, "workflow_model_change")
    ? asRecord(actionProblem.workflow_model_change) : detail?.workflow_model_change;
  const modelToken = typeof modelChange?.token === "string" ? modelChange.token : null;
  const nextModel = typeof modelChange?.next === "string" ? modelChange.next : null;
  const currentModel = typeof modelChange?.current === "string" ? modelChange.current : null;
  const canPause = loadState === "ready" && detail?.active && command?.can_pause;
  const probeProblem = detail?.actor_probe ? {
    error: "domain-actor-model-probe-failed", actor_probe: detail.actor_probe,
    actor_profile_editable: detail.actor_profile_editable,
  } : null;
  const probeIssue = modelSetupErrorLabel(probeProblem, tx, language);
  const probeSettings = modelSettingsDestination(probeProblem);
  const workerStartFailed = detail?.failure_code === "worker_start_failed";
  const mainWorkerStartFailed = mainBlocked && workerStartFailed;
  const issue = !probeIssue && !mainWorkerStartFailed && ((workerStartFailed && "workerStartFailed") ||
    (command?.error_code && commandErrors.get(command.error_code)) ||
    (command?.status === "failed" ? "commandFailed" : command?.status === "interrupted" ? "commandInterrupted" : null) ||
    (needsMaterial || scoringBlocked ? null : incomplete ? "incompleteOutcome" : detail?.issue ? "workflowIssue" : null));
  const operation = !mainWorkerStartFailed && stageInfo(detail?.failed_operation)
    ? stageLabel(detail?.failed_operation, language) : null;
  const runState = pausing ? tx(checkingActor ? "cancellingPreflight" : "pausing")
    : cancelledPreflight || checkingActor ? null : paused ? tx("paused") : detail?.active ? tx("running") : null;
  const scoringMessage = scoringIssue && tx(scoringIssue.code === "judge-configuration" ? "judgeConfiguration" : "judgeCalibration");
  const missingScoringSettings = missingJudgeSettingsLabel(scoringIssue?.missing, tx);
  const submitting = busy && <span id="domain-action-status" className="text-xs text-muted" role="status">{tx("sending")}</span>;
  const showRecovery = canContinue || error || needsMaterial || scoringMessage || probeIssue || issue || operation;

  async function handleContinue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canContinue || disabled) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (submitter?.id === "domain-step" && canStep) await onAdvance("step");
    if (submitter?.id === "domain-resume" && await onAdvance("resume", hasRecoveryNote ? note.trim() : "")) setNote("");
    if (submitter?.id === "domain-resume-workflow-model" && modelToken &&
        await onAdvance("resume", hasRecoveryNote ? note.trim() : "", modelToken)) setNote("");
  }

  return <section id="domain-control-rail" aria-label={tx("overview")} className="card domain-run-hero"
    data-frozen={frozen || undefined}>
    {detail && <>
      <div className="domain-run-hero__heading">
        <StageList detail={detail} />
        {canPause && <button id="domain-pause" type="button" className="btn btn--sm shrink-0" disabled={busy}
          onClick={onPause}>{tx(checkingActor ? "cancelPreflight" : "pause")}</button>}
      </div>
      <DomainRunJobProgress detail={detail} runState={runState} />
      <DomainRunCurrentActivity detail={detail} onViewProcess={onViewProcess} />
    </>}
    <div hidden={!showRecovery} className="domain-run-hero__recovery">
      <ActionError error={error} destination={actionSettings} />
      {probeIssue && <div className="error flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
        <p id="domain-actor-probe-issue" role="alert" className="min-w-0 break-words">{probeIssue}</p>
        {!actionSettings && probeSettings && <DomainModelSettingsButton destination={probeSettings} />}
      </div>}
      {needsMaterial && <p id="domain-material-issue" role="status" className="text-sm">{tx("needsMaterial")}</p>}
      {scoringMessage ? <div id="domain-scoring-issue" aria-live="polite" className="grid gap-1 text-sm">
        <p>{scoringMessage}</p>
        {missingScoringSettings && <p className="break-words text-xs text-muted">{missingScoringSettings}</p>}
        <p className="text-xs text-muted">{tx("reviewedQuestionsKept")}</p>
        {!actionSettings && <DomainModelSettingsButton destination={scoringSettingsDestination(scoringIssue?.missing)} />}
      </div> : <div id="domain-run-issue" aria-live="polite" hidden={!issue && !operation}
        className="error grid gap-0.5 text-sm">
        {issue && <p className="font-medium">{tx(issue)}</p>}
        {operation && <p className="flex flex-wrap gap-x-2 text-xs text-muted">
          <span>{tx("operation")}</span><span>{operation}</span>
        </p>}
      </div>}
      <section id="domain-actions" aria-label={tx("controls")} hidden={!canContinue}>
        <form id="domain-action-form" className="grid gap-2" onSubmit={handleContinue}>
          {modelToken && <p id="domain-workflow-model-change" className="break-words text-sm text-muted">
            {nextModel && currentModel && nextModel !== currentModel
              ? t(`Workflow model in Settings changed from ${currentModel} to ${nextModel}.`, `设置中的流程模型已从 ${currentModel} 改为 ${nextModel}。`)
              : t("The workflow model in Settings differs from this run’s model.", "设置中的流程模型与本次运行所用的模型不同。")}
          </p>}
          <label id="domain-recovery-label" className="grid gap-1 text-sm" hidden={!hasRecoveryNote}>
            <span className="font-medium">{tx("recoveryNote")}</span>
            <input id="domain-recovery-note" className="input w-full" placeholder={tx("recoveryExample")}
              disabled={disabled} value={note} onChange={event => setNote(event.target.value)} />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button id="domain-resume" type="submit" value="resume" className="btn btn--primary" disabled={disabled}>
              {tx(scoringBlocked ? "retryScoring" : "resume")}
            </button>
            {modelToken && <button id="domain-resume-workflow-model" type="submit" value="resume-workflow-model" className="btn"
              disabled={disabled}>{t("Switch workflow model and resume", "切换流程模型并继续")}</button>}
            {canStep && <button id="domain-step" type="submit" value="step" className="btn"
              disabled={disabled}>{tx("step")}</button>}
            {submitting}
          </div>
        </form>
      </section>
    </div>
    {!canContinue && submitting}
    {!detail && loadState === "loading" && <Skeleton kind="lines" label={tx("loadingRun")} />}
  </section>;
}
