import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { EmptyState, Skeleton } from "../../components/primitives/Feedback";
import PageHeader from "../../components/primitives/PageHeader";
import StickyFormLayout from "../../components/patterns/StickyFormLayout";
import { getJson, postJson } from "../../core/http";
import { useConsoleLocation, useNavigationGuard } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { useDialog } from "../../shell/useDialog";
import {
  confirmedFields, initialConfig, invalidCounts, launchError, launchFields,
} from "./launch";
import type { Catalogue, LaunchConfig, LaunchResponse, Preview } from "./launch";
import LaunchFields, { Field, type LaunchFieldIssue } from "./LaunchFields";
import { LaunchPreflight, PreviewScope, Success } from "./LaunchPanels";

type Payload = NonNullable<ReturnType<typeof confirmedFields>>;
type Checked = { config: LaunchConfig; preview?: Preview; payload?: Payload; error?: string };
type InstallationCheck = { key: string; sha?: string; pending?: Promise<Preview> };
type LaunchOutcome = { data: LaunchResponse } | { error: string };
const MethodEditor = lazy(() => import("./MethodEditor"));
const emptyCatalogue: Catalogue = { datasets: [], harnesses: [] };
const emptyConfig = initialConfig(emptyCatalogue, null);
const fieldIssues: Record<string, [fieldId: string, english: string, chinese: string]> = {
  "unknown-dataset": ["f-dataset", "Choose an available dataset.", "请选择可用的数据集。"],
  "unknown-harness": ["f-harness", "Choose an available Harness.", "请选择可用的 Harness。"],
  "candidate-unavailable": ["f-harness", "This candidate is unavailable. Choose a Harness again.", "该候选不可用，请重新选择 Harness。"],
  "unsupported-task-backend": ["f-task-backend", "Choose the openai backend for OpenCode.", "OpenCode 需要选择 openai 后端。"],
  "no-task-model": ["f-task-model", "Enter the model name.", "请输入模型名称。"],
  "bad-task-model": ["f-task-model", "Remove control characters from the model name.", "请删除模型名称中的控制字符。"],
  "no-task-url": ["f-task-base-url", "Enter the endpoint URL.", "请输入端点 URL。"],
  "bad-endpoint": ["f-task-base-url", "Use an HTTP(S) address without credentials or query parameters.", "请使用不含凭据或查询参数的 HTTP(S) 地址。"],
  "no-task-key": ["f-task-api-key", "Enter the API key.", "请输入 API 密钥。"],
  "unknown-improver": ["f-improver", "Choose a configured CLI Harness.", "请选择已配置的 CLI Harness。"],
  "bad-meta-model": ["f-improver-model", "Remove control characters from the model name.", "请删除模型名称中的控制字符。"],
};

