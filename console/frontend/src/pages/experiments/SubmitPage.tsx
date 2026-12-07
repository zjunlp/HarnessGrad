import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { FieldError, FieldLabel } from "../../components/primitives/Feedback";
import PageHeader from "../../components/primitives/PageHeader";
import Select from "../../components/primitives/Select";
import { ApiError } from "../../core/http";
import { navigate, useConsoleLocation } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
import { usePollingResource, useResource } from "../../core/resources";
import { useDialog } from "../../shell/useDialog";
import SubmissionResults from "./SubmissionResults";
import {
  archiveIssue, demoSubmission, enrichSubmission, problemFrom, problemText, scenarioReason,
  terminalSubmissionStates, uploadSubmission,
  type Scenario, type Submission, type SubmissionProblem,
} from "./submission";

interface ArchiveSelection {
  file: File;
  candidate?: string;
}

interface Confirmation {
  file: File;
  scenario: string;
  label: string;
  contact: string;
  page: string;
}

interface Receipt {
  key: string;
  data: Submission;
}

const demoStates = ["rejected", "queued", "scored", "failed"] as const;

export default function SubmitPage() {
  const location = useConsoleLocation();
  const { t } = useI18n();
  const candidate = location.searchParams.get("candidate") || null;
  const submissionId = location.searchParams.get("submission");
  const showDemo = location.searchParams.get("demo") === "1";
  const currentKey = submissionId ?? "";
  const scenarioList = useResource<{ items: Scenario[] }>("/api/scenarios");
  const scenarios = scenarioList.loading ? null : Array.isArray(scenarioList.data?.items) ? scenarioList.data.items : [];
  const scenarioProblem = scenarioList.error ? problemFrom(scenarioList.error) : null;
  const [scenarioName, setScenarioName] = useState("");
  const [label, setLabel] = useState("");
  const [labelTouched, setLabelTouched] = useState(false);
  const [contact, setContact] = useState("");
  const [selectedArchive, setSelection] = useState<ArchiveSelection | null>(null);
  const [finishedCandidate, setFinishedCandidate] = useState<string | null>(null);
  const [fileIssue, setFileIssue] = useState<"format" | "size" | null>(null);
  const [prefillProblem, setPrefillProblem] = useState<SubmissionProblem | null>(null);
  const [dragging, setDragging] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [uploading, setUploading] = useState(false);
  const [acknowledgement, setAcknowledgement] = useState<Receipt | null>(null);
  const [local, setLocal] = useState<Receipt | null>(null);
  const [demo, setDemo] = useState<(typeof demoStates)[number] | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const uploadLocked = useRef(false);
  const mounted = useRef(false);
  const dialog = useDialog(confirmation !== null);
  const prefillPending = candidate !== null && finishedCandidate !== candidate;
  const selection = !selectedArchive?.candidate || selectedArchive.candidate === candidate ? selectedArchive : null;
  const candidateArchive = useResource<File>(prefillPending
    ? `/api/harness/archive?candidate=${encodeURIComponent(candidate)}` : null, {
    async load(path, signal) {
      const response = await fetch(path, { signal });
      if (!response.ok) throw new ApiError(response.status, await response.json().catch(() => null));
      return new File([await response.blob()], `${candidate}.tar.gz`, { type: "application/gzip" });
    },
  });

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useLayoutEffect(() => {
    setPrefillProblem(null);
    setFinishedCandidate(null);
    if (candidate) setFileIssue(null);
  }, [candidate]);

  const archiveLoading = candidateArchive.loading || candidateArchive.refreshing;
  useEffect(() => {
    if (!candidate || !prefillPending || archiveLoading) return;
    const { data: archive, error } = candidateArchive;
    if (archive) {
      const issue = archiveIssue(archive);
      if (issue) setPrefillProblem({ code: issue === "format" ? "bad-archive" : "payload-too-large" });
      setSelection(issue ? null : { file: archive, candidate });
    } else if (error) {
      setPrefillProblem(problemFrom(error));
    } else return;
    setFinishedCandidate(candidate);
  }, [candidate, prefillPending, archiveLoading, candidateArchive.data, candidateArchive.error]);

  const localStatus = local?.key === currentKey ? local.data : null;
  const demoDetail = showDemo && demo ? demoSubmission(demo, t) : null;
  const detailPath = submissionId && !localStatus && !demoDetail ? `/api/submissions/${encodeURIComponent(submissionId)}` : null;
  const receipt = usePollingResource<Submission>(detailPath, 1000, {
    shouldPoll: (data, error) => !error && (!data || !terminalSubmissionStates.has(data.status)),
  });
  const observed = receipt.data;
  const terminal = observed && terminalSubmissionStates.has(observed.status) ? observed : null;
  const evidence = useResource<{ data: Submission; log?: string }>(terminal ? detailPath : null, {
    async load(path, signal) {
      const data = terminal!;
      const [enriched, log] = await Promise.all([
        data.result ? enrichSubmission(data, signal) : Promise.resolve(data),
        data.status === "failed" && data.evidence?.log
          ? fetch(path + "/log?tail=20000", { signal })
            .then((response) => response.ok ? response.text() : undefined).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      return { data: enriched, log };
    },
  });

  const scenario = scenarios?.find((item) => item.name === scenarioName);
  const validLabel = !label.trim() || /^[A-Za-z0-9._-]{1,64}$/.test(label.trim());
  const canSubmit = !prefillPending && selection !== null && scenario?.available === true && validLabel && contact.trim().length <= 200;
  const acknowledged = acknowledgement?.key === currentKey ? acknowledgement.data : null;
  const data = demoDetail?.data ?? localStatus ?? evidence.data?.data ?? observed ?? acknowledged;
  const log = demoDetail?.log ?? evidence.data?.log;
  const pollProblem = receipt.error ? problemFrom(receipt.error) : null;

  function chooseFile(file: File | undefined) {
    if (!file) return;
    setFinishedCandidate(candidate);
    setPrefillProblem(null);
    const issue = archiveIssue(file);
    setFileIssue(issue);
    setSelection(issue ? null : { file });
  }

  function clearFile() {
    setFinishedCandidate(candidate);
    setSelection(null);
    setPrefillProblem(null);
    setFileIssue(null);
    if (fileInput.current) fileInput.current.value = "";
  }

  function receiptHref(id: string) {
    const url = new URL(location.href);
    url.searchParams.delete("candidate");
    url.searchParams.delete("api");
    url.searchParams.set("submission", id);
    return url.href;
  }

  function openReceipt(id: string) {
    setLocal(null);
    setDemo(null);
    navigate(receiptHref(id));
  }

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || !selection || !scenario || uploadLocked.current) return;
    setConfirmation({ file: selection.file, scenario: scenario.name, label: label.trim(), contact: contact.trim(),
      page: location.href });
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const draft = confirmation;
    if (!draft || draft.page !== location.href || uploadLocked.current || !dialog.current?.open) return;
    uploadLocked.current = true;
    setUploading(true);
    setConfirmation(null);
    setDemo(null);
    setLocal({ key: currentKey, data: { status: "validating", scenario: draft.scenario } });
    const body = new FormData();
    body.append("archive", draft.file, draft.file.name);
    body.append("scenario", draft.scenario);
    if (draft.label) body.append("label", draft.label);
    if (draft.contact) body.append("contact", draft.contact);
    try {
      const ack = await uploadSubmission(body);
      if (!mounted.current || window.location.href !== draft.page || !ack.submission_id) return;
      setAcknowledgement({ key: ack.submission_id, data: ack });
      setLocal(null);
      clearFile();
      navigate(receiptHref(ack.submission_id), { replace: true });
    } catch (error) {
      if (!mounted.current || window.location.href !== draft.page) return;
      const issue = problemFrom(error);
      const status = error instanceof ApiError ? "rejected" : "failed";
      setLocal({ key: currentKey, data: { status, error: issue, scenario: draft.scenario } });
    } finally {
      uploadLocked.current = false;
      if (mounted.current) {
        setUploading(false);
        setLocal((previous) => previous?.data.status === "validating" ? null : previous);
      }
    }
  }

  const fileError = fileIssue === "format" ? t("Choose a tar.gz, tar or zip archive.", "请选择 tar.gz、tar 或 zip 归档。")
    : fileIssue === "size" ? t("Archive exceeds the 20 MiB upload limit.", "压缩包不能超过 20 MiB。")
    : null;
  const error = scenarioProblem ? {
    title: t("Could not read the scenario list.", "无法读取场景清单。"),
    detail: problemText(scenarioProblem, t), retry: scenarioList.refresh,
  } : pollProblem && !localStatus && !demoDetail ? {
    title: t("Could not read submission status.", "无法读取提交状态。"),
    detail: problemText(pollProblem, t), retry: receipt.refresh,
  } : null;
  const scenarioError = scenario?.available === false ? scenarioReason(scenario.reason, t) : "";
  const scenarioDescription = [scenarioError && "submit-scenario-error", scenario?.note && "scenario-note"].filter(Boolean).join(" ");
  const labelError = labelTouched && !validLabel
    ? t("Use letters, digits, dots, underscores or hyphens.", "请使用英文字母、数字、点、下划线或短横线。")
    : "";
  const demoLabels = [t("Rejected", "被拒"), t("Queued", "排队"), t("Scored", "出分"), t("Failed", "失败")];

  return <div className="page page--centered">
    <PageHeader title={t("Evaluate", "评测")} />
    <div id="submit-global-error" className="error break-words" role="alert" data-visible={Boolean(error)} hidden={!error}>
      {error && <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <div className="flex-[1_1_14rem]">
          <strong>{error.title}</strong>
          <p className="text-sm">{error.detail}</p>
        </div>
        <button type="button" className="btn btn--sm btn--ghost" onClick={error.retry}>{t("Retry", "重试")}</button>
      </div>}
    </div>
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <form className="card grid gap-4" onSubmit={review} aria-labelledby="submit-form-title">
        <h2 id="submit-form-title">{t("New submission", "新提交")}</h2>
        <input id="archive" ref={fileInput} type="file" accept=".tar,.gz,.tgz,.zip,application/gzip,application/x-tar,application/zip"
          hidden onChange={(event) => { chooseFile(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} />
        <button id="dropzone" type="button" aria-describedby={fileError ? "upload-help submit-file-error" : "upload-help"}
          aria-invalid={Boolean(fileError) || undefined} disabled={uploading}
          className={`grid gap-1 rounded-lg border border-dashed px-5 py-6 text-center hover:border-accent hover:bg-accent-soft ${dragging ? "border-accent bg-accent-soft" : "border-line bg-inset"}`}
          onClick={() => fileInput.current?.click()}
          onDragOver={(event) => { event.preventDefault(); if (!uploading) setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            if (!uploading) chooseFile(event.dataTransfer.files[0]);
          }}>
          <strong className="font-semibold">{t("Choose or drop a Harness archive", "选择或拖入 Harness 归档")}</strong>
          <span id="upload-help" className="flex flex-wrap items-baseline justify-center gap-x-2 text-sm text-muted">
            <span>tar.gz / tar / zip</span>
            <span className="text-xs">{t("Up to 20 MiB", "最大 20 MiB")}</span>
          </span>
        </button>
        {fileError && <FieldError id="submit-file-error" className="-mt-2">{fileError}</FieldError>}
        {(prefillPending || selection || prefillProblem) && <div id="file-row" data-prefilled={selection?.candidate ? true : undefined}
          className="flex min-h-11 flex-wrap items-center gap-2 rounded-lg bg-inset px-3 py-2">
          {prefillPending ? <p role="status" className="text-sm text-muted">{t("Preparing candidate archive…", "正在准备候选归档…")}</p>
            : prefillProblem ? <p role="alert" className="break-words text-bad">
              {t("Could not prefill the candidate archive.", "无法预填候选归档。")} {problemText(prefillProblem, t)}
            </p> : selection && <>
              <code id="file-name" className="min-w-0 flex-1 break-all">{selection.file.name}</code>
              <span id="file-size" className="text-xs text-muted tabular-nums">{(selection.file.size / (1024 * 1024)).toFixed(2)} MiB</span>
              <button id="clear-file" className="btn btn--sm" type="button" disabled={uploading} onClick={clearFile}>{t("Remove", "移除")}</button>
            </>}
        </div>}
        <div className="field">
          <label htmlFor="scenario"><FieldLabel required>{t("Evaluation scenario", "评分场景")}</FieldLabel></label>
          <Select id="scenario" className="input" value={scenarioName} onValueChange={setScenarioName}
            disabled={uploading || !scenarios?.length} aria-required
            aria-invalid={Boolean(scenarioError) || undefined} aria-describedby={scenarioDescription || undefined} options={[
              { value: "", label: scenarios === null ? t("Loading scenarios…", "读取场景…")
                : scenarios?.length ? t("Select a scenario", "请选择场景") : t("No scenarios", "没有评分场景") },
              ...(scenarios ?? []).map((item) => ({ value: item.name, label: item.name })),
            ]} />
          <FieldError id="submit-scenario-error">{scenarioError}</FieldError>
          {scenario?.note && <p id="scenario-note" className="field__hint">{scenario.note}</p>}
          {scenario && <dl id="scenario-meta" className="flex flex-wrap items-baseline gap-x-4 gap-y-1 rounded-lg bg-inset px-3 py-2 text-xs text-muted"
            aria-live="polite">
            <div className="flex flex-wrap gap-x-2"><dt className="sr-only">{t("Dataset and pool", "数据集与任务池")}</dt>
              <dd className="break-all font-medium text-ink">{scenario.dataset} / {scenario.side} / {scenario.pool || "—"}</dd></div>
            <div className="flex gap-1.5"><dt>{t("Tasks", "任务")}</dt>
              <dd className="font-medium text-ink tabular-nums">{scenario.tasks ?? "—"}</dd></div>
            {scenario.expected_minutes != null && <div className="flex gap-1.5"><dt>{t("Estimate", "预计")}</dt>
              <dd className="font-medium text-ink tabular-nums">{scenario.expected_minutes} {t("min", "分钟")}</dd></div>}
          </dl>}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="field">
            <label htmlFor="label"><FieldLabel>{t("Display label", "展示标签")}</FieldLabel></label>
            <input id="label" className="input" maxLength={64} value={label} disabled={uploading}
              aria-invalid={Boolean(labelError) || undefined} aria-describedby={labelError ? "submit-label-error" : undefined}
              onBlur={() => setLabelTouched(true)} onChange={(event) => setLabel(event.currentTarget.value)} />
            <FieldError id="submit-label-error">{labelError}</FieldError>
          </div>
          <label htmlFor="contact" className="field"><FieldLabel>{t("Contact", "联系信息")}</FieldLabel>
            <input id="contact" className="input" maxLength={200} value={contact} disabled={uploading}
              onChange={(event) => setContact(event.currentTarget.value)} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button id="submit" ref={submitButton} className="btn btn--primary" type="submit" aria-haspopup="dialog"
            disabled={!canSubmit || uploading}>{t("Review submission", "核对提交")}</button>
        </div>
        {showDemo && <div id="submit-demo" className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
          <span className="text-sm text-muted">{t("Local demo", "本地演示")}</span>
          {demoStates.map((status, index) => <button key={status} className="btn btn--sm" data-demo={status} type="button"
            disabled={uploading} onClick={() => setDemo(status)}>{demoLabels[index]}</button>)}
          {demo && <button type="button" className="btn btn--sm" onClick={() => setDemo(null)}>{t("Close demo", "退出演示")}</button>}
        </div>}
      </form>
      <aside className="grid min-w-0 gap-3 rounded-lg bg-inset p-4" aria-labelledby="submit-boundary-title">
        <h2 id="submit-boundary-title" className="font-medium">{t("Archive requirements", "归档要求")}</h2>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
          <dt className="text-muted">{t("Extracted", "解包上限")}</dt><dd>200 MiB</dd>
          <dt className="text-muted">{t("Entrypoint", "入口")}</dt><dd className="break-words"><code>entrypoint --task task.json --workdir dir</code></dd>
        </dl>
      </aside>
    </div>
    <SubmissionResults data={data} pendingId={!data && !error ? submissionId : null} log={log} t={t} openReceipt={openReceipt} />
    <dialog id="submit-confirm-dialog" className="dialog" ref={dialog} aria-labelledby="submit-confirm-title" aria-describedby="submit-confirm-description"
      onClose={() => {
        if (dialog.current?.open) return;
        setConfirmation(null);
        if (!uploadLocked.current) submitButton.current?.focus({ preventScroll: true });
      }}>
      <form className="grid gap-4" onSubmit={(event) => { void confirm(event); }}>
        <h2 id="submit-confirm-title" className="text-lg font-semibold">{t("Confirm submission", "确认提交")}</h2>
        <p id="submit-confirm-description">{t("The archive will be uploaded and scored in the selected scenario.", "归档将上传，并在所选场景中评分。")}</p>
        {confirmation && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
          <dt className="text-muted">{t("Archive", "归档")}</dt><dd className="break-all">{confirmation.file.name}</dd>
          <dt className="text-muted">{t("Scenario", "评分场景")}</dt><dd>{confirmation.scenario}</dd>
        </dl>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn" id="submit-cancel" autoFocus onClick={() => dialog.current?.close()}>{t("Cancel", "取消")}</button>
          <button type="submit" className="btn btn--primary" id="submit-confirm" disabled={uploading}>{t("Upload and queue", "上传并进入队列")}</button>
        </div>
      </form>
    </dialog>
  </div>;
}
