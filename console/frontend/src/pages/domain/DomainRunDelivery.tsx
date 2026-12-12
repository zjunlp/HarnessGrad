import { useCallback, useEffect, useRef, useState } from "react";
import { Copyable } from "../../components/primitives/Feedback";
import { ApiError, asRecord, getJson, postJson } from "../../core/http";
import { useI18n } from "../../core/preferences";
import { useDomainText, type DomainCopyKey } from "./copy";
import { apiRunPath, formatNumber, type FrozenOutcome, type RunPluginBundle } from "./model";

const stoppingReasons: Record<NonNullable<FrozenOutcome["stop_basis"]>, DomainCopyKey> = {
  target_met: "stopTargetMet",
  scope_complete: "stopScopeComplete",
  no_supported_plan: "stopNoSupportedPlan",
  statistical_limit: "stopStatisticalLimit",
};

export function FrozenOutcomeCard({ outcome, cliVersion }: { outcome: FrozenOutcome; cliVersion?: string | null }) {
  const { language, tx } = useDomainText();
  const { base_harness: base, plugin_changes: changes, target, target_met, stop_basis: reason } = outcome;
  const groups: [DomainCopyKey, string[]][] = changes ? [
    ["addedPlugins", changes.added],
    ["modifiedPlugins", changes.modified.map(change => change.from + " → " + change.to)],
    ["removedPlugins", changes.removed],
  ] : [];
  if (!reason && typeof target !== "number" && !base && !changes) return null;

  return <section aria-labelledby="domain-result-heading" className="grid min-w-0 gap-3">
    <h3 id="domain-result-heading" className="font-semibold">{tx("frozenOutcome")}</h3>
    {changes && <div className="grid gap-2 text-sm">
      <h4 className="font-medium">{tx("pluginChanges")}</h4>
      {groups.some(([, refs]) => refs.length) ? <dl className="grid gap-2">
        {groups.filter(([, refs]) => refs.length).map(([label, refs]) => <div key={label}>
          <dt className="text-xs text-muted">{tx(label)} ({formatNumber(refs.length, language)})</dt>
          <dd><ul className="mt-0.5 grid gap-1 font-mono text-xs [overflow-wrap:anywhere]">
            {refs.map(ref => <li key={ref}>{ref}</li>)}
          </ul></dd>
        </div>)}
      </dl> : <p className="text-sm text-muted">{tx("noPluginChanges")}</p>}
    </div>}
    <dl className="domain-delivery-details grid gap-3 text-sm">
      {reason && <div>
        <dt className="text-xs text-muted">{tx("frozenStopBasis")}</dt>
        <dd>{tx(stoppingReasons[reason])}</dd>
      </div>}
      {typeof target === "number" && <div>
        <dt className="text-xs text-muted">{tx("frozenTarget")}</dt>
        <dd className="flex flex-wrap items-baseline gap-2">
          <span className="font-semibold tabular-nums">{formatNumber(target, language, true)}</span>
          {typeof target_met === "boolean" && <span className={target_met ? "text-xs text-ok" : "text-xs text-muted"}>
            {tx(target_met ? "frozenTargetMet" : "frozenTargetMissed")}
          </span>}
        </dd>
      </div>}
      {base && <div>
        <dt className="text-xs text-muted">{tx("frozenBase")}</dt>
        <dd className="break-words">
          {base.name === "codex" ? <>
            Codex{cliVersion && " " + cliVersion}
            {base.version && <span className="ms-1">({tx("adapter")} {base.version})</span>}
          </> : base.name + (base.version ? " " + base.version : "")}
          {base.sha256 && <span className="ms-2 font-mono">
            <Copyable label={tx("frozenBase")} value={base.sha256}>{base.sha256.slice(0, 12)}</Copyable>
          </span>}
        </dd>
        <dd className="text-xs text-muted">{tx("frozenBaseHint")}</dd>
      </div>}
    </dl>
  </section>;
}

const bundleFailureLabels: Record<NonNullable<RunPluginBundle["reason"]>, DomainCopyKey> = {
  archive_invalid: "invalidPluginPackage",
  manifest_invalid: "invalidPluginManifest",
  pin_unavailable: "missingPluginPin",
  pin_invalid: "invalidPluginPin",
  storage_unavailable: "pluginDeliveryStorage",
};

