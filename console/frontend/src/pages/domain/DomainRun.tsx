import { useState, type ReactNode } from "react";
import { Copyable } from "../../components/primitives/Feedback";
import { useI18n } from "../../core/preferences";
import { useDomainText } from "./copy";
import DomainRunControlRail from "./DomainRunControlRail";
import DomainRunHeader from "./DomainRunHeader";
import DomainRunPrompt from "./DomainRunPrompt";
import DomainRunReferences from "./DomainRunReferences";
import DomainRunWorkArea, { type WorkSection } from "./DomainRunWorkArea";
import { formatNumber, type RunDetail } from "./model";
import { useDomainRun } from "./useDomainRun";
import "./domain-run.css";

function RunSummary({ detail }: { detail: RunDetail }) {
  const { language, tx } = useDomainText();
  const { t } = useI18n();
  const { comparison, data_counts: counts, data_plan: plan, progress, validation } = detail;
  const hasScore = Number.isFinite(validation?.score);
  const hasPublished = Boolean(counts && (counts.train > 0 || counts.validation > 0));
  const size = hasPublished ? counts : plan;
  const version = detail.stage === "frozen" && detail.current_sha256;
  const comparisons = progress?.completed_comparisons ?? 0;
  const lastGain = comparison?.adopted && comparison.candidate_score === validation?.score ? comparison.gain : null;

  if (!hasScore && !size && !comparisons && !version) return null;

  return <dl id="domain-metrics" className="domain-run__summary tabular-nums" aria-label={t("Run metrics", "运行指标")}>
    {hasScore && <div>
      <dt>{tx("validationScore")}</dt>
      <dd className="domain-run__summary-value">{formatNumber(validation?.score, language, true)}</dd>
      {typeof lastGain === "number" && lastGain > 0 && <dd className="text-xs text-ok">
        {t("Latest adoption", "最近采纳")} +{formatNumber(lastGain * 100, language)} {t("pp", "个百分点")}
      </dd>}
    </div>}
    {comparisons > 0 && <div>
      <dt>{t("Candidate comparisons", "候选对比")}</dt>
      <dd className="domain-run__summary-value">{formatNumber(comparisons, language)}</dd>
      <dd className="text-xs text-muted">{tx("adoptedCount")} {formatNumber(progress?.adopted_candidates, language)}</dd>
    </div>}
    {size && <div>
      <dt>{hasPublished ? t("Published questions", "已发布题目") : t("Planned questions", "计划题目")}</dt>
      <dd className="domain-run__summary-value">{formatNumber(size.train + size.validation, language)}</dd>
      <dd className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
        <span>{t("Training questions", "训练题数")} {formatNumber(size.train, language)}</span>
        <span>{t("Validation questions", "验证题数")} {formatNumber(size.validation, language)}</span>
      </dd>
    </div>}
    {version && <div>
      <dt>{tx("version")}</dt>
      <dd className="domain-run__summary-value font-mono">
        <Copyable value={version} label={t("Copy frozen version", "复制冻结版本")}>{version.slice(0, 12)}</Copyable>
      </dd>
    </div>}
  </dl>;
}

export default function DomainRun({ runId, initialDetail, onRunChange, actions }: {
  runId: string;
  initialDetail?: RunDetail;
  onRunChange: (detail: RunDetail) => void;
  actions: (rename: (title: string) => Promise<boolean>) => ReactNode;
}) {
  const { t } = useI18n();
  const { detail, error, busy, loadState, refresh, act, rename, reading } = useDomainRun(runId, initialDetail, onRunChange);
  const disabled = busy || Boolean(detail?.active) || loadState !== "ready";
  const [selection, select] = useState<{ runId: string; section: WorkSection }>();
  const section = selection?.runId === runId ? selection.section : undefined;

  function selectSection(section: WorkSection) {
    select({ runId, section });
  }

  function viewProcess() {
    selectSection("activity");
    window.requestAnimationFrame(() => {
      const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
      const target = document.getElementById("domain-work-activity");
      target?.focus({ preventScroll: true });
      document.getElementById("domain-run-work-area")?.scrollIntoView({ block: "start", behavior });
    });
  }

  return <section id="domain-detail" aria-busy={loadState === "loading"} className="domain-run">
    <DomainRunHeader runId={runId} detail={detail} actions={actions(rename)}
      onRefresh={refresh} refreshDisabled={busy || reading} onRename={rename} />
    <DomainRunControlRail detail={detail} loadState={loadState} error={error} busy={busy}
      onViewProcess={viewProcess}
      onPause={() => void act("pause", {})}
      onAdvance={(action, recovery, modelChange) => act(action, {
        ...(recovery ? { recovery_note: recovery } : {}),
        ...(modelChange ? { workflow_model_change: modelChange } : {}),
      })} />
    {detail && <RunSummary detail={detail} />}
    {detail && <div className="domain-run__layout">
      <div id="domain-run-content" className="domain-run__content">
        <DomainRunWorkArea runId={runId} detail={detail}
          busy={busy} disabled={disabled} section={section} onSelect={selectSection}
          onRetry={() => void act("resume", {})} onRefresh={refresh} />
      </div>
      <aside className="domain-run__context" aria-label={t("Run inputs and configuration", "本次运行的输入与配置")}>
        <DomainRunPrompt runId={runId} />
        <DomainRunReferences detail={detail} disabled={disabled} onAdd={source => act("add-reference", { source })}
          onRetry={(source_id, replacement) => act("retry-reference", replacement ? { source_id, replacement } : { source_id })} />
      </aside>
    </div>}
  </section>;
}
