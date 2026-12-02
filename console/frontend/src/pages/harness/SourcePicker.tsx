import { useEffect, useRef, useState } from "react";
import { getJson } from "../../core/http";
import { useI18n } from "../../core/preferences";
import { errorText, type Catalogue, type Source } from "./model";

type Props = {
  catalogue: Catalogue | null;
  current: Source | null;
  copying: boolean;
  onSource: (source: Source) => Promise<boolean>;
  onCopy: (run: string, round: number) => Promise<boolean>;
};

export function SourcePicker({ catalogue, current, copying, onSource, onCopy }: Props) {
  const { t } = useI18n();
  const details = useRef<HTMLDetailsElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [run, setRun] = useState<string | null>(null);
  const [rounds, setRounds] = useState<{ run: string; values: number[]; error?: string } | null>(null);
  useEffect(() => {
    function dismissOutside(event: PointerEvent) {
      const picker = details.current;
      if (picker?.open && event.target instanceof Node && !picker.contains(event.target)) picker.open = false;
    }
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, []);
  useEffect(() => {
    if (!run) return;
    const request = new AbortController();
    getJson<{ rounds?: { round: number }[]; curve?: { round: number }[] }>(`/api/runs/${encodeURIComponent(run)}`, { signal: request.signal })
      .then((result) => {
        if (!request.signal.aborted) {
          const values = (result.rounds ?? result.curve ?? []).map((entry) => entry.round).filter(Number.isInteger);
          setRounds({ run, values: [...new Set(values)] });
        }
      })
      .catch((error) => {
        if (!request.signal.aborted) setRounds({ run, values: [], error: errorText(error) });
      });
    return () => request.abort();
  }, [run]);

  const term = query.trim().toLowerCase();
  const sources = [...(catalogue?.candidates ?? []), ...(catalogue?.builtins ?? [])]
    .filter((entry) => entry.label.toLowerCase().includes(term));
  const runs = (catalogue?.runs ?? []).filter((entry) => entry.id.toLowerCase().includes(term));
  function close() {
    if (details.current) details.current.open = false;
  }

  return (
    <details ref={details} className="harness-source-picker relative min-w-0"
      onToggle={(event) => { if (event.currentTarget.open) search.current?.focus({ preventScroll: true }); }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !details.current?.open) return;
        event.preventDefault();
        close();
        details.current.querySelector("summary")?.focus({ preventScroll: true });
      }}>
      <summary className="btn cursor-pointer select-none">
        {t("Switch version", "切换版本")}
      </summary>
      <div className="card harness-source-menu absolute right-0 z-20 mt-2 grid w-[min(32rem,80vw)] gap-3 p-3">
        <input ref={search} className="input w-full" type="search" id="source-search"
          aria-label={t("Search versions", "搜索版本")} placeholder={t("Candidate, run or baseline", "候选名、实验或基线")}
          value={query} onChange={(event) => setQuery(event.target.value)} />
        <div id="source-list" aria-label={t("Harness versions", "Harness 版本")} className="grid max-h-80 gap-1 overflow-y-auto">
          {sources.map((source) =>
            <button key={source.id} type="button" data-source={source.id} data-kind={source.kind} disabled={copying}
              className="harness-list-item" aria-pressed={current?.id === source.id}
              onClick={async () => { if (await onSource(source)) close(); }}>
              <span className="break-all font-mono">{source.label}</span>
              <span className="harness-muted text-xs">{source.kind === "candidate" ? t("Candidate", "候选") : t("Baseline", "基线")}</span>
            </button>,
          )}
          {runs.map((entry) => (
            <div key={entry.id}>
              <button type="button" className="harness-list-item w-full" data-source={`run:${entry.id}`} data-kind="run"
                aria-expanded={run === entry.id} disabled={copying} onClick={() => { setRounds(null); setRun(run === entry.id ? null : entry.id); }}>
                <span className="break-all font-mono">{entry.id}</span>
                <span className="harness-muted text-xs">{t("Run", "实验")}</span>
              </button>
              {run === entry.id && (
                <div className="flex min-h-11 flex-wrap items-center gap-2 px-2 py-2">
                  {rounds?.run === entry.id
                    ? rounds.error
                      ? <p role="status" className="harness-muted text-sm">{rounds.error}</p>
                      : rounds.values.length
                        ? rounds.values.map((round) => <button key={round} type="button" className="btn btn--sm" data-copy={entry.id} data-round={round}
                            disabled={copying} aria-label={t(`Copy round ${round}`, `复制第 ${round} 轮`)}
                            onClick={async () => { if (await onCopy(entry.id, round)) close(); }}>r{round}</button>)
                        : <p className="harness-muted text-sm">{t("No recorded rounds", "没有记录轮次")}</p>
                    : <p role="status" className="harness-muted text-sm">{t("Loading rounds…", "读取轮次…")}</p>}
                </div>
              )}
            </div>
          ))}
          {!sources.length && !runs.length && (
            <p className="harness-muted p-2 text-sm">{catalogue ? t("No matching versions", "没有匹配的版本") : t("Loading versions…", "读取版本…")}</p>
          )}
        </div>
      </div>
    </details>
  );
}