export default function LaunchPage() {
  const { t } = useI18n();
  const location = useConsoleLocation();
  const candidate = location.searchParams.get("candidate");
  const catalogueResource = useResource<Catalogue>("/api/launch/form");
  const [newMethods, setNewMethods] = useState<NonNullable<Catalogue["methods"]>>([]);
  const loadedCatalogue = useMemo(() => {
    if (!catalogueResource.data || !newMethods.length) return catalogueResource.data;
    const prior = catalogueResource.data.methods ?? [];
    return {...catalogueResource.data, methods: [
      ...prior.filter((method) => !newMethods.some(({name}) => name === method.name)), ...newMethods,
    ]};
  }, [catalogueResource.data, newMethods]);
  const loadError = catalogueResource.error ? launchError(catalogueResource.error) : null;
  const [loadedConfig, setConfig] = useState<LaunchConfig | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [reviewed, setReviewed] = useState<Checked | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<LaunchOutcome | null>(null);
  const [refresh, refreshPreview] = useState(0);
  const [methodName, setMethodName] = useState("");
  const [methodSource, setMethodSource] = useState("");
  const [methodMessage, setMethodMessage] = useState("");
  const [methodBusy, setMethodBusy] = useState(false);
  const [showMethodEditor, setShowMethodEditor] = useState(false);
  const requestConfig = useRef<LaunchConfig | null>(null);
  const savedConfig = useRef<LaunchConfig | null>(null);
  const savedMethod = useRef({ name: "", source: "" });
  const installCheck = useRef<InstallationCheck | null>(null);
  const posting = useRef(false);
  const dialog = useDialog(reviewed !== null);
  const result = useRef<HTMLElement>(null);
  const catalogue = loadedCatalogue ?? emptyCatalogue;
  const config = loadedConfig ?? emptyConfig;
  const activeCheck = checked?.config === config ? checked : null;

  function setCurrent(next: LaunchConfig) {
    requestConfig.current = next;
    setConfig(next);
    setChecked(null);
    setReviewed(null);
  }

  const configEdited = loadedConfig && savedConfig.current &&
    JSON.stringify(loadedConfig) !== JSON.stringify(savedConfig.current);
  const methodEdited = methodName !== savedMethod.current.name || methodSource !== savedMethod.current.source;
  useNavigationGuard(configEdited || methodEdited || busy || methodBusy
    ? () => t("Leave this page and discard the unsaved launch form?", "离开此页面并丢弃未提交的启动配置？")
    : null);

  useEffect(() => {
    const next = catalogueResource.data ? initialConfig(catalogueResource.data, candidate) : null;
    savedConfig.current = next;
    if (next) setCurrent(next);
    else {
      requestConfig.current = null;
      setConfig(null);
      setChecked(null);
      setReviewed(null);
    }
  }, [catalogueResource.data, candidate]);

  useEffect(() => {
    if (!loadedCatalogue || !loadedConfig || invalidCounts(loadedConfig).length) return;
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
        const { task_api_key, ...publicFields } = fields;
        const request = postJson<Preview>("/api/launch/preview", {
          ...publicFields, installation_sha256: cache.sha || "", task_key_present: Boolean(task_api_key),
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
  }, [loadedCatalogue, loadedConfig, refresh]);

  function changes(patch: Partial<LaunchConfig>) {
    const current = requestConfig.current;
    if (current) setCurrent({ ...current, ...patch });
  }

  function selectMethod(method: string) {
    if (!loadedConfig) return;
    const rounds = method === "none" ? 0 : config.rounds === 0 ? catalogue.defaults?.rounds || 3 : config.rounds;
    changes({ method, rounds });
  }

  async function loadMethodTemplate() {
    if (methodBusy) return;
    setMethodBusy(true);
    setMethodMessage("");
    try {
      const data = await getJson<{source: string; error?: string}>("/api/custom-methods/template");
      if (data.error) throw new Error(data.error);
      setMethodSource(data.source);
      setMethodMessage(t("Template loaded.", "已载入模板。"));
    } catch (error) {
      const detail = launchError(error);
      setMethodMessage(detail.detail || detail.error || t("Could not load template.", "无法载入模板。"));
    } finally {
      setMethodBusy(false);
    }
  }

  async function saveMethod(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!loadedCatalogue || !methodName.trim() || !methodSource.trim() || methodBusy) return;
    setMethodBusy(true);
    setMethodMessage("");
    try {
      const created = await postJson<{name: string}>("/api/custom-methods", {name: methodName.trim(), source: methodSource});
      const name = "custom:" + created.name;
      setNewMethods((current) => [...current.filter((method) => method.name !== name), {name, self_contained: true}]);
      savedMethod.current = { name: methodName, source: methodSource };
      selectMethod(name);
      setMethodMessage(t("Saved and selected. Review its preflight before launching.", "已保存并选中。请核对预检后再启动。"));
    } catch (error) {
      const detail = launchError(error);
      setMethodMessage(detail.detail || detail.error || t("Could not save method.", "无法保存方法。"));
    } finally {
      setMethodBusy(false);
    }
  }

  function openReview() {
    if (!activeCheck?.payload || activeCheck.config !== requestConfig.current || posting.current || dialog.current?.open) return;
    setReviewed(activeCheck);
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (posting.current || !dialog.current?.open || !reviewed?.payload || reviewed !== activeCheck ||
        reviewed.config !== requestConfig.current) return;
    const snapshot = reviewed.payload;
    posting.current = true;
    setBusy(true);
    setChecked(null);
    setReviewed(null);
    setOutcome(null);
    requestAnimationFrame(() => result.current?.focus({ preventScroll: true }));
    try {
      const data = await postJson<LaunchResponse>("/api/runs", snapshot);
      savedConfig.current = reviewed.config;
      setOutcome({ data });
    } catch (error) {
      const detail = launchError(error);
      if (detail.error === "installation-unavailable") installCheck.current = null;
      setOutcome({ error: detail.detail || detail.error || t("Could not start experiment.", "无法启动实验。") });
    } finally {
      posting.current = false;
      setBusy(false);
      refreshPreview((value) => value + 1);
    }
  }

  const installing = Boolean(catalogue.installations?.[config.harness]);
  const invalid = loadedConfig && invalidCounts(loadedConfig).length > 0;
  const preview = activeCheck?.preview;
  const issueCode = preview?.preflight?.error;
  let fieldIssue: LaunchFieldIssue | undefined;
  if (issueCode && Object.hasOwn(fieldIssues, issueCode)) {
    const [fieldId, en, zh] = fieldIssues[issueCode];
    fieldIssue = { fieldId, message: t(en, zh) };
  }
  const previewError = activeCheck?.error || (preview && !preview.preflight?.ok
    ? preview.preflight?.detail || preview.preflight?.error || t("Preflight failed.", "预检未通过。")
    : preview && !activeCheck?.payload ? t("Preflight could not bind the selected version. Check the selection and preflight again.",
      "预检未能核对所选版本。请检查所选配置后重试。") : "");
  const preflightStatus = loadError
    ? { tone: "bad", text: `${t("Could not load the launch catalogue.", "无法读取启动目录。")} ${loadError.detail || loadError.error || "HTTP error"}` }
    : !loadedConfig ? { tone: "wait", text: t("Loading launch catalogue…", "正在读取启动目录…") }
    : busy ? { tone: "wait", text: t("Starting experiment…", "正在启动实验…") }
    : invalid ? { tone: "input", text: t("Check the execution budget.", "请检查执行预算。") }
    : fieldIssue ? { tone: "input", text: t("Complete the launch configuration.", "请完善启动配置。") }
    : previewError ? { tone: "bad", text: previewError }
    : activeCheck?.payload ? { tone: "ok", text: t("Configuration verified", "配置检查通过") }
    : { tone: "wait", text: t("Checking configuration…", "正在检查配置…") };
  const command = preview?.argv?.map((arg) => /[\s"]/.test(arg) ? JSON.stringify(arg) : arg).join(" ");
  return <article className="page page--centered">
    <PageHeader title={t("Launch an experiment", "启动实验")} />

    <StickyFormLayout sidebarLabel="launch-preflight" sidebar={<>
      <LaunchPreflight {...{ config, preview, installing, preflightStatus, command, openReview, t }}
        canLaunch={Boolean(activeCheck?.payload && !busy)} retry={activeCheck?.error ? () => {
          setChecked(null);
          refreshPreview(value => value + 1);
        } : undefined} />
      <section id="result" ref={result} tabIndex={-1} aria-live="polite" hidden={!outcome && !busy} className="card p-5">
        {busy && t("Starting experiment…", "正在启动实验…")}
        {outcome && "error" in outcome && <div role="alert" className="error grid gap-0.5">
          <strong>{t("Launch rejected", "启动失败")}</strong><p className="text-sm">{outcome.error}</p>
        </div>}
        {outcome && "data" in outcome && <Success key={outcome.data.run_id} result={outcome.data} t={t} />}
      </section>
    </>}>
      {loadError ? <EmptyState className="card" title={t("Could not load the launch catalogue.", "无法读取启动目录。")}
        actions={<button type="button" className="btn" onClick={catalogueResource.refresh}>{t("Retry", "重试")}</button>} />
        : !loadedConfig ? <Skeleton className="card" label={t("Loading launch catalogue…", "正在读取启动目录…")} />
        : <LaunchFields {...{ catalogue, config, changes, selectMethod, fieldIssue, t }} disabled={!loadedConfig} />}
      <details className="card p-5" onToggle={(event) => {
        if (event.currentTarget.open) setShowMethodEditor(true);
      }}>
        <summary className="cursor-pointer font-semibold">{t("Create a custom RSI method", "创建自定义 RSI 方法")}</summary>
        <form className="mt-4 grid gap-3" onSubmit={saveMethod}>
          <p className="text-sm">{t("The no-op template does not call a model or improve the Harness.", "无改动模板不会调用模型或改进 Harness。")}</p>
          <Field label={t("Method name", "方法名称")} required>
            <input id="custom-method-name" className="input" maxLength={48} value={methodName}
              onChange={(event) => setMethodName(event.target.value)} required />
          </Field>
          <button type="button" id="load-method-template" className="btn justify-self-start" disabled={!loadedCatalogue || methodBusy} onClick={loadMethodTemplate}>
            {t("Load no-op template", "载入无改动模板")}
          </button>
          <div id="custom-method-source" className="input h-56 overflow-hidden p-0">
            {showMethodEditor && <Suspense fallback={<p className="p-3" role="status">{t("Loading editor…", "正在载入编辑器…")}</p>}>
              <MethodEditor source={methodSource} change={setMethodSource} label={t("Python method source", "Python 方法源码")} />
            </Suspense>}
          </div>
          <button type="submit" id="create-method" className="btn justify-self-start"
            disabled={!loadedCatalogue || methodBusy || !methodName.trim() || !methodSource.trim()}>
            {t("Save method", "保存方法")}
          </button>
          <p id="method-create-status" role="status">{methodMessage}</p>
        </form>
      </details>
    </StickyFormLayout>

    <dialog ref={dialog} id="launch-confirm-dialog" aria-labelledby="launch-confirm-title" aria-describedby="launch-confirm-description"
      onClose={() => { if (!dialog.current?.open) setReviewed(null); }}
      className="card m-auto max-h-[85vh] w-[min(42rem,calc(100%_-_2rem))] overflow-auto p-6">
      <form id="launch-confirm-form" method="dialog" className="grid gap-4" onSubmit={confirm}>
        <h2 id="launch-confirm-title" className="text-xl font-semibold">{t("Confirm launch", "确认启动")}</h2>
        <p id="launch-confirm-description" className="text-sm">{t("The experiment starts in the background after you confirm.", "确认后，实验将在后台启动。")}</p>
        {reviewed?.preview && <div id="launch-confirm-summary">
          <PreviewScope config={reviewed.config} preview={reviewed.preview} installing={Boolean(reviewed.preview.installation)} t={t} />
        </div>}
        <div className="flex justify-end gap-2">
          <button id="launch-cancel" type="button" className="btn"
            ref={button => { if (button) button.autofocus = true; }}
            onClick={() => dialog.current?.close()}>{t("Cancel", "取消")}</button>
          <button id="launch-confirm" type="submit" className="btn btn--primary">{t("Start experiment", "启动实验")}</button>
        </div>
      </form>
    </dialog>
  </article>;
}
