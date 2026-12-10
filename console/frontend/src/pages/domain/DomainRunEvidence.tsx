import { useState, type ReactNode } from "react";
import { Skeleton } from "../../components/primitives/Feedback";
import SegmentedControl from "../../components/primitives/SegmentedControl";
import { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { comparisonReasons, useDomainText } from "./copy";
import { apiRunPath, formatNumber, type Comparison, type RunDetail } from "./model";

type EvidencePage<T> = { rows: T[]; next_page: number | null };
type TaskSplit = "train" | "validation";
type TaskDescription = { number: number; kind: "text" | "files"; prompts: string[] };
type FormatMetric = (value?: number | null, percent?: boolean) => string;

function PagedEvidence<T>({ url, active, render }: {
  url: string;
  active: boolean;
  render: (rows: T[]) => ReactNode;
}) {
  const { tx } = useDomainText();
  const { t } = useI18n();
  const [page, setPage] = useState(1);
  const read = useResource<EvidencePage<T>>(url + "&page=" + page, { enabled: active });
  const view = read.data ?? read.previous?.data;
  const nextPage = read.data?.next_page;

  return <div className="grid gap-3" aria-busy={read.loading || read.refreshing}>
    {read.error && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
      <span className="error">{tx("requestFailed")}</span>
      <button type="button" className="btn btn--sm" onClick={read.refresh}>{tx("refresh")}</button>
    </div>}
    {read.loading && !view && <Skeleton label={tx("loading")} />}
    {view && (view.rows.length ? render(view.rows)
      : <p className="text-sm text-muted">{t("No entries on this page.", "这一页没有记录。")}</p>)}
    {(page > 1 || nextPage != null) && <div className="flex flex-wrap gap-2">
      <button type="button" className="btn btn--sm" disabled={page === 1 || read.loading}
        onClick={() => setPage(previous => previous - 1)}>{tx("previousEvidencePage")}</button>
      <button type="button" className="btn btn--sm" disabled={nextPage == null || read.loading}
        onClick={() => { if (nextPage != null) setPage(nextPage); }}>{tx("nextEvidencePage")}</button>
    </div>}
  </div>;
}

function comparisonReason(comparison: Comparison) {
  const reason = comparison.reason;
  return reason && Object.hasOwn(comparisonReasons, reason) ? comparisonReasons[reason] : null;
}

function ComparisonDecision({ comparison }: { comparison: Comparison }) {
  const { tx } = useDomainText();
  return <span className={comparison.adopted ? "badge badge--ok" : "badge"}>
    {tx(comparison.adopted ? "adopted" : "rejected")}
  </span>;
}

function ComparisonHistory({ runId, active, format, gain, pValue }: {
  runId: string;
  active: boolean;
  format: FormatMetric;
  gain: FormatMetric;
  pValue: FormatMetric;
}) {
  const { tx } = useDomainText();

  return <PagedEvidence<Comparison> url={apiRunPath(runId) + "/observations?kind=comparisons"} active={active}
    render={rows => <div className="overflow-x-auto">
      <table className="domain-comparison-history w-full text-left text-sm tabular-nums">
        <thead><tr>{(["attempt", "incumbentScore", "candidateScore", "scoreGain", "pValue", "decision"] as const)
          .map(label => <th key={label} scope="col">{tx(label)}</th>)}</tr></thead>
        <tbody id="domain-history-rows">{rows.map((entry, index) => {
          const reason = comparisonReason(entry);
          return <tr key={index} className="border-t border-line align-top">
            <th scope="row" className="font-medium">{format(entry.attempt)}</th>
            <td>{format(entry.incumbent_score, true)}</td>
            <td><span className="font-semibold">{format(entry.candidate_score, true)}</span></td>
            <td className={(entry.gain ?? 0) > 0 ? "font-medium text-ok" : ""}>{gain(entry.gain)}</td>
            <td>{pValue(entry.p_value)}</td>
            <td>
              <ComparisonDecision comparison={entry} />
              {reason && <p className="mt-1 text-xs text-muted">{tx(reason)}</p>}
            </td>
          </tr>;
        })}</tbody>
      </table>
    </div>} />;
}

export function RecentComparison({ runId, detail, active, selected }: {
  runId: string;
  detail: RunDetail | null;
  active: boolean;
  selected: boolean;
}) {
  const { language, tx } = useDomainText();
  const { t } = useI18n();
  const comparison = detail?.comparison;
  const count = detail?.progress?.completed_comparisons ?? 0;
  const [showHistory, setShowHistory] = useState<boolean | null>(null);
  if (!comparison && count <= 0) return null;

  const format: FormatMetric = (value, percent) => formatNumber(value, language, percent);
  const gain: FormatMetric = value => typeof value === "number" && Number.isFinite(value)
    ? (value > 0 ? "+" : "") + format(value * 100) + t(" pp", " 个百分点") : format(null);
  const pValue: FormatMetric = value => typeof value === "number" && value > 0 && value < 0.0001
    ? value.toExponential(2) : format(value);
  const reason = comparison && comparisonReason(comparison);
  const historyVisible = !comparison || (showHistory ?? selected);

  return <div className="grid min-w-0 gap-4">
    {comparison && <section aria-labelledby="domain-comparison-heading" className="domain-comparison-current">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 id="domain-comparison-heading" className="text-sm font-semibold">{tx("lastComparison")}</h3>
        <p id="domain-comparison-summary" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          {Number.isFinite(comparison.attempt) && <span className="tabular-nums text-muted">
            {tx("attempt")} {format(comparison.attempt)}
          </span>}
          <ComparisonDecision comparison={comparison} />
        </p>
      </div>
      <dl id="domain-comparison-metrics" className="domain-comparison-scores tabular-nums">
        <div>
          <dt className="text-xs text-muted">{tx("incumbentScore")}</dt>
          <dd className="text-2xl font-medium">{format(comparison.incumbent_score, true)}</dd>
        </div>
        <div className="domain-comparison-candidate">
          <dt className="text-xs text-muted">{tx("candidateScore")}</dt>
          <dd className="text-2xl font-semibold">
            <span className="domain-comparison-arrow text-xl font-normal text-muted" aria-hidden="true">→</span>
            {format(comparison.candidate_score, true)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted">{tx("scoreGain")}</dt>
          <dd className={"text-lg font-semibold" + ((comparison.gain ?? 0) > 0 ? " text-ok" : "")}>
            {gain(comparison.gain)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted">{tx("pValue")}</dt>
          <dd className="text-lg font-medium">{pValue(comparison.p_value)}</dd>
        </div>
      </dl>
      {reason && <p className="text-sm text-muted">{tx(reason)}</p>}
    </section>}
    {count > 0 && <section id="domain-history" aria-labelledby="domain-history-heading" className="grid min-w-0 gap-3">
      {comparison
        ? <h3 className="text-sm font-semibold">
          <button id="domain-history-heading" type="button" className="btn btn--ghost btn--sm"
            aria-expanded={historyVisible} aria-controls="domain-history-content" onClick={() => setShowHistory(!historyVisible)}>
            <svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="none"
              className={"text-muted transition-transform motion-reduce:transition-none" + (historyVisible ? " rotate-90" : "")}>
              <path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {tx("comparisonHistory")} <span className="tabular-nums text-muted">({format(count)})</span>
          </button>
        </h3>
        : <h3 id="domain-history-heading" className="text-sm font-semibold">{tx("comparisonHistory")}</h3>}
      <div id="domain-history-content" hidden={!historyVisible}>
        <ComparisonHistory runId={runId} active={active && historyVisible} format={format} gain={gain} pValue={pValue} />
      </div>
    </section>}
  </div>;
}

const taskSplits = ["train", "validation"] as const;

export function PublishedTasks({ runId, counts, active }: {
  runId: string;
  counts: Record<TaskSplit, number>;
  active: boolean;
}) {
  const { language, tx } = useDomainText();
  const { t } = useI18n();
  const [choice, choose] = useState<TaskSplit>(counts.train > 0 ? "train" : "validation");
  const available = taskSplits.filter(split => counts[split] > 0);
  const split = available.includes(choice) ? choice : available[0];
  if (!split) return null;

  return <section id="domain-published-tasks" className="grid min-w-0 gap-3" aria-label={tx("publishedTasks")}>
    <SegmentedControl label={t("Question set", "题目分组")} selection={split}>
      {available.map(side => <button type="button" className="btn btn--sm" key={side}
        aria-pressed={split === side} aria-controls={`domain-published-tasks-${side}`} onClick={() => choose(side)}>
        {tx(side === "train" ? "publishedTrainingTasks" : "publishedValidationTasks")} ({formatNumber(counts[side], language)})
      </button>)}
    </SegmentedControl>
    {available.map(side => <div id={`domain-published-tasks-${side}`} key={side} hidden={side !== split}>
      <PagedEvidence<TaskDescription> url={apiRunPath(runId) + "/observations?kind=tasks&split=" + side}
        active={active && side === split} render={rows => <ol className="divide-y divide-line">
          {rows.map(row => <li key={row.number} className="py-3 first:pt-0 last:pb-0">
            <p className="flex items-baseline gap-2"><span className="text-sm font-medium tabular-nums">#{row.number}</span>
              <span className="text-xs text-muted">{tx(row.kind === "files" ? "fileTask" : "textTask")}</span></p>
            {row.prompts.length === 1
              ? <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{row.prompts[0]}</p>
              : <ol className="mt-1 list-decimal space-y-1 ps-5">
                {row.prompts.map((prompt, index) => <li className="whitespace-pre-wrap [overflow-wrap:anywhere]"
                  key={index}>{prompt}</li>)}
              </ol>}
          </li>)}
        </ol>} />
    </div>)}
  </section>;
}
