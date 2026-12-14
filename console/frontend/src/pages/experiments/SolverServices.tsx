import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ModelSuggestions } from "../../components/primitives/ModelSuggestions";
import { postJson } from "../../core/http";
import type { useI18n } from "../../core/preferences";
import { usePollingResource, useResource } from "../../core/resources";
import { launchError, type LaunchConfig } from "./launch";

interface Props {
  config: LaunchConfig; changes: (patch: Partial<LaunchConfig>) => void; disabled: boolean;
  t: ReturnType<typeof useI18n>["t"];
}

type Connection = "api" | "url" | undefined;

export function useModelDiscovery(source: Connection, url: string, key: string, model: string,
  select: (name: string) => void, t: Props["t"]) {
  const [models, setModels] = useState<string[]>();
  const [message, setMessage] = useState("");
  const [checking, setChecking] = useState(false);
  const canRead = !!source && /^https?:\/\/[^/?#@\s]+(?:\/[^?#\s]*)?$/i.test(url.trim());
  const accept = useEffectEvent((names: string[]) => {
    setModels(names);
    if (!model && names.length === 1) select(names[0]);
    setMessage(names.length ? t("Available models", "可选模型") + " · " + names.length
      : t("No models listed. Enter a model ID.", "服务未列出模型，可手动填写模型名。"));
  });
  const [refresh, setRefresh] = useState(0);
  const manual = useRef(false);
  useEffect(() => {
    setModels(undefined); setMessage(""); setChecking(false);
    const requested = manual.current;
    manual.current = false;
    if (!canRead || (!requested && source === "api" && !key)) return;
    const req = new AbortController();
    const timer = window.setTimeout(async () => {
      setChecking(true);
      try {
        const data = await postJson<{models: string[]}>("/api/model-service/discover",
          {url: url.trim(), key, source}, {signal: req.signal});
        if (!req.signal.aborted) accept(data.models);
      } catch {
        if (!req.signal.aborted) failed();
      } finally {
        if (!req.signal.aborted) setChecking(false);
      }
    }, requested ? 0 : 650);
    return () => { window.clearTimeout(timer); req.abort(); };
  }, [source, url, key, refresh, canRead]);
  const failed = useEffectEvent(() => {
    setModels([]);
    setMessage(t("Could not read models. Check the URL and key, or enter a model ID.", "未读到模型，请核对地址和密钥，也可手动填写模型名。"));
  });
  function read() { manual.current = true; setRefresh(n => n + 1); }
  const hint = source === "api" && !key
    ? t("Enter an API key to detect models.", "填写密钥后自动读取模型。")
    : !canRead ? t("Enter a service URL to detect models.", "填写地址后自动读取模型。") : "";
  return {models, message: message || hint, canRead, checking, read};
}

export function DiscoveryStatus({result, disabled, editor, t}: {
  result: ReturnType<typeof useModelDiscovery>; editor?: boolean; disabled: boolean; t: Props["t"];
}) {
  return <div className={"flex flex-wrap items-center gap-2 " + (editor ? "sm:mt-[26px] sm:self-start" : "sm:col-span-2")}>
    <button className="btn" type="button" id={editor ? "read-editor-models" : "read-models"}
      disabled={result.checking || !result.canRead || disabled} onClick={result.read}>
      {result.checking ? t("Reading…", "读取中…") : t("Refresh models", "刷新模型列表")}</button>
    <span className="text-sm text-muted" role="status">{result.message}</span>
  </div>;
}

interface Service {
  id?: string; state: "idle" | "starting" | "ready" | "failed"; detail?: string;
  model?: string; directory?: string; url?: string; log?: string; active_runs: number;
}
interface Host {
  root: string; directories: string[]; available: boolean; installed: boolean;
  device: string; memory: number | null; service: Service;
}

export function LocalModel({ config, changes, disabled, t, editor = false }: Props & {editor?: boolean}) {
  const endpoint = editor ? "/api/editor-model-service" : "/api/model-service";
  const host = useResource<Host>(endpoint);
  const status = usePollingResource<Service>(endpoint + "/status", 2000);
  const selected = editor ? config.meta_service_id : config.task_service_id;
  const bound = editor ? config.improver_model || config.meta_base_url : config.task_model || config.task_base_url;
  function assign(s?: Service, id = s?.id) {
    changes(editor ? {meta_service_id:id, meta_base_url:s?.url ?? "", improver_model:s?.model ?? ""}
      : {task_service_id:id, task_base_url:s?.url ?? "", task_model:s?.model ?? ""});
  }
  const [dir, setDir] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const service = status.data ?? host.data?.service;
  const active = service?.state === "ready" || service?.state === "starting";
  const bind = useEffectEvent((s: Service) => {
    if (s.state === "ready" && !selected) assign(s);
    else if (selected && s.id && s.id !== selected && bound) assign(undefined, selected);
    else if (selected && (s.state === "idle" || (s.id === selected && s.state === "failed"))) assign();
  });
  useEffect(() => { if (service) bind(service); }, [service]);
  async function action(which: "start" | "stop") {
    setPending(true); setError("");
    try {
      await postJson(endpoint + "/" + which, which === "start" ? {directory:dir} : {id:service?.id});
      status.refresh();
    } catch (err) {
      setError(launchError(err).detail || t("Service request failed.", "服务操作失败，请刷新状态后重试。"));
    } finally { setPending(false); }
  }
  const h = host.data;
  return <>
    <label className="grid min-w-0 gap-1.5 text-sm">{t("Model directory", "模型目录")}
      <ModelSuggestions id={editor ? "f-editor-local-directory" : "f-local-directory"} label={t("Model directory", "模型目录")} options={h?.directories}
        placeholder={t("Select or enter a directory", "选择或输入目录")} value={active ? service.directory || "" : dir}
        disabled={active || disabled || pending} onValueChange={setDir} />
    </label>
    <div className="grid min-w-0 gap-2 border-t border-line pt-3 text-sm sm:col-span-2">
      {h && <p className="break-all text-muted">{t("Model root", "模型根目录")} · {h.root}
        <span className="ms-3 whitespace-nowrap">GPU {h.device} · {t("memory limit", "显存上限")} {Math.round((h.memory || 0) * 100)}%</span></p>}
      {h && !h.directories.length && <p className="text-muted">{t("Enter a directory under the root, or configure the host variable",
        "可输入根目录内的模型路径，或在主机上设置")} <code>{editor ? "HG_CONSOLE_EDITOR_MODEL_ROOT" : "HG_CONSOLE_MODEL_ROOT"}</code></p>}
      {h && !h.available && <p>{h.installed ? t("Check the Linux GPU and memory settings.", "请检查 Linux 主机的 GPU 和显存配置。")
        : t("vLLM is not installed in the Console environment.", "Console 环境中未找到 vllm 命令。")}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {active ? <button type="button" className="btn" disabled={pending || disabled || service.active_runs > 0}
          onClick={() => action("stop")}>{t("Stop service", "停止服务")}</button>
          : <button id={editor ? "start-editor-model-service" : "start-model-service"} className="btn" type="button" disabled={!h?.available || !dir.trim() || pending || disabled}
            onClick={() => action("start")}>{t("Start vLLM service", "启动 vLLM 服务")}</button>}
        <span role="status">{service?.state === "starting" ? t("Loading model…", "正在加载模型…")
          : service?.state === "ready" ? t("Ready", "已就绪") : service?.state === "failed" ? t("Startup failed", "服务启动失败")
          : host.loading ? t("Reading status…", "正在读取状态…") : t("Stopped", "未启动")}</span>
      </div>
      {service?.state === "ready" && <p className="text-muted">{t("Start the experiment separately from Preflight.", "可在「预检」中单独启动实验。")}</p>}
      {service?.state === "ready" && <p className="break-all">{service.model} · <code>{service.url}</code>
        {!!service.active_runs && <span> · {t("In use by an experiment", "实验正在使用")}</span>}</p>}
      {service?.state === "ready" && selected && selected !== service.id &&
        <button type="button" className="btn justify-self-start" onClick={() =>
          assign(service)}>{t("Use this service", "使用当前服务")}</button>}
      {service?.state === "failed" && <p role="alert" className="break-all">{service.detail} {service.log}</p>}
      {(error || host.error || status.error) && <p role="alert">{error || t("Could not read service status.", "无法读取服务状态。")}</p>}
    </div>
  </>;
}
