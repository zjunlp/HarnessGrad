import { useState, type ReactNode } from "react";
import { Copyable, Tooltip } from "../../components/primitives/Feedback";
import type { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { labelMethod, launchError } from "./launch";
import type { LaunchConfig, LaunchLog, LaunchResponse, Preview } from "./launch";

type Translator = ReturnType<typeof useI18n>["t"];

function ScopeHelp({ label, description }: { label: string; description: string }) {
  return <Tooltip description={description}>
    <button type="button" aria-label={label}
      className="inline-grid size-5 place-items-center rounded-full text-xs text-muted hover:bg-inset hover:text-ink">
      <span aria-hidden="true">?</span>
    </button>
  </Tooltip>;
}

export function PreviewScope({ config, preview, installing, harnessLabel, t }: {
  config: LaunchConfig; preview?: Preview; installing: boolean; harnessLabel?: string; t: Translator;
}) {
  const scope = preview?.scope;
  const solverModel = scope?.solver?.model?.trim() || config.task_model?.trim() || t("Not set", "未设置");
  const editor = scope?.editor;
  const installation = preview?.installation;
  const unknown = t("Not determined", "未确定");
  const rows: [string, ReactNode][] = [
    [t("Dataset and scope", "数据集及任务范围"), [scope?.dataset || config.dataset, scope?.side, scope?.split, scope?.sampling].filter(Boolean).join(" / ")],
    [t("Solver Harness", "求解 Harness"), harnessLabel || config.harness || "—"],
    [t("Task count", "任务数"), scope?.task_count ?? unknown],
    [t("Solver model", "求解模型"), solverModel],
  ];
  if (config.task_backend === "openai") {
    const source = config.task_source === "vllm" ? t("Local vLLM", "本地 vLLM")
      : config.task_source === "url" ? t("Existing service URL", "已有服务 URL") : t("Model API", "模型 API");
    rows.push([t("Model connection", "模型连接"), source]);
  }
  if (!config.record_baseline) {
    rows.push(
      [t("Improvement method", "改进方法"), config.method === "none" ? "—" : labelMethod(config.method, t)],
      [t("Editor Harness", "改进 Harness"), editor?.improver || unknown],
      [t("Editor model source", "改进模型来源"), editor?.active === false ? "—" :
        config.meta_source === "vllm" ? t("Local vLLM", "本地 vLLM") :
        config.meta_source === "url" ? t("Existing service URL", "已有服务 URL") :
        config.meta_source === "api" ? t("Model API", "模型 API") : t("Use default settings", "使用默认配置")],
      [t("Editor model", "改进模型"), editor?.active === false ? "—" : editor?.model ||
        (editor?.improver === "codex" ? t("Codex CLI default", "Codex CLI 默认模型") : unknown)],
    );
  }
  if (installing || installation) rows.splice(2, 0, [t("Installation", "安装版本"), installation
    ? [installation.mode, installation.version, installation.verified ? "" : t("Unverified", "未验证")].filter(Boolean).join(" / ")
    : unknown]);
  const budget = [
    ...(!config.record_baseline ? [[t("Improvement rounds", "改进轮数"), scope?.rounds ?? config.rounds] as const] : []),
    [t("Concurrent jobs", "并发作业"), scope?.jobs ?? config.jobs],
  ] as const;
  return <div className="grid gap-4">
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-center gap-1">
        <p className="text-sm font-medium text-ink">{t("Execution budget", "执行预算")}</p>
        <ScopeHelp label={t("About the execution budget", "关于执行预算")}
          description={config.baseline_run
            ? t("Round 0 reuses the measured baseline. Later rounds evaluate the improved Harness.", "第 0 轮复用基线分数，后续各轮评测改进后的 Harness。")
            : !config.record_baseline ? t("Round 0 measures the starting Harness. The improvement rounds follow.", "第 0 轮评测起始 Harness，后续轮次评测改进后的版本。")
            : t("Evaluate the selected tasks. The dataset and runtime determine whether the environment or judge makes separate model calls.", "评测所选任务。环境和评分是否单独调用模型，由数据集和运行配置决定。")} />
      </div>
      <dl className={`grid gap-x-2 gap-y-1 rounded-lg bg-inset px-3 py-2.5 ${config.record_baseline ? "grid-cols-1" : "grid-cols-2"}`}>
        {budget.map(([label, value]) => <div key={label} className="min-w-0">
          <dt className="text-xs text-muted">{label}</dt>
          <dd className="text-base font-semibold tabular-nums">{value === "" ? "—" : value}</dd>
        </div>)}
      </dl>
    </div>
    <dl className="grid grid-cols-[minmax(6rem,1fr)_minmax(0,2fr)] gap-x-3 gap-y-2 text-sm">
      {rows.map(([label, value]) => <div className="contents" key={label}>
        <dt className="text-muted">{label}</dt>
        <dd className="min-w-0 [overflow-wrap:anywhere]">{value === "" ? unknown : value}</dd>
      </div>)}
    </dl>
  </div>;
}

export function Success({ result, evaluation, t }: { result: LaunchResponse; evaluation: boolean; t: Translator }) {
  const [showLog, setShowLog] = useState(false);
  const run = result.run_id || "";
  const resource = useResource<LaunchLog>(showLog && run ? `/api/runs/${encodeURIComponent(run)}/launch-log` : null);
  const loading = resource.loading || resource.refreshing;
  const { data, error } = resource;
  let log: string | null = null;
  if (loading) log = t("Reading launch log…", "正在读取启动日志…");
  else if (error) {
    const details = launchError(error);
    log = details.detail || details.error || t("Could not read launch log.", "无法读取启动日志。");
  } else if (data) {
    const note = t("Logs may contain task content. Known keys and endpoints are redacted.", "日志可能包含任务内容。已隐藏已知密钥和网址。");
    log = `${note}\n\n${data.truncated ? "…\n" : ""}${data.text || t("(Empty log)", "（空日志）")}`;
  }
  function readLog() {
    if (showLog) resource.refresh();
    else setShowLog(true);
  }
  return <div className="grid gap-3">
    <h2 className="font-semibold">{evaluation ? t("Baseline evaluation started", "基线评测已启动") : t("Improvement started", "改进实验已启动")}</h2>
    {result.experiment_name && <p className="break-words font-medium">{result.experiment_name}</p>}
    <code className="break-all text-xs text-muted">{run || "—"}</code>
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

export function LaunchPreflight({ config, preview, installing, harnessLabel, preflightStatus, command, canLaunch, openReview, retry, t }: {
  config: LaunchConfig; preview?: Preview; installing: boolean; harnessLabel?: string;
  preflightStatus: { tone: string; text: string }; command?: string; canLaunch: boolean;
  openReview: () => void; retry?: () => void; t: Translator;
}) {
  return (
    <section className="card grid gap-4 p-5" aria-labelledby="launch-preflight">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <h2 id="launch-preflight" className="text-base font-semibold">{t("Preflight", "预检")}</h2>
          <ScopeHelp label={t("About preflight", "关于预检")}
            description={t("Preflight checks configuration and declared dataset runtimes. Data, model connections and credentials are checked when used.",
              "预检核对运行配置和数据集声明的运行环境。数据文件、模型连接和鉴权在实际使用时验证。")} />
        </div>
        <button id="go" type="button" className="btn btn--primary" disabled={!canLaunch}
          aria-haspopup="dialog" onClick={openReview}>{!config.record_baseline ? t("Review improvement", "核对改进配置") : t("Start evaluation", "开始评测")}</button>
      </div>
      <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 ${retry ? "error" : ""}`}>
        <div id="state" role="status" data-tone={preflightStatus.tone}
          className="flex min-h-6 min-w-0 flex-[1_1_10rem] items-start gap-2 text-sm text-muted
            data-[tone=ok]:text-ok data-[tone=bad]:text-bad">
          <span aria-hidden="true" className="inline-grid h-5 w-4 shrink-0 place-items-center font-semibold">
            {preflightStatus.tone === "wait"
              ? <span className="size-3 animate-spin rounded-full border border-current border-r-transparent motion-reduce:animate-none" />
              : preflightStatus.tone === "ok" ? "✓" : preflightStatus.tone === "bad" ? "!" : "—"}
          </span>
          <span className="[overflow-wrap:anywhere]">{preflightStatus.text}</span>
        </div>
        {retry && <button type="button" className="btn btn--sm btn--ghost" onClick={retry}>{t("Retry", "重试")}</button>}
      </div>
      {preview?.preflight?.error === "no-budget-dir" &&
        <div id="budget-help" className="grid gap-2 text-sm">
          <p>{t("For local use, start a private Console from the checkout on a free port.",
            "本机试用可在项目根目录用空闲端口启动独立的 Console。")}</p>
          <code className="break-words">python -m console.quickstart --port 4461</code>
          <p>{t("For shared resources, set HG_CONSOLE_BUDGET_DIR to the same writable directory outside the checkout on every instance and restart.",
            "共享资源时，请为各实例配置同一个项目外可写目录 HG_CONSOLE_BUDGET_DIR，然后重启。")}</p>
        </div>}
      {preview?.preflight?.error === "dataset-runtime-unavailable" &&
        <div id="dataset-help" className="grid min-w-0 gap-2 text-sm">
          <p>{t("Activate the Console environment on the server and run the following in the project root. This may download dependencies.",
            "在运行 Console 的机器上激活对应的 Python 环境，在项目根目录执行以下命令，可能会下载依赖。")}</p>
          {preview.preflight.prepare_commands?.map(command =>
            <code key={command} className="[overflow-wrap:anywhere]">{command}</code>)}
          <p>{t("Retry after setup, or select demo to try the workflow offline.",
            "准备完成后点「重试」，也可以选择 demo 离线体验。")}</p>
        </div>}
      {preview?.preflight?.error?.startsWith("loop-runtime-") &&
        <div id="loop-help" className="grid gap-2 text-sm">
          <p>{t("Check uv and the original HG_HARNESS_RUNTIME_ROOT path. To install Loop from the checkout with downloads enabled, run",
            "请检查 uv 和原来的 HG_HARNESS_RUNTIME_ROOT 路径。如需联网准备 Loop，在项目根目录运行")}</p>
          <code className="break-words">python tools/configure_harness.py --harness base_harness/loop --fetch</code>
          <p>{t("Omit --fetch to use cached wheels. Retry after setup.", "使用本地缓存时去掉 --fetch。准备完成后点重试。")}</p>
        </div>}
      {preview?.preflight?.warning === "loop-runtime-unprepared" &&
        <p className="text-sm text-muted">{t("Loop will need to prepare its Python runtime on first use. Make the locked wheels and interpreter available locally.",
          "Loop 首次运行时需要准备 Python 环境，请确认本机备有锁定版本的依赖包和解释器。")}</p>}
      <div id="scope"><PreviewScope config={config} preview={preview} installing={installing} harnessLabel={harnessLabel} t={t} /></div>
      <details className="pt-1">
        <summary className="cursor-pointer text-sm text-muted">{t("Show generated command", "查看生成的命令")}</summary>
        <div className="mt-2 min-w-0">
          {command && <div className="mb-2 flex justify-end">
            <Copyable value={command} label={t("Copy launch command", "复制启动命令")}>
              <span className="text-xs text-muted">{t("Copy command", "复制命令")}</span>
            </Copyable>
          </div>}
          <pre id="cmd" className="max-h-32 min-h-16 overflow-auto whitespace-pre-wrap break-all rounded bg-inset p-3 text-xs">
            {command || t("The command is available after preflight.", "命令将在预检后显示。")}
          </pre>
        </div>
      </details>
    </section>
  );
}
