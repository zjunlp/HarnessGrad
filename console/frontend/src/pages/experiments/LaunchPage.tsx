import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { ModelSuggestions } from "../../components/ModelSuggestions";
import Select from "../../components/Select";
import { getJson, postJson } from "../../core/http";
import { useConsoleLocation } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
import { useDialog } from "../../shell/useDialog";
import {
  argValue, confirmedFields, counts, editorOptions, initialConfig, invalidCount, labelMethod, launchError,
  launchFields, listedMethods,
} from "./launch";
import type { Catalogue, LaunchConfig, LaunchLog, LaunchResponse, Preview } from "./launch";

type Translator = ReturnType<typeof useI18n>["t"];
type Payload = NonNullable<ReturnType<typeof confirmedFields>>;
type Checked = { config: LaunchConfig; preview?: Preview; payload?: Payload; error?: string };
type InstallationCheck = { key: string; sha?: string; pending?: Promise<Preview> };
type LaunchOutcome = { data: LaunchResponse } | { error: string };
const MethodEditor = lazy(() => import("./MethodEditor"));
const emptyCatalogue: Catalogue = { datasets: [], harnesses: [] };
const emptyConfig = initialConfig(emptyCatalogue, null);

function Field({ label, note, children }: { label: string; note?: string; children: ReactNode }) {
  return <label className="grid min-w-0 gap-1.5 text-sm">
    <span className="font-medium">{label}</span>{children}
    {note && <small className="text-muted">{note}</small>}
  </label>;
}

function PreviewScope({ config, preview, installing, t }: {
  config: LaunchConfig; preview?: Preview; installing: boolean; t: Translator;
}) {
  const scope = preview?.scope;
  const solver = scope?.solver;
  const editor = scope?.editor;
  const installation = preview?.installation;
  const unknown = t("Not determined", "未确定");
  const slots = Number(argValue(preview?.argv, "--gpu-budget"));
  const wire = solver?.wire === "responses" ? "Responses" : solver?.wire === "chat" ? "Chat Completions" : "";
  const rows: [string, ReactNode][] = [
    [t("Dataset and scope", "数据集及任务范围"), [scope?.dataset || config.dataset, scope?.side, scope?.split, scope?.sampling].filter(Boolean).join(" / ")],
    ["Harness", config.harness],
    [t("Task count", "任务数"), scope?.task_count ?? unknown],
    [t("Budget", "执行预算"), `${t("Rounds", "轮数")} ${scope?.rounds ?? config.rounds} · ${t("Trials per task", "每题试跑")} ${scope?.trials_per_task ?? config.trials} · ${t("Concurrent jobs", "并发作业")} ${scope?.jobs ?? config.jobs}`],
    [t("Solver", "任务求解器"), [solver?.backend, solver?.model, wire].filter(Boolean).join(" / ") || unknown],
    [t("Editor", "改进器"), editor?.active === false ? t("No model editing", "不调用模型编辑") :
      [editor?.method, editor?.improver, editor?.model].filter(Boolean).join(" / ") || unknown],
  ];
  if (installing || installation) rows.splice(2, 0, [t("Installation", "安装版本"), installation
    ? [installation.mode, installation.version, installation.verified ? "" : t("Unverified", "未验证")].filter(Boolean).join(" / ")
    : unknown]);
  rows.push([t("Shared execution slots", "共享执行槽位"), Number.isInteger(slots) && slots > 0 ? slots : unknown]);
  const envNote = t("Resolved from the dataset and runtime configuration. Separate model calls may be required.",
    "由数据集和运行配置决定，可能产生独立模型调用。");
  rows.push([t("Environment and judge", "环境与评判器"), envNote]);
  return <>
    <dl className="grid grid-cols-[minmax(7rem,1fr)_minmax(0,2fr)] gap-x-4 gap-y-2 text-sm">
      {rows.map(([label, value]) => <div className="contents" key={label}>
        <dt className="text-muted">{label}</dt>
        <dd className="min-w-0 break-words">{value === "" ? unknown : value}</dd>
      </div>)}
    </dl>
    <p className="mt-4 text-sm text-muted">
      {t("Round 0 measures the selected task set. Zero improvement rounds does not mean one task.",
        "第 0 轮测量选定任务集。0 个改进轮不等于只测一题。")}
    </p>
  </>;
}