export function PluginBundle({ bundle, runId, busy, disabled, onRetry, onRefresh }: {
  bundle: RunPluginBundle;
  runId: string;
  busy: boolean;
  disabled: boolean;
  onRetry: () => void;
  onRefresh: () => void;
}) {
  const { tx } = useDomainText();
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const ready = bundle.status === "ready";
  const libraryPending = bundle.library_status === "pending";
  const canRetry = !ready || libraryPending;
  const downloadPath = `${apiRunPath(runId)}/plugin-bundle`;
  const unavailable = bundle.reason ? tx(bundleFailureLabels[bundle.reason]).replace("{ref}", bundle.ref ?? "")
    : bundle.ref ? tx("missingPluginPackage").replace("{ref}", bundle.ref) : null;

  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setDownloading(true);
    setDownloadError(false);
    try {
      const response = await fetch(downloadPath, { signal: controller.signal });
      if (!response.ok) throw new ApiError(response.status, null);
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `harnessgrad-plugins-${runId}.zip`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch {
      if (!controller.signal.aborted) {
        setDownloadError(true);
        onRefresh();
      }
    } finally {
      if (!controller.signal.aborted) setDownloading(false);
      request.current = null;
    }
  }

  return <section aria-labelledby="domain-plugin-bundle-heading" aria-busy={busy || downloading}
    className="domain-delivery-bundle" data-ready={ready}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id="domain-plugin-bundle-heading" className="font-semibold">{tx("pluginBundle")}</h3>
      <span className={ready ? "badge badge--ok" : "badge badge--warn"} role="status">
        {tx(ready ? "bundleReady" : "bundleUnavailable")}
      </span>
    </div>
    {!ready && unavailable && <p className="break-words text-sm text-muted">{unavailable}</p>}
    {ready && downloadError && <p role="alert" className="error break-words text-sm">{tx("pluginDownloadFailed")}</p>}
    {libraryPending && <p className="text-sm text-muted">{tx("pluginLibraryUpdatePending")}</p>}
    <div className="flex flex-wrap items-center gap-2">
      {ready && <a className="btn btn--primary" href={downloadPath} download aria-disabled={downloading || undefined}
        onClick={event => { event.preventDefault(); void download(); }}>
        {tx(downloading ? "downloadingPluginBundle" : "downloadPluginBundle")}</a>}
      {canRetry && <button type="button" className="btn" disabled={disabled || downloading}
        onClick={() => { setDownloadError(false); onRetry(); }}>
        {tx(busy ? "retryingPluginBundle" : ready ? "retryLibraryUpdate" : "retryPluginBundle")}
      </button>}
    </div>
  </section>;
}

type DomainFrontendStatus = {
  run_id: string;
  codex_compatible: boolean;
  webui_built: boolean;
  generator_ready: boolean;
  profile: {
    workbench_id: string;
    title: string;
    pattern: string;
    skills: { name: string; description: string }[];
    mcp_servers: { name: string; transport: string }[];
  };
  generation: {
    status: "idle" | "generating" | "ready" | "failed";
    mode?: string | null;
    workbench_key?: string | null;
    error?: string | null;
  };
  prepared: boolean;
  live: {
    running: boolean;
    url?: string;
    port?: number;
    workbench_key?: string | null;
  };
};

