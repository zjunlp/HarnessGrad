import { useState, type ReactNode } from "react";
import { Copyable, Skeleton } from "../../components/Feedback";
import { navigate } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
import ScriptedBadge from "./ScriptedBadge";
import {
  apiRunPath, finite, formatCalls, formatCount, formatInt, formatNumber,
  metaAgentLabel, runHref, useRunsJson, versionHref,
  type Numeric, type RunDetail, type RunRound, type RunSummary,
} from "./runs-data";

const pools = ["valid_unseen", "valid_seen", "valid_train"] as const;
type Pool = typeof pools[number];

type PoolRound = {
  round: Numeric;
  sources?: Partial<Record<Pool, string | null>>;
  shas?: Partial<Record<Pool, string | null>>;
  stamps?: Partial<Record<Pool, string | null>>;
} & Partial<Record<Pool, Numeric>>;

interface Comparison {
  series?: PoolRound[];
  study?: { run_id?: string | null; stamp?: string | null } | null;
  note?: string;
}

interface LaunchLog {
  text?: string;
  truncated?: boolean;
}

const note = "text-sm text-muted";
const panelHead = "card-head border-b border-line px-4 py-3";

function EvalPools({ detail, row, latestRound }: {
  detail: RunDetail;
  row: RunSummary;
  latestRound: number | null;
}) {
  const { t } = useI18n();
  const method = detail.method;
  const query = method ? new URLSearchParams({ method }) : null;
  if (query && row.dataset) query.set("dataset", row.dataset);
  const result = useRunsJson<Comparison>(query ? `/api/compare?${query}` : null);
  const comparison = result?.data;
  const measured = (comparison?.series ?? []).filter(point =>
    finite(point.round) != null && pools.some(pool => finite(point[pool]) != null),
  );
  const point = measured.find(entry => finite(entry.round) === latestRound) ?? measured[measured.length - 1];
  const round = finite(point?.round);
  const fallback = latestRound != null && round !== latestRound;
  const pairedRun = comparison?.study?.run_id;

  return (
    <section className="card overflow-hidden p-0" id="eval-pool">
      <div className={panelHead}>
        <h3 className="font-semibold">{t("Evaluation pools", "评测池")}</h3>
      </div>
      <div className="space-y-3 px-4 py-3">
        {!method ? (
          <p className={note}>{t("This run has no recorded method for matching evaluations.", "这次实验没有可用于匹配评测的已记录方法。")}</p>
        ) : !result ? (
          <Skeleton label={t("Loading evaluation pools…", "正在读取评测池…")} />
        ) : result.error ? (
          <p className="text-sm text-bad" role="alert">
            {t("Could not load evaluation pools.", "无法读取评测池。")}{" "}{result.error.message}
          </p>
        ) : !point ? (
          <p className={note}>{comparison?.note || t("No pool measurements match this method.", "这个方法没有可匹配的评测池测量。")}</p>
        ) : (
          <>
            <p className={note}>
              {method}{round == null ? "" : ` · r${round}`}
              {comparison?.study?.stamp ? ` · ${comparison.study.stamp}` : ""}
              {fallback && ` · ${t("Latest evaluated round", "最近有评测的轮次")}`}
            </p>
            <dl className="grid grid-cols-3 gap-2">
              {pools.map(pool => {
                const score = finite(point[pool]);
                const source = point.sources?.[pool];
                const sha = point.shas?.[pool];
                const stamp = point.stamps?.[pool];
                return (
                  <div key={pool} className="eval-cell min-w-0 rounded-md border border-line p-2" data-pool={pool}>
                    <dt className="break-words text-xs text-muted">{pool}</dt>
                    <dd className="eval-val text-base font-semibold tabular-nums" data-empty={score == null}>
                      {formatNumber(score)}
                    </dd>
                    {source && (
                      <dd className="mt-1 min-w-0 break-all text-xs">
                        <a href={runHref(source)} title={source} className="underline">
                          {t("Source", "来源")}
                        </a>
                        {sha ? <code> · {sha}</code> : ""}
                        {stamp && stamp !== comparison?.study?.stamp && <span className="block">{stamp}</span>}
                      </dd>
                    )}
                  </div>
                );
              })}
            </dl>
            <p className={note}>
              {t("— means no recorded measurement for that pool and round.", "— 表示该轮没有记录这个池的测量。")}
              {pairedRun && pairedRun !== row.id && (
                <>{" "}{t("Paired study", "配对实验")}{" "}<a className="break-all underline" href={runHref(pairedRun)}>{pairedRun}</a></>
              )}
            </p>
          </>
        )}
      </div>
    </section>
  );
}

