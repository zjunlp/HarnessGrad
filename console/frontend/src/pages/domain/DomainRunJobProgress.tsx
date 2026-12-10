import { useEffect, useState } from "react";
import { useI18n } from "../../core/preferences";
import { useDomainText } from "./copy";
import { formatNumber, stageInfo, stageLabel, type RunDetail } from "./model";

function JobElapsed({ startedAt }: { startedAt: number }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const seconds = Math.max(0, Math.floor(now / 1000 - startedAt));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  const clock = [minutes, seconds % 60].map(value => String(value).padStart(2, "0")).join(":");
  const duration = hours > 0 ? hours + ":" + clock : clock;
  return <span id="domain-job-elapsed" className="tabular-nums" aria-live="off">
    {t(`Elapsed ${duration}`, `已用时 ${duration}`)}
  </span>;
}

export default function DomainRunJobProgress({ detail, runState }: { detail: RunDetail; runState: string | null }) {
  const { language, tx } = useDomainText();
  const { job } = detail;
  const { completed, total, started_at: startedAt } = job ?? {};
  const measured = typeof completed === "number" && typeof total === "number" &&
    Number.isFinite(total) && completed >= 0 && total > 0 && completed <= total;
  const operation = job && job.operation !== detail.stage &&
    (stageInfo(job.operation) ? stageLabel(job.operation, language) : tx("workPending"));
  const showElapsed = detail.active && typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0;
  const stageName = detail.stage === "main_blocked" && detail.failure_code === "worker_start_failed"
    ? tx("mainWorkerStartFailed") : stageLabel(detail.stage, language);

  return <div id={job ? "domain-job" : undefined} className="grid gap-2">
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <div className="grid min-w-0 gap-0.5">
        <p id="domain-stage-status" aria-live="polite" className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <strong id="domain-stage-name" className="text-base font-semibold">{stageName}</strong>
          {runState && <span className="text-xs font-medium text-muted">{runState}</span>}
        </p>
        {operation && <p id="domain-job-label" className="break-words text-sm text-muted">{operation}</p>}
      </div>
      {(showElapsed || measured) && <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted">
        {showElapsed && <JobElapsed key={startedAt} startedAt={startedAt} />}
        {measured && <span aria-hidden="true" className="tabular-nums">
          {formatNumber(completed, language)} / {formatNumber(total, language)}
        </span>}
      </div>}
    </div>
    {measured && <>
      <progress id="domain-job-progress" aria-labelledby={operation ? "domain-job-label" : "domain-stage-name"} className="sr-only"
        max={total} value={completed} />
      <div className="domain-run-progress-track" aria-hidden="true">
        <div className="domain-run-progress-fill" style={{ inlineSize: (completed / total) * 100 + "%" }} />
      </div>
    </>}
  </div>;
}