export function DomainFrontendCard({ runId }: { runId: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<DomainFrontendStatus | null>(null);
  const [mode, setMode] = useState<"scaffold" | "codex">("scaffold");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const basePath = apiRunPath(runId);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await getJson<DomainFrontendStatus>(`${basePath}/frontend`, { signal });
      setState(data);
      setError(null);
    } catch (err) {
      if (signal?.aborted) return;
      if (err instanceof ApiError) {
        const detail = asRecord(err.payload)?.detail;
        setError(typeof detail === "string" ? detail : err.message);
      } else {
        setError(t("Failed to load domain frontend status.", "读取领域前端状态失败。"));
      }
    }
  }, [basePath, t]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const generating = state?.generation.status === "generating";
  useEffect(() => {
    if (!generating) return;
    const timer = window.setInterval(() => void load(), 1_500);
    return () => window.clearInterval(timer);
  }, [generating, load]);

  async function triggerGenerate() {
    setBusy(true);
    setError(null);
    try {
      await postJson(`${basePath}/frontend-generate`, { mode });
      await load();
    } catch (err) {
      const detail = err instanceof ApiError ? asRecord(err.payload)?.detail : null;
      setError(typeof detail === "string" ? detail : t("Frontend generation failed.", "生成领域前端失败。"));
    } finally {
      setBusy(false);
    }
  }

  async function triggerLaunch() {
    setBusy(true);
    setError(null);
    try {
      await postJson(`${basePath}/frontend-launch`, {});
      await load();
    } catch (err) {
      const detail = err instanceof ApiError ? asRecord(err.payload)?.detail : null;
      setError(typeof detail === "string" ? detail : t("Failed to launch domain WebUI.", "启动领域前端工作台失败。"));
    } finally {
      setBusy(false);
    }
  }

  async function triggerStop() {
    setBusy(true);
    setError(null);
    try {
      await postJson(`${basePath}/frontend-stop`, {});
      await load();
    } catch (err) {
      const detail = err instanceof ApiError ? asRecord(err.payload)?.detail : null;
      setError(typeof detail === "string" ? detail : t("Failed to stop domain WebUI.", "停止领域前端工作台失败。"));
    } finally {
      setBusy(false);
    }
  }

  if (!state && !error) return null;

  const ready = Boolean(state?.prepared && state.generation.status === "ready");
  const running = Boolean(state?.live.running && state.live.url);
  const badgeClass = running ? "badge badge--ok" : ready ? "badge badge--ok" : generating ? "badge badge--warn" : "badge";
  const badgeLabel = running
    ? t("WebUI running", "工作台运行中")
    : generating
      ? t("Generating", "正在生成")
      : ready
        ? t("Workbench ready", "工作台已就绪")
        : t("Not generated", "尚未生成");

  return <section aria-labelledby="domain-frontend-heading" aria-busy={busy || generating}
    className="domain-delivery-bundle" data-ready={ready || running}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id="domain-frontend-heading" className="font-semibold">
        {t("Step 2: Domain Frontend Workbench", "第二步：专属领域前端工作台")}
      </h3>
      <span className={badgeClass} role="status">{badgeLabel}</span>
    </div>
    {state && <div className="grid gap-1 text-sm text-muted">
      <p>
        {t(
          `Pattern: ${state.profile.pattern} · Skills: ${state.profile.skills.length} · MCP servers: ${state.profile.mcp_servers.length}`,
          `推荐模式：${state.profile.pattern} · 已装 Skill：${state.profile.skills.length} · MCP 服务：${state.profile.mcp_servers.length}`,
        )}
      </p>
      {state.generation.workbench_key && <p className="font-mono text-xs">
        {t("Installed sidebar", "已装配侧栏")}: {state.generation.workbench_key}
      </p>}
      {!state.codex_compatible && <p className="text-xs">
        {t(
          "This frozen candidate is not a Codex base harness; codex-webui-lite requires a Codex adapter.",
          "当前冻结候选不是 Codex 底座，接入 codex-webui-lite 需要 Codex 适配器。",
        )}
      </p>}
      {!state.webui_built && state.codex_compatible && <p className="text-xs">
        {t(
          "Build codex-webui-lite (`npm --prefix codex-webui-lite run build`) before launching.",
          "启动前请先构建 codex-webui-lite（`npm --prefix codex-webui-lite run build`）。",
        )}
      </p>}
    </div>}
    {(error || state?.generation.error) && <p role="alert" className="error break-words text-sm">
      {error || state?.generation.error}
    </p>}
    {state?.codex_compatible && <div className="flex flex-wrap items-center gap-2">
      <select aria-label={t("Frontend generation mode", "前端生成方式")} className="input"
        value={mode} disabled={busy || generating}
        onChange={event => setMode(event.target.value as "scaffold" | "codex")}>
        <option value="scaffold">{t("Fast domain scaffold", "快速领域脚手架")}</option>
        <option value="codex">{t("Codex bespoke sidebar ($codex-workbench-sidebar)", "Codex 深度定制侧栏")}</option>
      </select>
      <button type="button" className="btn" disabled={busy || generating || !state.generator_ready}
        onClick={() => void triggerGenerate()}>
        {generating
          ? t("Generating workbench…", "正在生成工作台…")
          : ready
            ? t("Regenerate workbench", "重新生成工作台")
            : t("Generate workbench", "生成专属前端")}
      </button>
      {ready && !running && <button type="button" className="btn btn--primary"
        disabled={busy || !state.webui_built} onClick={() => void triggerLaunch()}>
        {t("Launch domain WebUI", "启动领域工作台")}
      </button>}
      {running && state.live.url && <>
        <a className="btn btn--primary" href={state.live.url} target="_blank" rel="noopener noreferrer">
          {t("Open domain WebUI", "打开领域工作台")}
        </a>
        <button type="button" className="btn" disabled={busy} onClick={() => void triggerStop()}>
          {t("Stop WebUI", "停止工作台")}
        </button>
      </>}
    </div>}
  </section>;
}