function RoundHistory({ runId, rounds }: { runId: string; rounds: RunRound[] }) {
  const { t } = useI18n();
  return (
    <section className="card overflow-hidden p-0">
      <div className={panelHead}>
        <h3 className="font-semibold">{t("Rounds", "每轮")}</h3>
        <p className={note}>{t("Select a round to open its Harness version.", "选择轮次可查看对应的 Harness 版本。")}</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full table-auto text-sm">
          <thead className="border-b border-line bg-inset text-xs text-muted">
            <tr>
              <th scope="col" className="px-3 py-2 text-left">{t("Round", "轮次")}</th>
              <th scope="col" className="px-3 py-2 text-right">{t("Score", "分数")}</th>
              <th scope="col" className="px-3 py-2 text-left">Harness</th>
              <th scope="col" className="px-3 py-2 text-right">{t("Tasks", "题数")}</th>
              <th scope="col" className="px-3 py-2 text-right" title={t("Model calls per task in this round", "本轮每题的模型调用次数")}>
                {t("Calls / task", "调用 / 题")}
              </th>
              <th scope="col" className="px-3 py-2 text-right">Tokens</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rounds.map((point, index) => {
              const round = finite(point.round);
              const href = round == null ? null : versionHref(runId, round);
              const openRound = t(`Open Harness for round ${round}`, `打开第 ${round} 轮的 Harness`);
              const scripted = point.model_in_loop === false;
              const calls = finite(point.calls_per_task);
              const totalCalls = finite(point.calls);
              const callTitle = totalCalls == null ? undefined : t(`${formatInt(totalCalls)} model calls in this round`, `本轮调用模型 ${formatInt(totalCalls)} 次`);
              return (
                <tr key={`${round ?? "unknown"}:${index}`} data-round={round ?? undefined} data-scripted={scripted}
                  className={href ? "cursor-pointer hover:bg-inset" : ""}
                  onClick={href ? event => {
                    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                    if (event.target instanceof Element && event.target.closest("a")) return;
                    navigate(href);
                  } : undefined}>
                  <td className="whitespace-nowrap px-3 py-2 font-mono">
                    {href ? (
                      <a href={href} aria-label={openRound} className="underline">r{round}</a>
                    ) : "—"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatNumber(point.score)}</td>
                  <td className="row-id px-3 py-2 font-mono">
                    {href && point.harness_sha ? (
                      <a href={href} tabIndex={-1} title={openRound} className="underline">{point.harness_sha}</a>
                    ) : point.harness_sha || "—"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatInt(point.n_scored)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums" title={scripted ? undefined : callTitle}>
                    {scripted ? <ScriptedBadge /> : calls == null ? "—" : formatCalls(calls)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatCount(point.tokens)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function RunFacts({ detail, row, rounds, latestRound }: {
  detail: RunDetail;
  row: RunSummary;
  rounds: RunRound[];
  latestRound: number | null;
}) {
  const { t } = useI18n();
  const [showLog, setShowLog] = useState(false);
  const log = useRunsJson<LaunchLog>(showLog ? `${apiRunPath(row.id)}/launch-log` : null);
  const curveErrors = finite(detail.curve_errors ?? row.curve_errors);
  const badPoints = finite(detail.bad_points);
  const scored = rounds.filter(point => finite(point.score) != null).length;
  const hasCurve = row.has_curve !== false && rounds.length > 0;
  const curveState = detail.curve_state ?? row.curve_state;
  const noCurveMessages: Partial<Record<string, string>> = {
    missing: t("The measurement file is missing.", "测量文件不存在。"),
    empty: t("The measurement file is empty.", "测量文件为空。"),
    unparseable: t("The measurements could not be parsed.", "无法解析测量数据。"),
    unreadable: t("The measurement file could not be read.", "无法读取测量文件。"),
  };
  const noCurve = noCurveMessages[curveState ?? ""];
  const count = finite(row.n_tasks);
  const steps = finite(row.steps);
  const meta = metaAgentLabel(row, true);
  const facts: [string, ReactNode][] = [
    [t("Benchmark", "基准"), `${row.dataset || "—"} · ${row.pool || "—"} · ${count == null ? "—" : t(`${count} tasks`, `${count} 题`)}`],
    [t("Task agent", "任务智能体"), `${row.harness || "—"} · ${row.agent_model || "—"}${steps == null ? "" : t(` · ${steps} steps`, ` · ${steps} 步`)}`],
    [t("Meta agent", "元智能体"), meta || (row.stamp === "h0" ? t("Baseline", "基线") : "—")],
    ["Harness SHA", row.harness_sha ? <Copyable value={row.harness_sha} label={t("Copy Harness SHA", "复制 Harness SHA")} /> : "—"],
    [t("Jobs / trials", "并发 / 试验"), `${formatInt(row.jobs)} / ${formatInt(row.trials)}`],
    [t("Invalid", "无效"), formatInt(row.invalid)],
    [t("Progress", "进度"), row.progress ? t(`r${formatInt(row.progress.round)} · ${formatInt(row.progress.done)} traces`, `第 ${formatInt(row.progress.round)} 轮 · ${formatInt(row.progress.done)} 条轨迹`) : "—"],
    [t("Updated", "更新"), row.mtime || "—"],
  ];

  return (
    <section className="card overflow-hidden p-0">
      <header className={panelHead}>
        <div className="card-title">
          <h3 className="break-words font-semibold">{row.pretty || row.id}</h3>
          <p className="sub break-all pt-1 font-mono text-xs text-muted">
            <Copyable value={row.id} label={t("Copy run ID", "复制实验 ID")} />
          </p>
        </div>
      </header>
      <div className="space-y-3 px-4 py-3">
        {!hasCurve ? (
          <p className={note}>{noCurve || t("There are no recorded measurements for this run.", "这次实验没有可用的测量记录。")}</p>
        ) : scored === 0 && (
          <p className={note}>{t("No recorded round has a score.", "已记录的轮次都没有分数。")}</p>
        )}
        {curveErrors != null && curveErrors > 0 && (
          <p className={note}>{t(`Skipped ${curveErrors} malformed lines in curve.jsonl.`, `已跳过 curve.jsonl 中 ${curveErrors} 行无法解析的数据。`)}</p>
        )}
        {badPoints != null && badPoints > 0 && (
          <p className={note}>{t(`${badPoints} measurements had no valid round number.`, `${badPoints} 个测点没有有效轮次编号。`)}</p>
        )}
        {row.model_in_loop === false && (
          <p className={note}>{t("The latest round used a scripted Harness and made zero model calls.", "最新一轮使用了脚本化 Harness，模型调用次数为零。")}</p>
        )}
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
          {facts.map(([label, value]) => (
            <div className="contents" key={label}>
              <dt className="text-muted">{label}</dt>
              <dd className="break-words">{value}</dd>
            </div>
          ))}
        </dl>
        <div className="flex flex-wrap gap-2">
          {latestRound == null ? (
            <button className="btn" id="go-harness" type="button" disabled
              title={t("This run has no round to open.", "这次实验没有可查看的轮次。")}>
              {t("View changes", "查看改动")}
            </button>
          ) : (
            <a className="btn" id="go-harness" href={versionHref(row.id, latestRound)}>{t("View changes", "查看改动")}</a>
          )}
          {row.id.startsWith("console-") && (
            <button id="show-launch-log" className="btn" type="button" aria-expanded={showLog} aria-controls="launch-log"
              onClick={() => setShowLog(open => !open)}>
              {showLog ? t("Hide launch log", "收起启动日志") : t("View launch log", "查看启动日志")}
            </button>
          )}
          <a className="btn" href="https://huggingface.co/datasets/Xubqpanda/HarnessGrad" target="_blank" rel="noreferrer">Hub ↗</a>
        </div>
        {row.id.startsWith("console-") && (
          <div id="launch-log" hidden={!showLog} className="rounded-md border border-line p-3">
            {!log ? (
              <Skeleton label={t("Loading log…", "正在读取日志…")} />
            ) : log.error ? (
              <p className="text-sm text-bad" role="alert">{log.error.message}</p>
            ) : (
              <>
                <p className={note}>{t("The log may contain task content. Known keys and URLs are hidden.", "日志可能包含任务内容。已隐藏已知密钥和网址。")}</p>
                <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">
                  {log.data?.truncated ? "…\n" : ""}{log.data?.text || t("Empty log", "空日志")}
                </pre>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

export default function RunDetails({ detail }: { detail: RunDetail }) {
  const { t } = useI18n();
  const row = detail.row;
  if (!row) return <p className="text-sm text-bad" role="alert">{t("The run record was not returned.", "接口未返回实验记录。")}</p>;

  const rounds = detail.rounds ?? [];
  const latestRound = finite(rounds[rounds.length - 1]?.round);
  return (
    <div className="grid min-w-0 gap-3">
      <RunFacts key={row.id} detail={detail} row={row} rounds={rounds} latestRound={latestRound} />
      <EvalPools detail={detail} row={row} latestRound={latestRound} />
      {rounds.length > 0 && <RoundHistory runId={row.id} rounds={rounds} />}
    </div>
  );
}
