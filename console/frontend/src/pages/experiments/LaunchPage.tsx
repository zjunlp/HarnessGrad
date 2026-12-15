import { launchVersionTitle } from "../observability/versionLabels";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { EmptyState, Skeleton } from "../../components/primitives/Feedback";
import ArchiveInput, { ArchiveRequirements } from "./ArchiveInput";
import { archiveIssue, problemFrom, problemText } from "./submission";
import BaselineResult, { matchesEvaluation, type Baseline } from "./BaselineResult";
import StickyFormLayout from "../../components/patterns/StickyFormLayout";
import { postJson, requestJson } from "../../core/http";
import { updateConsoleQuery, useConsoleLocation, useNavigationGuard } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
import { usePollingResource, useResource } from "../../core/resources";
import { useDialog } from "../../shell/useDialog";
import { RefreshRunsHealth } from "../runs/RunsSidebarStatus";
import {
  cliConnection, confirmedFields, harnessSolver, initialConfig, invalidCounts, invalidEditorModel, launchError, launchFields,
} from "./launch";
import type { Catalogue, LaunchConfig, LaunchResponse, Preview } from "./launch";
import type { LaunchVersion } from "./LaunchVersionPicker";
import LaunchFields, { HarnessFields, type HarnessSource, type LaunchFieldIssue } from "./LaunchFields";
import { LaunchPreflight, PreviewScope, Success } from "./LaunchPanels";

type Payload = NonNullable<ReturnType<typeof confirmedFields>>;
type Checked = { config: LaunchConfig; preview?: Preview; payload?: Payload; error?: string };
type InstallationCheck = { key: string; sha?: string; pending?: Promise<Preview> };
type LaunchOutcome = { data: LaunchResponse; evaluation: boolean } | { error: string };
const emptyCatalogue: Catalogue = { datasets: [], harnesses: [] };
const emptyConfig = initialConfig(emptyCatalogue, null);
const fieldIssues: Record<string, [fieldId: string, english: string, chinese: string]> = {
  "unknown-dataset": ["f-dataset", "Choose an available dataset.", "请选择可用的数据集。"],
  "unknown-harness": ["f-harness", "Choose an available Harness.", "请选择可用的 Harness。"],
  "version-unavailable": ["f-harness", "This library version cannot be verified.", "无法核验库中版本，请重新选择。"],
  "candidate-unavailable": ["f-harness", "This candidate is unavailable. Choose a Harness again.", "该候选不可用，请重新选择 Harness。"],
  "unsupported-task-backend": ["f-task-backend", "For OpenCode, choose Model API, Existing service URL or local vLLM.", "使用 OpenCode 时，请选择模型 API、已有服务 URL 或本地 vLLM。"],
  "service-not-ready": ["f-local-directory", "Start the service and wait for it to be ready.", "请先启动模型服务，等状态变为「已就绪」。"],
  "no-task-model": ["f-task-model", "Enter the model name.", "请输入模型名称。"],
  "bad-task-model": ["f-task-model", "Remove control characters from the model name.", "请删除模型名称中的控制字符。"],
  "no-task-url": ["f-task-base-url", "Enter the endpoint URL.", "请输入端点 URL。"],
  "bad-endpoint": ["f-task-base-url", "Use an HTTP(S) address without credentials or query parameters.", "请使用不含凭据或查询参数的 HTTP(S) 地址。"],
  "no-task-key": ["f-task-api-key", "Enter the API key.", "请输入 API 密钥。"],
  "unknown-improver": ["f-improver", "Choose a configured CLI Harness.", "请选择已配置的 CLI Harness。"],
  "editor-source": ["f-meta-source", "Choose a compatible editor connection.", "请选择支持的改进模型来源。"],
  "editor-url-invalid": ["f-meta-base-url", "Enter an HTTP(S) base URL.", "请填写有效的 HTTP(S) 服务地址。"],
  "editor-key-invalid": ["f-meta-api-key", "Check the editor API key.", "请填写有效的改进端 API 密钥。"],
  "editor-model-missing": ["f-improver-model", "Choose an editor model.", "请选择或填写改进模型。"],
  "editor-service-not-ready": ["f-editor-local-directory", "Start the editor service and wait until ready.", "请先启动改进端的 vLLM 服务，等待就绪。"],
  "editor-cli-unavailable": ["f-improver", "Install the selected CLI on the Console host or check its executable path.", "找不到可执行的改进 CLI。请在 Console 主机安装所选 CLI 或检查其路径。"],
  "editor-dsh-unavailable": ["f-improver", "Check the DSH build, HG_DSH_ROOT, HG_DSH_NODE and HG_IMPROVER_DSH_HOME.", "DSH 未就绪。请检查构建产物、HG_DSH_ROOT、HG_DSH_NODE 和 HG_IMPROVER_DSH_HOME。"],
  "editor-conflict": ["f-improver", "HG_IMPROVER conflicts with the selected CLI.", "HG_IMPROVER 与所选改进 CLI 不一致。"],
  "editor-config-invalid": ["f-improver", "Check the improver registry and CLI configuration.", "请检查改进端注册表和 CLI 配置。"],
  "editor-key-missing": ["f-improver", "Configure the CLI's own API key on the Console host.", "请在 Console 主机配置改进 CLI 自己的密钥。内置 DSH 使用 DEEPSEEK_API_KEY。"],
  "editor-codex-login": ["f-improver", "Sign in to Codex on the Console host or configure the provider credentials.", "请在 Console 主机登录 Codex，或配置其服务商凭据。"],
  "editor-model-forbidden": ["f-improver-model", "Choose a model permitted by the improver registry.", "请改用改进端注册表允许的模型。"],
  "bad-meta-model": ["f-improver-model", "Remove control characters from the model name.", "请删除模型名称中的控制字符。"],
};

