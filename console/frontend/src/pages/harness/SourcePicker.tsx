import { useRef, useState } from "react";
import Popover from "../../components/primitives/Popover";
import { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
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
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [run, setRun] = useState<string | null>(null);
  const roundResource = useResource<{ rounds?: { round: number }[]; curve?: { round: number }[] }>(
    run ? `/api/runs/${encodeURIComponent(run)}` : null,
  );
  const result = roundResource.data;
  const rounds = [...new Set((result?.rounds ?? result?.curve ?? []).map((entry) => entry.round).filter(Number.isInteger))];
  const term = query.trim().toLowerCase();
  const sources = [...(catalogue?.candidates ?? []), ...(catalogue?.builtins ?? [])]
    .filter((entry) => entry.label.toLowerCase().includes(term));
  const runs = (catalogue?.runs ?? []).filter((entry) => entry.id.toLowerCase().includes(term));
  return (
    <Popover anchorId="source-picker-button" id="source-picker-options" containerClassName="harness-source-picker min-w-0"
      panelClassName="harness-source-menu flex flex-col gap-3 p-3" label={t("Switch version", "切换版本")}
      open={open} onOpenChange={setOpen} initialFocus={search} width={512} maxHeight={400} align="end">
      {close => <>
        <input ref={search} className="input w-full" type="search" id="source-search"
          aria-label={t("Search versions", "搜索版本")} placeholder={t("Candidate, run or baseline", "候选名、实验或基线")}
          value={query} onChange={(event) => setQuery(event.target.value)} />
        <div id="source-list" aria-label={t("Harness versions", "Harness 版本")} className="grid min-h-0 gap-1 overflow-y-auto">
          {sources.map((source) =>
            <button key={source.id} type="button" data-source={source.id} data-kind={source.kind} disabled={copying}
              className="harness-list-item" aria-pressed={current?.id === source.id}
              onClick={async () => { if (await onSource(source)) close(); }}>
              <span className="break-all font-mono">{source.label}</span>
              <span className="text-xs text-muted">{source.kind === "candidate" ? t("Candidate", "候选") : t("Baseline", "基线")}</span>
            </button>,
          )}
          {runs.map((entry) => (
            <div key={entry.id}>
              <button type="button" className="harness-list-item w-full" data-source={`run:${entry.id}`} data-kind="run"
                aria-expanded={run === entry.id} disabled={copying} onClick={() => {
                  setRun(run === entry.id ? null : entry.id);
                  if (run !== entry.id) roundResource.refresh();
                }}>
                <span className="break-all font-mono">{entry.id}</span>
                <span className="text-xs text-muted">{t("Run", "实验")}</span>
              </button>
              {run === entry.id && (
                <div className="flex min-h-11 flex-wrap items-center gap-2 px-2 py-2">
                  {roundResource.loading || roundResource.refreshing
                    ? <p role="status" className="text-sm text-muted">{t("Loading rounds…", "读取轮次…")}</p>
                    : roundResource.error
                      ? <p role="status" className="text-sm text-muted">{errorText(roundResource.error)}</p>
                      : rounds.length
                        ? rounds.map((round) => <button key={round} type="button" className="btn btn--sm" data-copy={entry.id} data-round={round}
                            disabled={copying} aria-label={t(`Copy round ${round}`, `复制第 ${round} 轮`)}
                            onClick={async () => { if (await onCopy(entry.id, round)) close(); }}>r{round}</button>)
                        : <p className="text-sm text-muted">{t("No recorded rounds", "没有记录轮次")}</p>}
                </div>
              )}
            </div>
          ))}
          {!sources.length && !runs.length && (
            <p className="p-2 text-sm text-muted">{catalogue ? t("No matching versions", "没有匹配的版本") : t("Loading versions…", "读取版本…")}</p>
          )}
        </div>
      </>}
    </Popover>
  );
}
