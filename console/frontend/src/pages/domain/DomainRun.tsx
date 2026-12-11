import type { ReactNode } from "react";
import { Skeleton } from "../../components/primitives/Feedback";
import { ApiError } from "../../core/http";
import { useI18n } from "../../core/preferences";
import { useDomainText } from "./copy";
import RunWorkspace from "./RunWorkspace";
import DomainRunHeader from "./DomainRunHeader";
import DomainRunReferences from "./DomainRunReferences";
import type { RunDetail } from "./model";
import { useDomainRun } from "./useDomainRun";
import "./domain-run.css";

export default function DomainRun({ runId, initialDetail, onRunChange, actions }: {
  runId: string;
  initialDetail?: RunDetail;
  onRunChange: (detail: RunDetail) => void;
  actions: (rename: (title: string) => Promise<boolean>) => ReactNode;
}) {
  const { t } = useI18n();
  const { tx } = useDomainText();
  const { detail, error, busy, loadState, refresh, act, rename, reading } = useDomainRun(runId, initialDetail, onRunChange);
  const disabled = busy || Boolean(detail?.active) || loadState !== "ready";
  const missing = error?.request instanceof ApiError && error.request.status === 404;

  const controls = {
    loadState, error, busy,
    onPause: () => void act("pause", {}),
    onAdvance: (recovery?: string, modelChange?: string) => act("resume", {
      ...(recovery ? { recovery_note: recovery } : {}),
      ...(modelChange ? { workflow_model_change: modelChange } : {}),
    }),
  };
  return <section id="domain-detail" aria-busy={loadState === "loading"} className="domain-run">
    <DomainRunHeader runId={runId} detail={detail} actions={actions(rename)}
      onRefresh={refresh} refreshDisabled={busy || reading} onRename={rename} />
    {detail?.insights ? <RunWorkspace detail={detail} controls={controls}
      disabled={disabled} onRetry={() => void act("resume", {})} onRefresh={refresh}
      references={<DomainRunReferences detail={detail} disabled={disabled}
        onAdd={source => act("add-reference", { source })}
        onRetry={(source_id, replacement) => act("retry-reference", replacement ? { source_id, replacement } : { source_id })} />} />
      : loadState === "loading" ? <div id="domain-detail-loading" className="card">
        <Skeleton label={tx("loadingRun")} />
      </div> : <p role="alert" className="card text-sm text-bad">
        {missing ? t("Run not found.", "找不到此运行。") : t("Could not load run details.", "无法读取运行详情。")}
      </p>}
  </section>;
}