export default function LaunchPage() {
  const { t } = useI18n();
  const location = useConsoleLocation();
  const candidate = location.searchParams.get("candidate");
  const version = location.searchParams.get("version");
  const baselineId = location.searchParams.get("baseline");
  const restored = useRef<string | null>(null);
  const baseline = usePollingResource<Baseline>(baselineId ? `/api/runs/${encodeURIComponent(baselineId)}/baseline` : null, 1250, {
    shouldPoll: (data, error) => !error && (!data || data.status === "running"),
  });
  const refreshHealth = useContext(RefreshRunsHealth);
  const baselineStatus = baseline.data?.status;
  useEffect(() => {
    if (baselineStatus && baselineStatus !== "running") refreshHealth?.();
  }, [baselineId, baselineStatus, refreshHealth]);
  const catalogueResource = useResource<Catalogue>("/api/launch/form");
  const [imports, setImports] = useState<string[]>([]);
  const [pickedVersion, setPickedVersion] = useState<LaunchVersion>();
  const [pendingSource, setPendingSource] = useState<HarnessSource>("builtin");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const loadedCatalogue = useMemo(() => {
    if (!catalogueResource.data) return undefined;
    const candidates = catalogueResource.data.candidates ?? [];
    // A new branch may appear in the picker after the launch form was loaded.
    const versions = catalogueResource.data.library_versions ?? [];
    const library_versions = pickedVersion && !versions.some(v => v.ref === pickedVersion.ref)
      ? [...versions, pickedVersion] : versions;
    return { ...catalogueResource.data, library_versions, candidates: [
      ...candidates, ...imports.filter(name => !candidates.some(c => c.name === name)).map(name => ({ name })),
    ] };
  }, [catalogueResource.data, imports, pickedVersion]);
  const loadError = catalogueResource.error ? launchError(catalogueResource.error) : null;
  const [loadedConfig, setConfig] = useState<LaunchConfig | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [reviewed, setReviewed] = useState<Checked | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<LaunchOutcome | null>(null);
  const [refresh, refreshPreview] = useState(0);
  const requestConfig = useRef<LaunchConfig | null>(null);
  const savedConfig = useRef<LaunchConfig | null>(null);
  const installCheck = useRef<InstallationCheck | null>(null);
  const posting = useRef(false);
  const recordingLocation = useRef(false);
  const measuredEndpoint = useRef<string | undefined>(undefined);
  const dialog = useDialog(reviewed !== null);
  const result = useRef<HTMLElement>(null);
  const catalogue = loadedCatalogue ?? emptyCatalogue;
  const config = loadedConfig ?? emptyConfig;
  const modelIssue = invalidEditorModel(catalogue, config);
  const improving = !config.record_baseline;
  const selectedCandidate = config.harness.startsWith("candidate:") ? config.harness.slice("candidate:".length) : "";
  const source = !config.harness ? pendingSource : selectedCandidate
    ? (pendingSource === "library" ? "library" : "import")
    : config.harness.startsWith("library:") ? "library" : "builtin";
  const endpointMatches = config.task_backend === "mock" || measuredEndpoint.current === undefined || config.task_base_url === measuredEndpoint.current;
  const matches = !!baseline.data && matchesEvaluation(config, baseline.data.config) && endpointMatches;
  const reusableBaseline = matches && baseline.data?.status === "ready" ? baselineId : null;
  const activeCheck = checked?.config === config ? checked : null;
  const canLaunch = Boolean(activeCheck?.payload && !modelIssue && !importing && !importError && !busy &&
    (improving ? config.method !== "none" && Number(config.rounds) > 0 && (!config.baseline_run || config.baseline_run === reusableBaseline)
      : !(matches && baseline.data?.status === "running")));

  function setCurrent(next: LaunchConfig) {
    requestConfig.current = next;
    setConfig(next);
    setChecked(null);
    setReviewed(null);
  }

  const configEdited = loadedConfig && savedConfig.current &&
    JSON.stringify(loadedConfig) !== JSON.stringify(savedConfig.current);
  useNavigationGuard(configEdited || busy || importing
    ? () => recordingLocation.current ? null : t("Leave this page and discard the unsaved launch form?", "离开此页面并丢弃未提交的启动配置？")
    : null);

  useEffect(() => {
    if (!version && candidate && requestConfig.current?.harness === "candidate:" + candidate) return;
    const next = catalogueResource.data ? initialConfig(catalogueResource.data, candidate, version) : null;
    savedConfig.current = next;
    if (next) setCurrent(next);
    else {
      requestConfig.current = null;
      setConfig(null);
      setChecked(null);
      setReviewed(null);
    }
  }, [catalogueResource.data, candidate, version]);

  useEffect(() => {
    if (!baselineId) {
      if (restored.current) {
        restored.current = null;
        measuredEndpoint.current = undefined;
        setOutcome(null);
        if (loadedConfig?.baseline_run) setCurrent({ ...loadedConfig, baseline_run: undefined });
      }
      return;
    }
    if (!loadedConfig || !baseline.data || restored.current === baselineId) return;
    restored.current = baselineId;
    const next = { ...initialConfig(catalogue, candidate), ...baseline.data.config };
    measuredEndpoint.current = next.task_base_url || undefined;
    savedConfig.current = next;
    setCurrent(next);
  }, [baselineId, baseline.data, loadedConfig, catalogue, candidate]);

  useEffect(() => {
    if (!loadedCatalogue || !loadedConfig?.harness || invalidCounts(loadedConfig).length || modelIssue) return;
    const current = loadedConfig;
    const form = loadedCatalogue;
    const fields = launchFields(form, current);
    const installation = form.installations?.[fields.harness];
    const key = JSON.stringify([fields.harness, fields.harness_mode, fields.harness_version, fields.task_backend]);
    const cache = installCheck.current?.key === key ? installCheck.current : { key };
    installCheck.current = cache;
    let disposed = false;
    function relevant() { return !disposed && requestConfig.current === current; }
    const timer = window.setTimeout(async () => {
      try {
        if (cache.pending) await cache.pending.catch(() => {});
        if (!relevant()) return;
        const { task_api_key, meta_api_key, ...publicFields } = fields;
        const request = postJson<Preview>("/api/launch/preview", {
          ...publicFields, installation_sha256: cache.sha || "", task_key_present: Boolean(task_api_key),
          ...(meta_api_key ? { meta_key_present: true } : {}),
        });
        if (installation && !cache.sha) cache.pending = request;
        let preview: Preview;
        try {
          preview = await request;
          if (cache.pending === request || relevant()) cache.sha = preview.installation?.sha256;
        } finally {
          if (cache.pending === request) delete cache.pending;
        }
        if (!relevant()) return;
        const payload = preview.preflight?.ok ? confirmedFields(form, current, preview) : null;
        setChecked({ config: current, preview, payload: payload ?? undefined });
      } catch (error) {
        if (!relevant()) return;
        const message = launchError(error);
        setChecked({ config: current, error: message.detail || message.error || "HTTP error" });
      }
    }, 220);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [loadedCatalogue, loadedConfig, refresh, modelIssue]);

  function chooseMode(evaluate: boolean) {
    if (!loadedConfig || importing || busy) return;
    setCurrent({ ...loadedConfig, record_baseline: evaluate, baseline_run: evaluate ? undefined : reusableBaseline ?? undefined });
    setOutcome(null);
  }

  function changes(patch: Partial<LaunchConfig>) {
    const current = requestConfig.current;
    if (!current) return;
    const next = { ...current, ...patch };
    if (current.baseline_run && baseline.data && (!matchesEvaluation(next, baseline.data.config) ||
        (next.task_backend !== "mock" && measuredEndpoint.current !== undefined && next.task_base_url !== measuredEndpoint.current))) {
      setCurrent({ ...next, baseline_run: undefined });
    } else setCurrent(next);
  }

  function selectHarness(harness: string, picked?: LaunchVersion) {
    setPickedVersion(picked);
    setImportError("");
    changes({ harness, harness_mode: catalogue.installations?.[harness]?.default_mode || "", harness_version: "",
      ...harnessSolver(catalogue, harness) });
    setOutcome(null);
  }

  function selectSource(next: HarnessSource) {
    setPendingSource(next);
    const defaultHarness = catalogue.defaults?.harness;
    selectHarness(next === "builtin"
      ? (defaultHarness && catalogue.harnesses.includes(defaultHarness) ? defaultHarness : catalogue.harnesses[0] || "")
      : "");
  }

  async function importArchive(file?: File) {
    if (!file || !requestConfig.current || posting.current) return;
    const issue = archiveIssue(file);
    setReviewed(null);
    setImportError("");
    if (issue) {
      setImportError(issue === "size" ? t("Archive exceeds 20 MiB.", "压缩包不能超过 20 MiB。")
        : t("Choose a tar.gz, tar or zip archive.", "请选择 tar.gz、tar 或 zip 归档。"));
      return;
    }
    const origin = window.location.href;
    posting.current = true;
    setImporting(true);
    try {
      const data = await requestJson<{ candidate: string }>("/api/harness/import", {
        method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" },
      });
      const current = requestConfig.current;
      if (!current || window.location.href !== origin) return;
      setImports(prior => [...prior, data.candidate]);
      setCurrent({ ...current, harness: "candidate:" + data.candidate, harness_mode: "", harness_version: "",
        baseline_run: undefined });
      setOutcome(null);
      recordingLocation.current = true;
      await updateConsoleQuery(params => {
        params.delete("baseline");
        params.delete("version");
        params.set("candidate", data.candidate);
      }, { replace: true });
    } catch (error) {
      setImportError(problemText(problemFrom(error), t));
    } finally {
      posting.current = false;
      recordingLocation.current = false;
      setImporting(false);
    }
  }

  function selectMethod(method: string) {
    if (!loadedConfig) return;
    const rounds = method === "none" ? 0 : config.rounds === 0 ? catalogue.defaults?.rounds || 3 : config.rounds;
    const control = catalogue.methods?.some(row => row.name === method && row.self_contained);
    changes({ method, rounds, ...(control ? { improver: "none", ...cliConnection } : {}) });
  }

  function openReview() {
    if (!canLaunch || !activeCheck?.payload || activeCheck.config !== requestConfig.current || posting.current || dialog.current?.open) return;
    setReviewed(activeCheck);
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canLaunch || posting.current || !dialog.current?.open || !reviewed?.payload || reviewed !== activeCheck ||
        reviewed.config !== requestConfig.current) return;
    const snapshot = reviewed.payload;
    const submittedUrl = window.location.href;
    posting.current = true;
    setBusy(true);
    setChecked(null);
    setReviewed(null);
    setOutcome(null);
    requestAnimationFrame(() => result.current?.focus({ preventScroll: true }));
    try {
      const data = await postJson<LaunchResponse>("/api/runs", snapshot);
      refreshHealth?.("launch");
      savedConfig.current = reviewed.config;
      setOutcome({ data, evaluation: snapshot.record_baseline });
      if (snapshot.record_baseline && data.run_id && window.location.href === submittedUrl) {
        restored.current = data.run_id;
        measuredEndpoint.current = reviewed.config.task_base_url;
        recordingLocation.current = true;
        await updateConsoleQuery(params => params.set("baseline", data.run_id!), { replace: true });
      }
    } catch (error) {
      const detail = launchError(error);
      if (detail.error === "installation-unavailable") installCheck.current = null;
      setOutcome({ error: detail.detail || detail.error || t("Could not start experiment.", "无法启动实验。") });
    } finally {
      recordingLocation.current = false;
      posting.current = false;
      setBusy(false);
      refreshPreview((value) => value + 1);
    }
  }

  function versionLabel(ref: string) {
    if (ref.startsWith("candidate:")) return ref.slice("candidate:".length);
    const version = catalogue.library_versions?.find(v => v.ref === ref);
    return version && launchVersionTitle(version, t);
  }
  function retryPreview() {
    setChecked(null);
    refreshPreview(value => value + 1);
  }

  const installing = Boolean(catalogue.installations?.[config.harness]);
  const invalid = loadedConfig && invalidCounts(loadedConfig).length > 0;
  const preview = activeCheck?.preview;
  const issueCode = preview?.preflight?.error;
  let fieldIssue: LaunchFieldIssue | undefined;
  if (modelIssue) {
    fieldIssue = { fieldId: "f-improver-model", message: t(
      "Enter just the model ID, without spaces, quotes, a URL or command flags.",
      "请只填模型 ID，去掉空格、引号、服务地址或命令行参数。") };
  } else if (issueCode && Object.hasOwn(fieldIssues, issueCode)) {
    const [fieldId, en, zh] = fieldIssues[issueCode];
    fieldIssue = { fieldId, message: t(en, zh) };
  }
  const previewError = activeCheck?.error || (preview && !preview.preflight?.ok
    ? issueCode === "no-budget-dir" ? t("The shared budget directory is not ready.", "共享预算目录尚未就绪。")
      : issueCode === "dataset-runtime-unavailable" ? t(`The runtime for ${config.dataset} is missing or invalid.`, `${config.dataset} 的运行环境未准备好或校验未通过。`)
      : issueCode === "dataset-runtime-invalid" ? t("Check the dataset runtime declaration.", "请检查数据集运行环境声明。")
      : issueCode === "loop-runtime-unavailable" ? t("Loop is not prepared and uv is missing.", "Loop 运行环境尚未准备，且缺少 uv。")
      : preview.preflight?.detail || preview.preflight?.error || t("Preflight failed.", "预检未通过。")
    : preview && !activeCheck?.payload ? t("Preflight could not bind the selected version. Check the selection and preflight again.",
      "预检未能核对所选版本。请检查所选配置后重试。") : "");
  const starting = improving ? t("Starting improvement…", "正在启动改进实验…") : t("Starting baseline evaluation…", "正在启动基线评测…");
  const preflightStatus = loadError
    ? { tone: "bad", text: `${t("Could not load the launch catalogue.", "无法读取启动目录。")} ${loadError.detail || loadError.error || "HTTP error"}` }
    : !loadedConfig ? { tone: "wait", text: t("Loading launch catalogue…", "正在读取启动目录…") }
    : busy ? { tone: "wait", text: starting }
    : importing ? { tone: "wait", text: t("Importing archive…", "正在导入归档…") }
    : importError ? { tone: "input", text: t("Check the Harness archive.", "请检查 Harness 归档。") }
    : !config.harness ? { tone: "input", text: source === "import"
      ? t("Import a Harness archive.", "请导入 Harness 归档。") : t("Select a Harness version.", "请选择一个 Harness 版本。") }
    : invalid ? { tone: "input", text: t("Check the execution budget.", "请检查执行预算。") }
    : fieldIssue ? { tone: "input", text: issueCode?.startsWith("editor-")
      ? fieldIssue.message : t("Complete the launch configuration.", "请完善启动配置。") }
    : improving && config.method === "none" ? { tone: "input", text: t("Choose an improvement method.", "请选择改进方法。") }
    : improving && !Number(config.rounds) ? { tone: "input", text: t("Choose at least one improvement round.", "请至少设置一轮改进。") }
    : previewError ? { tone: "bad", text: previewError }
    : activeCheck?.payload ? { tone: "ok", text: t("Configuration verified", "配置检查通过") }
    : { tone: "wait", text: t("Checking configuration…", "正在检查配置…") };
  const command = preview?.argv?.map((arg) => /[\s"]/.test(arg) ? JSON.stringify(arg) : arg).join(" ");
  return <>
    <StickyFormLayout sidebarLabel="launch-preflight" sidebar={<>
      <LaunchPreflight harnessLabel={versionLabel(config.harness)} {...{ config, preview, installing, preflightStatus, command, openReview, t }}
        canLaunch={canLaunch} retry={activeCheck?.error || issueCode?.startsWith("loop-runtime-") ||
          issueCode?.startsWith("dataset-runtime-") || issueCode === "no-budget-dir" ? retryPreview : undefined} />
      <section id="result" ref={result} tabIndex={-1} aria-live="polite" hidden={!outcome && !busy} className="card p-5">
        {busy && starting}
        {outcome && "error" in outcome && <div role="alert" className="error grid gap-0.5">
          <strong>{t("Launch rejected", "启动失败")}</strong><p className="text-sm">{outcome.error}</p>
        </div>}
        {outcome && "data" in outcome && <Success key={outcome.data.run_id} result={outcome.data} evaluation={outcome.evaluation} t={t} />}
      </section>
    </>}>
      {loadedConfig && <HarnessFields {...{ catalogue, config, source, selectSource, selectHarness, changes, fieldIssue, t }}
        disabled={busy || importing || Boolean(baselineId && !baseline.error && !baseline.data)}>
        <ArchiveInput chooseFile={importArchive} disabled={!loadedConfig || busy || importing} error={importError}
          selected={selectedCandidate} />
        {importing && <p role="status">{t("Importing archive…", "正在导入归档…")}</p>}
        {importError && <div className="grid justify-items-start gap-2">
          <p id="submit-file-error" role="alert" className="error">{importError}</p>
          {selectedCandidate && <button type="button" className="btn btn--sm" onClick={() => setImportError("")}>
            {t("Keep the previous Harness", "继续使用原 Harness")}</button>}
        </div>}
        {(!selectedCandidate || importError) && <ArchiveRequirements />}
      </HarnessFields>}
      <fieldset disabled={!loadedConfig || busy || importing || Boolean(baselineId && !baseline.error && !baseline.data)}
        className="card min-w-0 p-5">
        <legend className="sr-only">{t("Run mode", "运行方式")}</legend>
        <h2 className="mb-3 font-semibold">{t("Run mode", "运行方式")}</h2>
        <div className="grid gap-2 sm:grid-cols-2">
          {[
            { evaluate: true, title: t("Evaluate only", "只评测"),
              hint: t("Score this version once without improvement rounds.", "改进 0 轮，查看当前版本的总分和逐题得分。") },
            { evaluate: false, title: t("Multi-round improvement", "多轮改进"),
              hint: (improving ? config.baseline_run : reusableBaseline)
                ? t("Reuse the measured score for round 0 and run the selected method.", "复用已测分数作为第 0 轮，再按所选方法改进。")
                : t("Measure round 0 in this run, then apply the selected method.", "在本次实验中测第 0 轮，再按所选方法改进。") },
          ].map(({evaluate, title, hint}) => <label key={title}
            className="flex cursor-pointer items-start gap-3 rounded-lg border border-line bg-panel px-4 py-3 has-checked:border-accent has-checked:bg-accent-soft focus-within:outline-2 focus-within:outline-accent">
            <input type="radio" name="launch-mode" value={evaluate ? "evaluate" : "improve"} aria-label={title}
              aria-describedby={evaluate ? "evaluate-mode-hint" : "improve-mode-hint"}
              checked={config.record_baseline === evaluate} onChange={() => chooseMode(evaluate)} className="mt-1 accent-accent" />
            <span><strong className="block text-sm">{title}</strong><span className="text-sm text-muted" id={evaluate ? "evaluate-mode-hint" : "improve-mode-hint"}>{hint}</span></span>
          </label>)}
        </div>
      </fieldset>
      {baselineId && (!improving || config.baseline_run === baselineId) && <BaselineResult harnessLabel={baseline.data && versionLabel(baseline.data.config.harness)} id={baselineId} data={baseline.data} error={Boolean(baseline.error)} retry={baseline.refresh}
        matches={matches} improving={improving} disabled={importing || !!importError || busy} t={t} start={() => {
          if (baseline.data?.status === "ready" && matches && !busy) {
            chooseMode(false);
            requestAnimationFrame(() => document.getElementById("f-method")?.focus());
          }
        }} />}
      {loadError ? <EmptyState className="card" title={t("Could not load the launch catalogue.", "无法读取启动目录。")}
        actions={<button type="button" className="btn" onClick={catalogueResource.refresh}>{t("Retry", "重试")}</button>} />
        : !loadedConfig ? <Skeleton className="card" label={t("Loading launch catalogue…", "正在读取启动目录…")} />
        : <LaunchFields {...{ catalogue, config, changes, selectMethod, fieldIssue, improving, retryPreview, t }} disabled={!loadedConfig || importing} />}
    </StickyFormLayout>

    <dialog ref={dialog} id="launch-confirm-dialog" aria-labelledby="launch-confirm-title" aria-describedby="launch-confirm-description"
      onClose={() => { if (!dialog.current?.open) setReviewed(null); }}
      className="card m-auto max-h-[85vh] w-[min(42rem,calc(100%_-_2rem))] overflow-auto p-6">
      <form id="launch-confirm-form" method="dialog" className="grid gap-4" onSubmit={confirm}>
        <h2 id="launch-confirm-title" className="text-xl font-semibold">{improving ? t("Confirm improvement experiment", "确认改进实验") : t("Confirm baseline evaluation", "确认基线评测")}</h2>
        <p id="launch-confirm-description" className="text-sm">{reviewed?.config.baseline_run
          ? t("Round 0 uses the selected baseline score.", "第 0 轮将复用所选基线的实测分数。")
          : improving ? t("This run will measure the starting Harness in round 0 before applying the improvement method.", "本次实验先评测起始 Harness，得到第 0 轮分数，再按所选方法改进。")
          : t("Evaluate this version and display its scores here.", "本次只评测所选版本，完成后在此查看得分。")}</p>
        {reviewed?.preview && <div id="launch-confirm-summary">
          <PreviewScope harnessLabel={versionLabel(reviewed.config.harness)} config={reviewed.config} preview={reviewed.preview} installing={Boolean(reviewed.preview.installation)} t={t} />
        </div>}
        <div className="flex justify-end gap-2">
          <button id="launch-cancel" type="button" className="btn"
            ref={button => { if (button) button.autofocus = true; }}
            onClick={() => dialog.current?.close()}>{t("Cancel", "取消")}</button>
          <button id="launch-confirm" type="submit" className="btn btn--primary">{improving ? t("Start improvement", "启动改进实验") : t("Confirm evaluation", "确认开始评测")}</button>
        </div>
      </form>
    </dialog>
  </>;
}
