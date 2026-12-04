import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import PageHeader from "../../components/PageHeader";
import Select from "../../components/Select";
import { ApiError, getJson } from "../../core/http";
import { navigate, useConsoleLocation } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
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
  log?: string;
}

const demoStates = ["rejected", "queued", "scored", "failed"] as const;

export default function SubmitPage() {
  const location = useConsoleLocation();
  const { t } = useI18n();
  const candidate = location.searchParams.get("candidate") || null;
  const submissionId = location.searchParams.get("submission");
  const showDemo = location.searchParams.get("demo") === "1";
  const currentKey = submissionId ?? "";
  const [scenarios, setScenarios] = useState<Scenario[] | null>(null);
  const [scenarioProblem, setScenarioProblem] = useState<SubmissionProblem | null>(null);
  const [scenarioName, setScenarioName] = useState("");
  const [label, setLabel] = useState("");
  const [contact, setContact] = useState("");
  const [selectedArchive, setSelection] = useState<ArchiveSelection | null>(null);
  const [finishedCandidate, setFinishedCandidate] = useState<string | null>(null);
  const [fileIssue, setFileIssue] = useState<"format" | "size" | null>(null);
  const [prefillProblem, setPrefillProblem] = useState<SubmissionProblem | null>(null);
  const [dragging, setDragging] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [uploading, setUploading] = useState(false);
  const [remote, setRemote] = useState<Receipt | null>(null);
  const [local, setLocal] = useState<Receipt | null>(null);
  const [pollProblem, setPollProblem] = useState<{ key: string; issue: SubmissionProblem } | null>(null);
  const [demo, setDemo] = useState<(typeof demoStates)[number] | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const fileVersion = useRef(0);
  const uploadLocked = useRef(false);
  const mounted = useRef(false);
  const dialog = useDialog(confirmation !== null);
  const prefillPending = candidate !== null && finishedCandidate !== candidate;
  const selection = !selectedArchive?.candidate || selectedArchive.candidate === candidate ? selectedArchive : null;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    setScenarios(null);
    setScenarioName("");
    setScenarioProblem(null);
    const controller = new AbortController();
    getJson<{ items: Scenario[] }>("/api/scenarios", { signal: controller.signal })
      .then((payload) => {
        if (!controller.signal.aborted) setScenarios(Array.isArray(payload.items) ? payload.items : []);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setScenarios([]);
          setScenarioProblem(problemFrom(error));
        }
      });
    return () => controller.abort();
  }, []);

  useLayoutEffect(() => {
    setPrefillProblem(null);
    setFinishedCandidate(null);
    if (!candidate) return;
    setFileIssue(null);
    const controller = new AbortController();
    const version = fileVersion.current;
    async function prefill(name: string) {
      try {
        const response = await fetch(`/api/harness/archive?candidate=${encodeURIComponent(name)}`, { signal: controller.signal });
        if (!response.ok) throw new ApiError(response.status, await response.json().catch(() => null));
        const archive = new File([await response.blob()], `${name}.tar.gz`, { type: "application/gzip" });
        if (controller.signal.aborted || version !== fileVersion.current) return;
        const issue = archiveIssue(archive);
        if (issue) setPrefillProblem({ code: issue === "format" ? "bad-archive" : "payload-too-large" });
        setSelection(issue ? null : { file: archive, candidate: name });
      } catch (error) {
        if (!controller.signal.aborted && version === fileVersion.current) setPrefillProblem(problemFrom(error));
      } finally {
        if (!controller.signal.aborted && version === fileVersion.current) setFinishedCandidate(name);
      }
    }
    void prefill(candidate);
    return () => controller.abort();
  }, [candidate]);

  const localStatus = local?.key === currentKey ? local.data : null;
  const demoDetail = showDemo && demo ? demoSubmission(demo, t) : null;
  useEffect(() => {
    if (!submissionId || localStatus || (showDemo && demo)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const detailPath = `/api/submissions/${encodeURIComponent(submissionId)}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setPollProblem(null);
    async function poll() {
      try {
        const data = await getJson<Submission>(detailPath, { signal });
        if (signal.aborted) return;
        setRemote({ key: currentKey, data });
        if (!terminalSubmissionStates.has(data.status)) {
          timer = setTimeout(() => { void poll(); }, 1000);
          return;
        }
        const [enriched, log] = await Promise.all([
          data.result ? enrichSubmission(data, signal) : Promise.resolve(data),
          data.status === "failed" && data.evidence?.log
            ? fetch(detailPath + "/log?tail=20000", { signal })
              .then((response) => response.ok ? response.text() : undefined).catch(() => undefined)
            : Promise.resolve(undefined),
        ]);
        if (!signal.aborted) setRemote({ key: currentKey, data: enriched, log });
      } catch (error) {
        if (!signal.aborted) setPollProblem({ key: currentKey, issue: problemFrom(error) });
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [submissionId, currentKey, localStatus, showDemo, demo]);

  const scenario = scenarios?.find((item) => item.name === scenarioName);
  const validLabel = !label.trim() || /^[A-Za-z0-9._-]{1,64}$/.test(label.trim());
  const canSubmit = !prefillPending && selection !== null && scenario?.available === true && validLabel && contact.trim().length <= 200;
  const currentReceipt = remote?.key === currentKey ? remote : null;
  const data = demoDetail?.data ?? localStatus ?? currentReceipt?.data ?? null;
  const log = demoDetail ? demoDetail.log : (localStatus ? undefined : currentReceipt?.log);

  function chooseFile(file: File | undefined) {
    if (!file) return;
    fileVersion.current += 1;
    setFinishedCandidate(candidate);
    setPrefillProblem(null);
    const issue = archiveIssue(file);
    setFileIssue(issue);
    setSelection(issue ? null : { file });
  }

  function clearFile() {
    fileVersion.current += 1;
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
      setRemote({ key: ack.submission_id, data: ack });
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

  const error = fileIssue === "format" ? t("Unsupported format. Choose a tar.gz, tar or zip archive.", "格式不支持。请选择 tar.gz、tar 或 zip 归档。")
    : fileIssue === "size" ? t("Archive exceeds the 20 MiB upload limit.", "压缩包不能超过 20 MiB。")
    : scenarioProblem ? `${t("Could not read the scenario list.", "无法读取场景清单。")} ${problemText(scenarioProblem, t)}`
    : pollProblem?.key === currentKey && !localStatus && !demoDetail
      ? `${t("Could not read submission status.", "无法读取提交状态。")} ${problemText(pollProblem.issue, t)}` : null;
  const note = scenario?.available === false ? [scenarioReason(scenario.reason, t), scenario.note].filter(Boolean).join(" ")
    : scenario?.note || t("The server scores results separately for each pool.", "服务端按池分别评分。");
  const hint = !validLabel ? t("Use 1–64 letters, digits, dots, underscores or hyphens.", "标签只能包含 1–64 个字母、数字、点、下划线或短横线。")
    : prefillPending ? ""
    : !selection ? t("Choose a Harness archive.", "请先选择归档文件。")
    : !scenario ? t("Choose an evaluation scenario.", "请选择评分场景。")
    : !scenario.available ? scenarioReason(scenario.reason, t) : "";
  const demoLabels = [t("Rejected", "被拒"), t("Queued", "排队"), t("Scored", "出分"), t("Failed", "失败")];

  return <div className="page [&>div]:max-w-6xl [&>section]:max-w-6xl">
    <PageHeader title={t("Evaluate", "评测")}
      subtitle={t("Submit a Harness archive for scoring in a reviewed scenario.", "上传 Harness 归档，在经过审核的场景中评分。")} />
    <div id="submit-global-error" className="error break-words" role="alert" data-visible={Boolean(error)} hidden={!error}>{error}</div>
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <form className="card grid gap-4" onSubmit={review} aria-labelledby="submit-form-title">
        <h2 id="submit-form-title">{t("New submission", "新提交")}</h2>
        <input id="archive" ref={fileInput} type="file" accept=".tar,.gz,.tgz,.zip,application/gzip,application/x-tar,application/zip"
          hidden onChange={(event) => { chooseFile(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} />
        <button id="dropzone" type="button" aria-describedby="upload-help" disabled={uploading}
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
          <span id="upload-help" className="text-sm text-muted">tar.gz / tar / zip · {t("up to 20 MiB", "最大 20 MiB")}</span>
        </button>
        {(prefillPending || selection || prefillProblem) && <div id="file-row" data-prefilled={selection?.candidate ? true : undefined}
          className="flex min-h-12 flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2">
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
          <label htmlFor="scenario" className="field__label">{t("Evaluation scenario", "评分场景")}</label>
          <Select id="scenario" className="input" value={scenarioName} onValueChange={setScenarioName}
            disabled={uploading || !scenarios?.length} aria-describedby="scenario-note" options={[
              { value: "", label: scenarios === null ? t("Loading scenarios…", "读取场景…")
                : scenarios?.length ? t("Select a scenario", "请选择场景") : t("No scenarios", "没有评分场景") },
              ...(scenarios ?? []).map((item) => ({ value: item.name,
                label: `${item.name} · ${item.dataset}/${item.side}${item.available ? "" : t(" · unavailable", " · 暂不可用")}` })),
            ]} />
          <p id="scenario-note" className="text-sm text-muted">{note}</p>
          {scenario && <div id="scenario-meta" className="flex flex-wrap gap-2" aria-live="polite">
            <span className={`badge ${scenario.available ? "badge--ok" : "badge--warn"}`}>
              {scenario.available ? t("Available", "可用") : t("Unavailable", "不可用")}
            </span>
            <span className="badge">{scenario.dataset} / {scenario.side} / {scenario.pool || "—"}</span>
            <span className="badge">{t("Tasks", "任务")} {scenario.tasks ?? "—"}</span>
            <span className="badge">{t("Estimate", "预计")} {scenario.expected_minutes == null ? "—" : `${scenario.expected_minutes} ${t("min", "分钟")}`}</span>
          </div>}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label htmlFor="label" className="field"><span className="field__label">{t("Display label (optional)", "展示标签（可选）")}</span>
            <input id="label" className="input" maxLength={64} value={label} disabled={uploading}
              aria-invalid={!validLabel} onChange={(event) => setLabel(event.currentTarget.value)} />
          </label>
          <label htmlFor="contact" className="field"><span className="field__label">{t("Contact (optional)", "联系信息（可选）")}</span>
            <input id="contact" className="input" maxLength={200} value={contact} disabled={uploading}
              onChange={(event) => setContact(event.currentTarget.value)} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button id="submit" ref={submitButton} className="btn btn--primary" type="submit" aria-haspopup="dialog"
            disabled={!canSubmit || uploading}>{t("Review submission", "核对提交")}</button>
          {hint && <p id="submit-hint" className="text-sm text-muted">{hint}</p>}
        </div>
        {showDemo && <div id="submit-demo" className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
          <span className="text-sm text-muted">{t("Local demo", "本地演示")}</span>
          {demoStates.map((status, index) => <button key={status} className="btn btn--sm" data-demo={status} type="button"
            disabled={uploading} onClick={() => setDemo(status)}>{demoLabels[index]}</button>)}
          {demo && <button type="button" className="btn btn--sm" onClick={() => setDemo(null)}>{t("Close demo", "退出演示")}</button>}
        </div>}
      </form>
      <aside className="card grid gap-3" aria-labelledby="submit-boundary-title">
        <h2 id="submit-boundary-title">{t("Archive requirements", "归档要求")}</h2>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
          <dt className="text-muted">{t("Format", "格式")}</dt><dd>tar.gz / tar / zip</dd>
          <dt className="text-muted">{t("Compressed", "压缩上限")}</dt><dd>20 MiB</dd>
          <dt className="text-muted">{t("Extracted", "解包上限")}</dt><dd>200 MiB</dd>
          <dt className="text-muted">{t("Entrypoint", "入口")}</dt><dd className="break-words"><code>entrypoint --task task.json --workdir dir</code></dd>
        </dl>
        <p className="text-sm text-muted">{t("The platform validates the archive and runs scoring in a sandbox.", "平台校验归档，并在沙箱中评分。")}</p>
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
