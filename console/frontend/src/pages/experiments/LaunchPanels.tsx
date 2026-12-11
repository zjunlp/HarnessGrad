import { useState, type ReactNode } from "react";
import { Copyable, Tooltip } from "../../components/primitives/Feedback";
import type { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { argValue, launchError } from "./launch";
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

export function PreviewScope({ config, preview, installing, t }: {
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
    [t("Solver", "任务求解器"), <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-2">
      <span className="[overflow-wrap:anywhere]">{[solver?.backend, solver?.model].filter(Boolean).join(" / ") || unknown}</span>
      {wire && <code className="text-xs text-muted">{wire}</code>}
    </span>],
    [t("Editor", "改进器"), editor?.active === false ? t("No model editing", "不调用模型编辑") :
      [editor?.method, editor?.improver, editor?.model].filter(Boolean).join(" / ") || unknown],
  ];
  if (installing || installation) rows.splice(2, 0, [t("Installation", "安装版本"), installation
    ? [installation.mode, installation.version, installation.verified ? "" : t("Unverified", "未验证")].filter(Boolean).join(" / ")
    : unknown]);
  rows.push([t("Shared execution slots", "共享执行槽位"), Number.isInteger(slots) && slots > 0 ? slots : unknown]);
  const budget = [
    [t("Rounds", "轮数"), scope?.rounds ?? config.rounds],
    [t("Trials per task", "每题试跑"), scope?.trials_per_task ?? config.trials],
    [t("Concurrent jobs", "并发作业"), scope?.jobs ?? config.jobs],
  ] as const;
  return <div className="grid gap-4">
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-center gap-1">
        <p className="text-sm font-medium text-ink">{t("Execution budget", "执行预算")}</p>
        <ScopeHelp label={t("About the execution budget", "关于执行预算")}
          description={t("Round 0 measures the selected tasks. The dataset and runtime determine whether the environment or judge makes separate model calls.",
            "第 0 轮测量所选任务。环境和评分是否单独调用模型，由数据集和运行配置决定。")} />
      </div>
      <dl className="grid grid-cols-3 gap-x-2 gap-y-1 rounded-lg bg-inset px-3 py-2.5">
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

export function Success({ result, t }: { result: LaunchResponse; t: Translator }) {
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
    <h2 className="font-semibold">{t("Experiment started", "实验已启动")}</h2>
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

export function LaunchPreflight({ config, preview, installing, preflightStatus, command, canLaunch, openReview, retry, t }: {
  config: LaunchConfig; preview?: Preview; installing: boolean;
  preflightStatus: { tone: string; text: string }; command?: string; canLaunch: boolean;
  openReview: () => void; retry?: () => void; t: Translator;
}) {
  return (
    <section className="card grid gap-4 p-5" aria-labelledby="launch-preflight">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <h2 id="launch-preflight" className="text-base font-semibold">{t("Preflight", "预检")}</h2>
          <ScopeHelp label={t("About preflight", "关于预检")}
            description={t("Preflight checks configuration. Model connections and credentials are verified when used.",
              "预检核对运行配置。模型连接和鉴权在实际调用时验证。")} />
        </div>
        <button id="go" type="button" className="btn btn--primary" disabled={!canLaunch}
          aria-haspopup="dialog" onClick={openReview}>{t("Review and launch", "核对并启动")}</button>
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
      {preview?.preflight?.warning === "loop-runtime-unprepared" &&
        <p className="text-sm text-muted">{t("Loop will need to prepare its Python runtime on first use. Make the locked wheels and interpreter available locally.",
          "Loop 首次运行时需要准备 Python 环境，请确认本机备有锁定版本的依赖包和解释器。")}</p>}
      <div id="scope"><PreviewScope config={config} preview={preview} installing={installing} t={t} /></div>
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
