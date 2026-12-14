import { useState, type ReactNode } from "react";
import { Drawer } from "../../components/patterns/Drawer";
import { Copyable, Skeleton, Tooltip } from "../../components/primitives/Feedback";
import { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { labelMethod } from "../experiments/launch";
import { RunStatus } from "./RunTable";
import ScriptedBadge from "./ScriptedBadge";
import { LibraryLink } from "../observability/LibraryLink";
import { RecordedRound } from "../observability/VersionDetails";
import {
  activeProgress, apiRunPath, finite, formatCalls, formatCount, formatInt, formatNumber,
  metaAgentLabel, runHref,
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
const panelHead = "card-head px-4 pt-3";

function EvalPools({ detail, row, latestRound }: {
  detail: RunDetail;
  row: RunSummary;
  latestRound: number | null;
}) {
  const { t } = useI18n();
  const method = detail.method;
  const custom = method?.startsWith("custom:");
  const query = method && method !== "none" && !custom ? new URLSearchParams({ method }) : null;
  if (query && row.dataset) query.set("dataset", row.dataset);
  const result = useResource<Comparison>(query ? `/api/compare?${query}` : null, { cache: true, timeoutMs: 20_000 });
  const comparison = result.data;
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
        ) : method === "none" ? (
          <p className={note}>{t("Baseline measurement without an improvement method.", "本次仅测量基线。")}</p>
        ) : custom ? (
          <p className={note}>{t("There are no linked checkpoint evaluations for this custom method.", "该自定义方法尚无关联的检查点评测。")}</p>
        ) : result.loading ? (
          <Skeleton label={t("Loading evaluation pools…", "正在读取评测池…")} />
        ) : result.error ? (
          <p className="error text-sm" role="alert">
            {t("Could not load evaluation pools.", "无法读取评测池。")}{" "}{result.error.message}
          </p>
        ) : !point ? (
          <p className={note}>{comparison?.note || t("No pool measurements match this method.", "这个方法没有可匹配的评测池测量。")}</p>
        ) : (
          <>
            <p className="flex flex-wrap items-baseline gap-x-2">
              <span className="min-w-0 break-words text-sm font-medium">{method}</span>
              {round !== null && <span className="font-mono text-xs text-muted">r{round}</span>}
              {comparison?.study?.stamp && <span className="text-xs text-muted">{comparison.study.stamp}</span>}
              {fallback && <span className="text-xs text-muted">{t("Latest evaluated round", "最近有评测的轮次")}</span>}
            </p>
            <dl className="grid grid-cols-3 gap-2">
              {pools.map(pool => {
                const score = finite(point[pool]);
                const source = point.sources?.[pool];
                const sha = point.shas?.[pool];
                const stamp = point.stamps?.[pool];
                return (
                  <div key={pool} className="eval-cell min-w-0 rounded-md bg-inset p-2" data-pool={pool}>
                    <dt className="break-words text-xs text-muted">{pool}</dt>
                    <dd className="eval-val text-base font-semibold tabular-nums" data-empty={score == null}>
                      {formatNumber(score)}
                    </dd>
                    {source && (
                      <dd className="mt-1 min-w-0 break-all text-xs">
                        <Tooltip description={source}>
                          <a href={runHref(source)} className="underline">{t("Source", "来源")}</a>
                        </Tooltip>
                        {sha && <code className="ms-1 text-muted">{sha}</code>}
                        {stamp && stamp !== comparison?.study?.stamp && <span className="block text-muted">{stamp}</span>}
                      </dd>
                    )}
                  </div>
                );
              })}
            </dl>
            {pairedRun && pairedRun !== row.id && (
              <p className={note}>{t("Paired study", "配对实验")}{" "}
                <a className="break-all underline" href={runHref(pairedRun)}>{pairedRun}</a>
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function RoundHistory({ showRound, rounds }: { showRound: (round: number) => void; rounds: RunRound[] }) {
  const { t } = useI18n();
  return (
    <section className="card overflow-hidden p-0">
      <div className={panelHead}>
        <h3 className="font-semibold">{t("Rounds", "每轮")}</h3>
        <p className={note}>{t("Select a round to see its recorded changes and traces.", "选择轮次查看该轮的改动和轨迹。")}</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full table-auto text-sm">
          <thead className="border-b border-line bg-inset text-xs text-muted">
            <tr>
              <th scope="col" className="px-3 py-2 text-left">{t("Round", "轮次")}</th>
              <th scope="col" className="px-3 py-2 text-right">{t("Score", "分数")}</th>
              <th scope="col" className="px-3 py-2 text-left">Harness</th>
              <th scope="col" className="px-3 py-2 text-right">{t("Tasks", "题数")}</th>
              <th scope="col" className="px-3 py-2 text-right">
                <Tooltip description={t("Model calls per task in this round", "本轮每题的模型调用次数")}>
                  <span>{t("Calls / task", "调用 / 题")}</span>
                </Tooltip>
              </th>
              <th scope="col" className="px-3 py-2 text-right">Tokens</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rounds.map((point, index) => {
              const round = finite(point.round);
              const openRound = t(`Show original round ${round}`, `查看第 ${round} 轮的原始记录`);
              const scripted = point.model_in_loop === false;
              const calls = finite(point.calls_per_task);
              const totalCalls = finite(point.calls);
              const callTitle = totalCalls == null ? undefined : t(`${formatInt(totalCalls)} model calls in this round`, `本轮调用模型 ${formatInt(totalCalls)} 次`);
              return (
                <tr key={`${round ?? "unknown"}:${index}`} data-round={round ?? undefined} data-scripted={scripted}
                  className={round != null ? "cursor-pointer hover:bg-inset" : ""}
                  onClick={round != null ? event => {
                    if (event.target instanceof Element && event.target.closest("button")) return;
                    showRound(round);
                  } : undefined}>
                  <td className="whitespace-nowrap px-3 py-2 font-mono">
                    {round != null ? (
                      <button type="button" aria-label={openRound} aria-haspopup="dialog" className="underline"
                        onClick={() => showRound(round)}>r{round}</button>
                    ) : "—"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatNumber(point.score)}</td>
                  <td className="row-id px-3 py-2 font-mono">
                    {round != null && point.harness_sha ? (
                      <Tooltip description={openRound}>
                        <button type="button" tabIndex={-1} className="underline" aria-haspopup="dialog"
                          onClick={() => showRound(round)}>{point.harness_sha}</button>
                      </Tooltip>
                    ) : point.harness_sha || "—"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatInt(point.n_scored)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
                    {scripted ? <ScriptedBadge /> : callTitle ? (
                      <Tooltip description={callTitle}>
                        <span>{calls == null ? "—" : formatCalls(calls)}</span>
                      </Tooltip>
                    ) : calls == null ? "—" : formatCalls(calls)}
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

function RunFacts({ detail, row, rounds, latestRound, showRound }: {
  detail: RunDetail;
  row: RunSummary;
  rounds: RunRound[];
  latestRound: number | null;
  showRound: (round: number) => void;
}) {
  const { t } = useI18n();
  const [showLog, setShowLog] = useState(false);
  const log = useResource<LaunchLog>(row.id.startsWith("console-") ? `${apiRunPath(row.id)}/launch-log` : null,
    { enabled: showLog, timeoutMs: 20_000 });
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
  const waiting = row.status === "running" && (!curveState || curveState === "missing" || curveState === "empty");
  const noCurve = waiting
    ? t("Waiting for the first measurement…", "等待首轮评测结果…")
    : noCurveMessages[curveState ?? ""];
  const truncation = row.status === "failed" ? detail.dsh_truncation : undefined;
  const active = activeProgress(row);
  const count = active ? active.total : finite(row.n_tasks);
  const steps = finite(row.steps);
  const best = finite(row.best);
  const meta = metaAgentLabel(row, true);
  const progress = row.progress;
  let progressLabel = "—";
  if (!active && progress) {
    const round = formatInt(progress.round);
    progressLabel = progress.recorded ? t(`Last recorded round: r${round}`, `最后记录：第 ${round} 轮`)
      : t(`Round ${round}`, `第 ${round} 轮`);
    if (finite(progress.done) !== null) {
      progressLabel += t(`, ${formatInt(progress.done)} traces`, `，共 ${formatInt(progress.done)} 条轨迹`);
    }
    if (finite(progress.reused_from) !== null) {
      progressLabel += t(` (reused r${progress.reused_from})`, `（复用第 ${progress.reused_from} 轮）`);
    }
  }
  const method = detail.method;
  const methodLabel = method === "none" ? t("None (baseline only)", "无方法（只测基线）")
    : method ? labelMethod(method, t) : "—";
  const facts: [string, ReactNode][] = [
    [t("Benchmark", "基准"), <>
      <span>{row.dataset || "—"}</span>
      {(row.pool || count !== null) && <span className="block text-xs text-muted">
        {[row.pool, count === null ? null : t(`${count} tasks`, `${count} 题`)].filter(Boolean).join(", ")}
      </span>}
    </>],
    [t("Task agent", "任务智能体"), <>
      <span>{row.harness || "—"}</span>
      {(row.agent_model || steps !== null) && <span className="block text-xs text-muted">
        {[row.agent_model, steps === null ? null : t(`${steps} steps`, `${steps} 步`)].filter(Boolean).join(", ")}
      </span>}
    </>],
    [t("Improvement method", "改进方法"), methodLabel],
    [t("Meta agent", "元智能体"), meta || (row.stamp === "h0" ? t("Baseline", "基线") : "—")],
    ["Harness SHA", row.harness_sha ? <Copyable value={row.harness_sha} label={t("Copy Harness SHA", "复制 Harness SHA")} /> : "—"],
    [t("Jobs / trials", "并发 / 试验"), `${formatInt(row.jobs)} / ${formatInt(row.trials)}`],
    [t("Invalid", "无效"), formatInt(row.invalid)],
  ];
  if (!active) facts.push([t("Progress", "进度"), progressLabel]);
  facts.push([t("Updated", "更新"), row.mtime || "—"]);

  return (
    <section className="card overflow-hidden p-0">
      <header className={panelHead}>
        <div className="card-title">
          <h3 className="break-words font-semibold">{row.experiment_name || row.pretty || row.id}</h3>
          <p className="sub break-all pt-1 font-mono text-xs text-muted">
            <Copyable value={row.id} label={t("Copy run ID", "复制实验 ID")} />
          </p>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <RunStatus row={row} />
          {best !== null && row.status !== "running" && <p className="flex items-baseline gap-x-1.5">
            <span className="text-xs text-muted">{t("Best score", "最佳分数")}</span>
            <strong className="text-xl font-semibold tabular-nums">{formatNumber(best)}</strong>
          </p>}
        </div>
      </header>
      <div className="space-y-3 px-4 py-3">
        {row.status === "done" && detail.early_stop && (
          <p className={note} id="early-stop">
            {t(
              `The method stopped early after ${detail.early_stop.completed} of ${detail.early_stop.requested} improvement rounds.`,
              `改进方法主动提前结束，已完成 ${detail.early_stop.completed}/${detail.early_stop.requested} 轮改进。`,
            )}
          </p>
        )}
        {truncation && (
          <p className="error text-sm" role="alert" id="dsh-output-limit">
            {t(
              `DSH hit the output limit during round ${truncation.round} (requested ${truncation.limit} tokens). Shorten the edit or raise the limit if the model supports it.`,
              `第 ${truncation.round} 轮的 DSH 输出被截断。本次请求的上限为 ${truncation.limit} 个 token。请缩小单次改动范围，或确认模型支持后提高输出上限。`,
            )}
          </p>
        )}
        {!hasCurve && !active ? (
          <p className={note}>{noCurve || t("There are no recorded measurements for this run.", "这次实验没有可用的测量记录。")}</p>
        ) : hasCurve && scored === 0 && (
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
        <div className="flex flex-wrap gap-2">
          <LibraryLink result={row.versioning} />
          {detail.baseline_evaluation && <a className="btn" href={"/launch.html?baseline=" + encodeURIComponent(row.id)}>
            {t("Open baseline evaluation", "打开基线评测")}</a>}
          {latestRound == null ? (
            <Tooltip description={t("This run has no round to open.", "这次实验没有可查看的轮次。")}>
              <button className="btn" id="go-harness" type="button" disabled>{t("View changes", "查看改动")}</button>
            </Tooltip>
          ) : (
            <button type="button" className="btn btn--primary" id="go-harness" aria-haspopup="dialog"
              onClick={() => showRound(latestRound)}>{t("View changes", "查看改动")}</button>
          )}
          {row.id.startsWith("console-") && (
            <button id="show-launch-log" className="btn btn--ghost" type="button" aria-expanded={showLog} aria-controls="launch-log"
              onClick={() => setShowLog(open => !open)}>
              {showLog ? t("Hide launch log", "收起启动日志") : t("View launch log", "查看启动日志")}
            </button>
          )}
          <a className="btn btn--ghost" href="https://huggingface.co/datasets/Xubqpanda/HarnessGrad" target="_blank" rel="noreferrer">Hub ↗</a>
        </div>
        {row.id.startsWith("console-") && (
          <div id="launch-log" hidden={!showLog} className="rounded-md bg-inset p-3">
            {log.loading ? (
              <Skeleton label={t("Loading log…", "正在读取日志…")} />
            ) : log.error ? (
              <p className="error text-sm" role="alert">{log.error.message}</p>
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
        <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-3 gap-y-2 pt-1 text-sm">
          {facts.map(([label, value]) => (
            <div className="contents" key={label}>
              <dt className="break-words text-xs text-muted">{label}</dt>
              <dd className="break-words">{value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

export default function RunDetails({ detail }: { detail: RunDetail }) {
  const { t } = useI18n();
  const [round, showRound] = useState<number | null>(null);
  const row = detail.row;
  if (!row) return <p className="text-sm text-bad" role="alert">{t("The run record was not returned.", "接口未返回实验记录。")}</p>;

  const rounds = detail.rounds ?? [];
  const latestRound = finite(rounds[rounds.length - 1]?.round);
  return (
    <div className="grid min-w-0 gap-3">
      <RunFacts key={row.id} detail={detail} row={row} rounds={rounds} latestRound={latestRound} showRound={showRound} />
      <EvalPools detail={detail} row={row} latestRound={latestRound} />
      {rounds.length > 0 && <RoundHistory showRound={showRound} rounds={rounds} />}
      <Drawer id="run-round" open={round != null} onClose={() => showRound(null)} labelledBy="run-round-title"
        header={<h2 className="text-lg font-semibold" id="run-round-title">{t("Original round", "原始轮次")}</h2>}
        closeLabel={t("Close", "关闭")} bodyKey={round ?? "closed"}>
        {round != null && <RecordedRound run={row.id} round={round} row={row} />}
      </Drawer>
    </div>
  );
}