function Success({ result, t }: { result: LaunchResponse; t: Translator }) {
  const [log, setLog] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const run = result.run_id || "";
  async function readLog() {
    if (!run || loading) return;
    setLoading(true);
    setLog(t("Reading launch log…", "正在读取启动日志…"));
    try {
      const data = await getJson<LaunchLog>(`/api/runs/${encodeURIComponent(run)}/launch-log`);
      const note = t("Logs may contain task content. Known keys and endpoints are redacted.", "日志可能包含任务内容。已隐藏已知密钥和网址。");
      setLog(`${note}\n\n${data.truncated ? "…\n" : ""}${data.text || t("(Empty log)", "（空日志）")}`);
    } catch (error) {
      const details = launchError(error);
      setLog(details.detail || details.error || t("Could not read launch log.", "无法读取启动日志。"));
    } finally {
      setLoading(false);
    }
  }
  return <div className="grid gap-3">
    <h2 className="font-semibold">{t("Experiment started", "实验已启动")}</h2>
    <p>{t("The run continues in the background. Open the run for progress or read the launch log to diagnose startup.",
      "实验将在后台继续。可查看运行进度，或打开启动日志定位问题。")}</p>
    <code className="break-all">{run || "—"}</code>
    <div className="flex flex-wrap gap-2">
      {run && <a className="btn btn--primary" id="open-launched-run" href={`/index.html#/runs/${encodeURIComponent(run)}`}>
        {t("View run", "查看运行")}
      </a>}
      <button className="btn" id="show-launched-log" type="button" onClick={readLog} disabled={!run || loading}>
        {t("View launch log", "查看启动日志")}
      </button>
    </div>
    {log !== null && <pre id="launched-log" role="status" className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded p-3">{log}</pre>}
    {result.argv?.length ? <details><summary className="cursor-pointer">{t("Launch command", "本次命令")}</summary>
      <pre className="mt-2 whitespace-pre-wrap break-all">{result.argv.join(" ")}</pre>
    </details> : null}
  </div>;
}

export default function LaunchPage() {
  const { t } = useI18n();
  const location = useConsoleLocation();
  const candidate = location.searchParams.get("candidate");
  const [loadedCatalogue, setCatalogue] = useState<Catalogue | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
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

  useEffect(() => {
    const controller = new AbortController();
    requestConfig.current = null;
    setConfig(null);
    setChecked(null);
    setReviewed(null);
    setLoadError(null);
    getJson<Catalogue>("/api/launch/form", { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      setCatalogue(data);
      setCurrent(initialConfig(data, candidate));
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const message = launchError(error);
      setLoadError(message.detail || message.error || "HTTP error");
    });
    return () => controller.abort();
  }, [candidate]);

  useEffect(() => {
    if (!loadedCatalogue || !loadedConfig || invalidCount(loadedConfig)) return;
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
      setCatalogue((current) => current && {
        ...current,
        methods: [...(current.methods ?? []).filter((method) => method.name !== name), {name, self_contained: true}],
      });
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

  const base = catalogue.defaults ?? {};
  const versions = catalogue.installations?.[config.harness];
  const modes = Object.keys(versions?.modes ?? {});
  const editor = editorOptions(catalogue, config);
  const invalid = loadedConfig && invalidCount(loadedConfig);
  const preview = activeCheck?.preview;
  const previewError = activeCheck?.error || (preview && !preview.preflight?.ok
    ? preview.preflight?.detail || preview.preflight?.error || t("Preflight failed.", "预检未通过。")
    : preview && !activeCheck?.payload ? t("Preflight could not bind the selected version. Check the selection and preflight again.",
      "预检未能核对所选版本。请检查所选配置后重试。") : "");
  const preflightStatus = loadError
    ? { tone: "bad", text: `${t("Could not load the launch catalogue.", "无法读取启动目录。")} ${loadError}` }
    : !loadedConfig ? { tone: "wait", text: t("Loading launch catalogue…", "正在读取启动目录…") }
    : busy ? { tone: "wait", text: t("Starting experiment…", "正在启动实验…") }
    : invalid ? { tone: "bad", text: `${t(invalid.en, invalid.zh)} ${t("must be a whole number from", "必须为整数")} ${invalid.min}–${invalid.max}` }
    : previewError ? { tone: "bad", text: previewError }
    : activeCheck?.payload ? { tone: "ok", text: t("Configuration checks passed. Endpoint connection and authentication are not tested here.",
      "配置检查已通过。预检不会验证端点连接和身份鉴权。") }
    : { tone: "wait", text: t("Checking configuration…", "正在检查配置…") };
  const command = preview?.argv?.map((arg) => /[\s"]/.test(arg) ? JSON.stringify(arg) : arg).join(" ");
  return <article className="mx-auto grid max-w-6xl gap-5 p-5 md:p-8">
    <header>
      <h1 className="text-2xl font-semibold tracking-tight">{t("Launch an experiment", "启动实验")}</h1>
      <p className="mt-1 text-sm text-muted">{t("Choose a Harness, verify the task scope, then start a run.", "选择 Harness，核对任务范围，再启动实验。")}</p>
    </header>

    <section className="card grid gap-4 p-5" aria-labelledby="launch-target">
      <h2 id="launch-target" className="font-semibold">{t("Evaluation target", "评测目标")}</h2>
      <fieldset id="fields" disabled={!loadedConfig} className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Field label={t("Dataset", "数据集")}>
          <Select className="input" id="f-dataset" aria-label={t("Dataset", "数据集")}
            value={config.dataset} onValueChange={(dataset) => changes({dataset})}
            options={[...catalogue.datasets].sort((a, b) => Number(b.name.startsWith("authored_")) - Number(a.name.startsWith("authored_")))
              .map(({ name, kind }) => ({ value: name, label: name + (kind === "fixture" ? t(" (test fixture)", "（测试夹具）") : "") }))} />
        </Field>
        <Field label="Harness">
          <Select className="input" id="f-harness" aria-label="Harness" value={config.harness} onValueChange={(harness) => {
            changes({harness, harness_mode: catalogue.installations?.[harness]?.default_mode || "", harness_version: ""});
          }} options={[
            ...catalogue.harnesses.map((name) => ({ value: name, label: name })),
            ...(catalogue.candidates ?? []).map(({ name }) => ({ value: `candidate:${name}`, label: name + t(" (candidate)", "（候选）") })),
          ]} />
        </Field>
        {modes.length > 1 && <Field label={t("Installation mode", "安装模式")}>
          <Select className="input" id="f-harness-mode" aria-label={t("Installation mode", "安装模式")} value={config.harness_mode}
            onValueChange={(harness_mode) => changes({harness_mode, harness_version: ""})}
            options={modes.map((mode) => ({ value: mode, label: mode + (versions?.modes[mode]?.length ? "" : t(" (not installed)", "（未安装）")) }))} />
        </Field>}
        {versions && <Field label={t("Installation version", "安装版本")}>
          <Select className="input" id="f-harness-version" aria-label={t("Installation version", "安装版本")} value={config.harness_version}
            onValueChange={(harness_version) => changes({harness_version})} options={[
              { value: "", label: t("Automatic, highest verified version", "自动选择最高已验证版本") },
              ...(versions.modes[config.harness_mode] ?? []).map(({ version, verified }) =>
                ({ value: version, label: version + (verified ? "" : t(" (unverified)", "（未验证）")) })),
            ]} />
        </Field>}
      </fieldset>
    </section>

    <section className="card grid gap-4 p-5" aria-labelledby="launch-strategy">
      <h2 id="launch-strategy" className="font-semibold">{t("Solver and improvement strategy", "求解与改进策略")}</h2>
      <fieldset disabled={!loadedConfig} className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Field label={t("Solver backend", "求解后端")}>
          <Select className="input" id="f-task-backend" aria-label={t("Solver backend", "求解后端")} value={config.task_backend} onValueChange={(value) => {
            const task_backend = value === "openai" ? "openai" : "mock";
            changes({ task_backend, task_model: config.task_model === "mock" ? "" : config.task_model });
          }} options={[{ value: "mock", label: "mock" }, { value: "openai", label: "openai" }]} />
        </Field>
        <Field label={t("Solver model", "求解模型")}>
          <ModelSuggestions id="f-task-model" label={t("Solver model", "求解模型")} options={catalogue.task_models}
            value={config.task_backend === "mock" ? "mock" : config.task_model}
            disabled={config.task_backend === "mock"} onValueChange={(task_model) => changes({task_model})} />
        </Field>
        {config.task_backend === "openai" && <>
          <Field label={t("Solver base URL", "求解端点 URL")} note={base.task_base_url_reenter ?
            t("Reenter the endpoint and API key.", "请重新填写端点和密钥。") : base.task_base_url_redacted ?
            t("Configured URL is hidden.", "已隐藏配置的端点。") : undefined}>
            <input className="input" id="f-task-base-url" value={config.task_base_url} placeholder="https://…/v1"
              onChange={(event) => changes({task_base_url: event.target.value})} />
          </Field>
          <Field label={t("Solver API key", "求解 API 密钥")}>
            <input className="input" id="f-task-api-key" type="password" autoComplete="new-password" value={config.task_api_key}
              placeholder={base.task_api_key_set ? t("Configured; leave blank to keep", "已配置，留空使用已保存的密钥") : undefined}
              onChange={(event) => changes({task_api_key: event.target.value})} />
          </Field>
        </>}
        <Field label={t("Improvement method", "改进方法")}>
          <Select className="input" id="f-method" aria-label={t("Improvement method", "改进方法")} value={config.method} onValueChange={selectMethod}
            options={[
              { value: "none", label: t("No method (baseline only)", "无改进方法（只测量基线）") },
              ...listedMethods(catalogue).map(({ name }) => ({ value: name,
                label: labelMethod(name) + (name.startsWith("custom:") ? t(" (custom)", "（自定义）") : "") })),
            ]} />
        </Field>
        <Field label={t("Editor Harness", "改进器 Harness")}>
          <Select className="input" id="f-improver" aria-label={t("Editor Harness", "改进器 Harness")} value={editor.selected} disabled={editor.single}
            onValueChange={(improver) => changes({improver, improver_model: ""})} options={[
              ...(editor.allowNone ? [{ value: "none", label: "none" }]
                : editor.choices.length ? [] : [{ value: "", label: t("No CLI configured", "未配置 CLI") }]),
              ...editor.choices.map(({ name, label }) => ({ value: name, label: label || name })),
            ]} />
        </Field>
        <Field label={t("Editor model", "改进模型")}>
          <ModelSuggestions id="f-improver-model" label={t("Editor model", "改进模型")} options={catalogue.meta_models}
            disabled={editor.single || editor.selected === "none"}
            value={config.improver_model} placeholder={editor.choices.find(({name}) => name === editor.selected)?.model}
            onValueChange={(improver_model) => changes({improver_model})} />
        </Field>
      </fieldset>
    </section>

    <section className="card grid gap-4 p-5" aria-labelledby="launch-budget">
      <h2 id="launch-budget" className="font-semibold">{t("Execution budget", "执行预算")}</h2>
      <fieldset disabled={!loadedConfig} className="grid min-w-0 gap-4 sm:grid-cols-3">
        {counts.map(({key, en, zh, min, max}) => <Field key={key} label={t(en, zh)}>
          <input className="input" id={`f-${key}`} type="number" value={config[key]} min={min} max={max} step={1}
            disabled={key === "rounds" && config.method === "none"} aria-invalid={invalid?.key === key}
            onChange={(event) => changes({[key]: event.target.value === "" ? "" : Number(event.target.value)})} />
        </Field>)}
      </fieldset>
    </section>

    <section className="card grid gap-4 p-5" aria-labelledby="launch-preflight">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="launch-preflight" className="font-semibold">{t("Preflight", "预检")}</h2>
        <button id="go" type="button" className="btn btn--primary" disabled={!activeCheck?.payload || busy}
          aria-haspopup="dialog" onClick={openReview}>{t("Review and launch", "核对并启动")}</button>
      </div>
      <div id="state" role="status" data-tone={preflightStatus.tone}
        className="grid min-h-15 content-center rounded-lg border px-3 py-2 text-sm [overflow-wrap:anywhere]
          data-[tone=wait]:border-line data-[tone=wait]:bg-inset data-[tone=wait]:text-muted
          data-[tone=ok]:border-[var(--ok-line)] data-[tone=ok]:bg-[var(--ok-soft)] data-[tone=ok]:text-ok
          data-[tone=bad]:border-[var(--bad-line)] data-[tone=bad]:bg-[var(--bad-soft)] data-[tone=bad]:text-bad">
        {preflightStatus.text}
      </div>
      <div id="scope"><PreviewScope config={config} preview={preview} installing={Boolean(versions)} t={t} /></div>
      <details>
        <summary className="cursor-pointer">{t("Show generated command", "查看生成的命令")}</summary>
        <pre id="cmd" className="mt-2 h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-inset p-3 text-xs">
          {command || t("The command is available after preflight.", "命令将在预检后显示。")}
        </pre>
      </details>
    </section>

    <section id="result" ref={result} tabIndex={-1} aria-live="polite" hidden={!outcome && !busy} className="card p-5">
      {busy && t("Starting experiment…", "正在启动实验…")}
      {outcome && "error" in outcome && <p role="alert">{t("Launch rejected", "启动失败")} · {outcome.error}</p>}
      {outcome && "data" in outcome && <Success key={outcome.data.run_id} result={outcome.data} t={t} />}
    </section>

    <details className="card p-5" onToggle={(event) => {
      if (event.currentTarget.open) setShowMethodEditor(true);
    }}>
      <summary className="cursor-pointer font-semibold">{t("Create a custom RSI method", "创建自定义 RSI 方法")}</summary>
      <form className="mt-4 grid gap-3" onSubmit={saveMethod}>
        <p className="text-sm">{t("The no-op template does not call a model or improve the Harness.", "无改动模板不会调用模型或改进 Harness。")}</p>
        <Field label={t("Method name", "方法名称")}>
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

    <dialog ref={dialog} id="launch-confirm-dialog" aria-labelledby="launch-confirm-title" aria-describedby="launch-confirm-description"
      onClose={() => { if (!dialog.current?.open) setReviewed(null); }}
      className="card m-auto max-h-[85vh] w-[min(42rem,calc(100%_-_2rem))] overflow-auto p-6 backdrop:bg-black/45">
      <form id="launch-confirm-form" method="dialog" className="grid gap-4" onSubmit={confirm}>
        <h2 id="launch-confirm-title" className="text-xl font-semibold">{t("Confirm launch", "确认启动")}</h2>
        <p id="launch-confirm-description" className="text-sm">{t("The experiment starts in the background after you confirm.", "确认后，实验将在后台启动。")}</p>
        {reviewed?.preview && <div id="launch-confirm-summary">
          <PreviewScope config={reviewed.config} preview={reviewed.preview} installing={Boolean(reviewed.preview.installation)} t={t} />
        </div>}
        <div className="flex justify-end gap-2">
          <button id="launch-cancel" type="button" className="btn" autoFocus onClick={() => dialog.current?.close()}>{t("Cancel", "取消")}</button>
          <button id="launch-confirm" type="submit" className="btn btn--primary">{t("Start experiment", "启动实验")}</button>
        </div>
      </form>
    </dialog>
  </article>;
}
