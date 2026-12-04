import { Fragment } from "react";
import MetricTile from "../../components/MetricTile";
import {
  evidenceHref, problemText, statuses, terminalSubmissionStates,
  type Submission, type SubmissionResult, type Translate,
} from "./submission";

const score = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value)
  ? value.toFixed(3)
  : "—";

function Values({ rows }: { rows: [string, string | number | null | undefined][] }) {
  return <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
    {rows.map(([name, value]) => <Fragment key={name}>
      <dt className="opacity-75">{name}</dt>
      <dd className="break-all">{value ?? "—"}</dd>
    </Fragment>)}
  </dl>;
}

function ScoredResult({ result, t }: { result: SubmissionResult; t: Translate }) {
  const cost = result.cost;
  const costRows = [
    [t("Harness tokens", "Harness token 数"), cost?.harness_tokens],
    [t("Method tokens", "方法 token 数"), cost?.method_tokens],
    [t("Model calls", "模型调用"), cost?.harness_model_calls],
    [t("Wall clock", "耗时"), cost?.wall_clock_s != null ? `${cost.wall_clock_s} s` : null],
  ] as const;
  const identities = result.identity;
  const pools = Object.entries(result.pools ?? {});
  return <>
    {!!result.warnings?.length && <div className="submit-warning rounded-md border border-[var(--warn-line)] bg-[var(--warn-soft)] p-3 text-sm text-[var(--warn)]">
      <strong>{t("Result warnings", "结果有警告")}</strong>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {result.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
      </ul>
    </div>}
    <section aria-labelledby="pool-heading" className="grid gap-3">
      <h3 id="pool-heading" className="font-semibold">{t("Pool results", "分池结果")}</h3>
      {pools.length ? <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {pools.map(([name, pool]) => <section key={name} className="submit-pool overflow-hidden rounded-lg border">
          <h4 className="border-b px-3 py-2 font-semibold">{name}</h4>
          <table className="w-full text-sm" aria-label={name}>
            <thead><tr>
              <th className="px-3 py-2 text-left">{t("Metric", "项目")}</th>
              <th className="px-3 py-2 text-right">{t("Value", "值")}</th>
            </tr></thead>
            <tbody>{([
              [t("Tasks", "题数"), pool?.n],
              [t("Measured", "已测量"), pool?.measured],
              [t("Invalid", "无效"), pool?.invalid],
              [t("Harness failures", "Harness 失败"), pool?.harness_failed],
              [t("Score", "分数"), score(pool?.score)],
            ] as const).map(([name, value]) => <tr key={name} className="border-t">
              <td className="px-3 py-1.5">{name}</td>
              <td className="px-3 py-1.5 text-right tabular-nums">{value ?? "—"}</td>
            </tr>)}</tbody>
          </table>
        </section>)}
      </div> : <p className="text-sm opacity-75">{t("The service did not return any measured pool results.", "接口没有返回已测量的分池数据。")}</p>}
    </section>
    <div className="grid gap-4 lg:grid-cols-2">
      <section className="grid content-start gap-2">
        <h3 className="font-semibold">{t("Cost", "成本")}</h3>
        <dl className="grid grid-cols-2 gap-2">
          {costRows.map(([label, value]) => <MetricTile key={label} label={label} value={value ?? "—"} />)}
        </dl>
      </section>
      <section className="grid content-start gap-2">
        <h3 className="font-semibold">{t("Identity", "身份")}</h3>
        <Values rows={[
          [t("Model", "模型"), identities?.agent_model],
          [t("Backend", "后端"), identities?.agent_backend],
          ["Harness SHA", identities?.harness_sha],
          [t("Platform SHA", "平台 SHA"), identities?.platform_content_sha],
        ]} />
      </section>
    </div>
  </>;
}

function TaskEvidence({ result, t }: { result: SubmissionResult; t: Translate }) {
  const tasks = result.per_task ?? result.tasks;
  if (!tasks?.length) return null;
  return <details className="rounded-lg border p-3">
      <summary className="cursor-pointer font-semibold">{t(`Per-task evidence (${tasks.length})`, `逐任务证据（${tasks.length} 条）`)}</summary>
      <div className="mt-3 overflow-auto">
        <table className="submit-tasks w-full text-sm">
          <thead><tr className="text-left">
            <th className="p-2">{t("Task", "任务")}</th><th className="p-2">{t("Pool", "分池")}</th>
            <th className="p-2 text-right">{t("Score", "分数")}</th><th className="p-2">{t("Status", "状态")}</th>
            <th className="p-2">{t("Evidence", "证据")}</th>
          </tr></thead>
          <tbody>{tasks.map((task, index) => {
            const href = evidenceHref(task.evidence);
            return <tr key={index} className="border-t">
              <td className="break-all p-2 font-mono">{task.task_id ?? task.id ?? "—"}</td>
              <td className="p-2">{task.pool ?? "—"}</td>
              <td className="p-2 text-right tabular-nums">{score(task.score)}</td>
              <td className="p-2">{task.status ?? (task.invalid ? "invalid" : "—")}</td>
              <td className="p-2">{href
                ? <a className="underline" href={href} target="_blank" rel="noreferrer">{t("View", "查看")}</a>
                : task.evidence ? <code className="break-all">{task.evidence}</code> : "—"}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </details>;
}

interface Props {
  data: Submission | null;
  pendingId: string | null;
  log?: string;
  t: Translate;
  openReceipt: (id: string) => void;
}

export default function SubmissionResults({ data, pendingId, log, t, openReceipt }: Props) {
  const [title, detail] = data && Object.hasOwn(statuses, data.status) ? statuses[data.status] : [
    [data?.status || "Unknown status", data?.status || "未知状态"], ["", ""],
  ] as const;
  const scenarioName = typeof data?.scenario === "string" ? data.scenario : data?.scenario?.name;
  const badge = data?.status === "scored" ? "badge--ok"
    : data?.status === "failed" || data?.status === "rejected" ? "badge--bad"
      : data?.status === "cancelled" ? "" : "badge--accent";
  const existing = data?.error?.existing_submission_id;
  const visible = Boolean(data || pendingId);
  return <section className="card grid gap-4 p-5" id="state-card" data-status={data?.status}
    data-visible={visible} hidden={!visible} aria-labelledby="submission-status-heading">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="submission-status-heading" className="text-base font-semibold">{t("Submission status", "提交状态")}</h2>
      {data && <span id="state-pill" className={`badge ${badge}`}>{t(...title)}</span>}
    </div>
    {pendingId && <p role="status" className="text-sm text-muted">{t("Reading submission…", "正在读取提交…")}</p>}
    {data && <div role="status" className="grid gap-1">
      <h3 id="state-title" className="text-xl font-semibold">{t(...title)}</h3>
      <p id="state-sub" className="text-sm opacity-75">{t(...detail)}</p>
    </div>}
    {(scenarioName || data?.submission_id) && <div id="state-line" className="flex flex-wrap items-center gap-3 text-sm">
      {scenarioName && <span className="font-medium">{scenarioName}</span>}
      {data?.submission_id && <code className="break-all">submission_id: {data.submission_id}</code>}
      {data?.queue_position != null && <span>{t(`Queue position ${data.queue_position}`, `排队位置 ${data.queue_position}`)}</span>}
    </div>}
    {data && !terminalSubmissionStates.has(data.status) && <progress id="state-progress"
      className="w-full accent-[var(--accent)]" aria-label={t("Submission in progress", "提交进行中")} />}
    {data?.error && <div id="state-error" data-visible="true" role="alert"
      className="grid gap-2 rounded-md border border-[var(--bad-line)] bg-[var(--bad-soft)] p-3 text-sm text-[var(--bad)]">
      <p className="break-words">{problemText(data.error, t)}</p>
      {existing && <button type="button" className="btn w-fit" onClick={() => openReceipt(existing)}>
        {t("View existing submission", "查看已有提交")} <code>{existing}</code>
      </button>}
    </div>}
    <div id="result-root" className="grid gap-4">
      {data?.result && <ScoredResult result={data.result} t={t} />}
      {(data?.result || data?.evidence) && <section className="grid gap-2">
        <h3 className="font-semibold">{t("Evidence links", "证据链接")}</h3>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
          {(["run_dir", "curve", "per_task", "log", "receipt"] as const).map((key) => {
            const ref = data.evidence?.[key];
            const href = evidenceHref(ref);
            return <Fragment key={key}>
              <dt className="opacity-75">{key}</dt>
              <dd className="break-all">{href
                ? <a className="underline" href={href} target="_blank" rel="noreferrer">{ref}</a>
                : ref ? <code>{ref}</code> : "—"}</dd>
            </Fragment>;
          })}
        </dl>
      </section>}
      {data?.result && <TaskEvidence result={data.result} t={t} />}
      {log !== undefined && <details className="rounded-lg border p-3">
        <summary className="cursor-pointer font-semibold">{t("View log tail", "查看日志尾部")}</summary>
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm">
          {log || t("The log is empty.", "日志为空。")}
        </pre>
      </details>}
    </div>
  </section>;
}
