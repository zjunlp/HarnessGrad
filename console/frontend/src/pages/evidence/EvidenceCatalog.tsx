import { useState } from "react";
import { EmptyState, Skeleton } from "../../components/primitives/Feedback";
import SearchInput from "../../components/primitives/SearchInput";
import type { EvidenceCopy } from "./copy";
import type { EvidenceRun } from "./model";

export type Catalog =
  | { state: "loading" }
  | { state: "error"; message: "catalogError" | "limit" }
  | { state: "ready"; runs: EvidenceRun[] };

export default function EvidenceCatalog({ catalog, retry, t }: {
  catalog: Catalog;
  retry: () => void;
  t: EvidenceCopy;
}) {
  const [filter, setFilter] = useState("");
  const runs = catalog.state === "ready" ? catalog.runs : [];
  const statusLabels = new Map([
    ["measured", t.measured], ["failed", t.failed], ["stopped", t.stopped],
    ["invalid", t.invalidStatus], ["unmeasured", t.unmeasured],
  ]);
  const query = filter.trim().toLocaleLowerCase();
  const visibleRuns = query ? runs.filter((run) => run.id.toLocaleLowerCase().includes(query)) : runs;
  const scope = catalog.state === "ready"
    ? `${t.count}: ${runs.length}.`
    : catalog.state === "loading" ? t.loading : "";

  return (
    <section className="card grid gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <div id="scope" role="status" className="break-words font-medium">{scope}</div>
          <p className="text-xs text-muted">{t.scope}</p>
        </div>
        <SearchInput id="evidence-run-filter" className="w-full sm:w-56" label={t.filter} placeholder={t.filter}
          value={filter} disabled={!runs.length} onChange={setFilter} />
      </div>
      <div id="catalog" role="region" aria-label={t.count} aria-busy={catalog.state === "loading"} tabIndex={0}
        className="h-36 overflow-auto">
        {catalog.state === "loading" ? <Skeleton label={t.loading} className="[&>span]:sr-only" /> : catalog.state === "error"
          ? <div role="alert" className="error flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <p className="break-words">{t[catalog.message]}</p>
              <button type="button" className="btn btn--sm btn--ghost" onClick={retry}>{t.retry}</button>
            </div>
          : visibleRuns.length ? (
            <ul className="grid gap-2 sm:grid-cols-2">
              {visibleRuns.map((run) => (
                <li className="min-w-0 rounded-md bg-inset px-2.5 py-2" key={run.id}>
                  <strong className="block break-all font-medium">{run.id}</strong>
                  <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-xs">
                    <span className={run.status === "measured" ? "text-ok" : run.status === "failed" ? "text-bad" : "text-ink"}>
                      {statusLabels.get(run.status) ?? run.status}
                    </span>
                    <span className="tabular-nums text-muted">{run.rounds.length} {t.round}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : <EmptyState title={runs.length ? t.noMatches : t.empty} illustrated />}
      </div>
    </section>
  );
}
