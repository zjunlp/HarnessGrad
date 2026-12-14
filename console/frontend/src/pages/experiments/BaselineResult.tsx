import type { useI18n } from "../../core/preferences";
import type { LaunchConfig } from "./launch";
import { LibraryLink, type Versioning } from "../observability/LibraryLink";

export interface Baseline {
  versioning?: Versioning;
  status: "running" | "failed" | "incomplete" | "ready";
  config: Pick<LaunchConfig, "dataset" | "harness" | "harness_mode" | "harness_version" | "task_backend" |
    "task_model" | "task_source" | "task_service_id" | "task_base_url" | "sampling" | "jobs" | "trials">;
  version: string;
  score: number | null;
  tasks: Record<string, number | null>;
}

export function matchesEvaluation(config: LaunchConfig, measured: Baseline["config"]) {
  return config.dataset === measured.dataset && config.harness === measured.harness &&
    config.harness_version === measured.harness_version && config.harness_mode === measured.harness_mode &&
    config.task_source === measured.task_source && config.task_service_id === measured.task_service_id &&
    config.task_backend === measured.task_backend && config.task_model === measured.task_model &&
    config.sampling === measured.sampling && config.jobs === measured.jobs && config.trials === measured.trials;
}

export default function BaselineResult({ id, data, harnessLabel, error, retry, matches, improving, disabled, start, t }: {
  id: string; data?: Baseline; harnessLabel?: string; error: boolean; retry: () => void; matches: boolean; improving: boolean; disabled: boolean;
  start: () => void; t: ReturnType<typeof useI18n>["t"];
}) {
  const tasks = Object.entries(data?.tasks ?? {});
  return <section className="card grid gap-3 p-5" aria-labelledby="baseline-title">
    <h2 id="baseline-title" className="font-semibold">{improving ? t("Starting point · baseline results", "改进起点 · 基线结果") : t("Baseline results", "基线评测结果")}</h2>
    <a className="text-sm underline break-all" href={"/index.html#/runs/" + encodeURIComponent(id)}>{id}</a>
    {error ? <p role="alert">{t("Could not load baseline results.", "无法读取基线结果。")} <button
      className="btn btn--sm" onClick={retry}>{t("Retry", "重试")}</button></p>
      : !data || data.status === "running" ? <p role="status">{t("Evaluating…", "评测中…")}</p>
      : <>
        <p>{data.config.dataset} · {harnessLabel || data.config.harness} <code>{data.version}</code> · {data.config.task_model}</p>
        <p>{t("Score", "总分")} <strong className="tabular-nums">{data.score?.toFixed(3) ?? "—"}</strong></p>
        <LibraryLink result={data.versioning} />
        {tasks.length > 0 && <details><summary>{t("Task scores", "逐题得分")} ({tasks.length})</summary>
          <dl className="mt-2 grid max-h-64 grid-cols-[1fr_auto] gap-x-4 gap-y-1 overflow-auto text-sm">
            {tasks.map(([id, score]) => <div key={id} className="contents"><dt className="break-all">{id}</dt>
              <dd className="tabular-nums">{score?.toFixed(3) ?? t("Unmeasured", "未测得")}</dd></div>)}
          </dl></details>}
        {data.status !== "ready" ? <p role="status">{data.status === "failed"
          ? t("Evaluation failed. See the run log before retrying.", "评测失败，请查看运行日志后重试。")
          : t("This incomplete score cannot be reused for round 0.", "本次测量不完整，无法用作第 0 轮。")}</p>
          : !matches ? <p role="status">{t("The current settings differ from this measurement.", "当前配置与这次评测不一致。")}</p>
          : !improving && <button className="btn btn--primary justify-self-start" onClick={start} disabled={disabled} id="improve-baseline">
            {t("Configure improvement", "配置改进实验")}</button>}
      </>}
  </section>;
}
