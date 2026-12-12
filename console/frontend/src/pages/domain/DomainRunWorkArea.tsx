import SegmentedControl from "../../components/primitives/SegmentedControl";
import { useI18n } from "../../core/preferences";
import DomainRunActivity from "./DomainRunActivity";
import { DomainFrontendCard, FrozenOutcomeCard, PluginBundle } from "./DomainRunDelivery";
import { PublishedTasks, RecentComparison } from "./DomainRunEvidence";
import { formatNumber, type RunDetail } from "./model";
import "./domain-run-work-area.css";

export type WorkSection = "activity" | "comparison" | "tasks" | "delivery";

export default function DomainRunWorkArea({ runId, detail, busy, disabled, section, onSelect, onRetry, onRefresh }: {
  runId: string;
  detail: RunDetail;
  busy: boolean;
  disabled: boolean;
  section?: WorkSection;
  onSelect: (section: WorkSection) => void;
  onRetry: () => void;
  onRefresh: () => void;
}) {
  const { t, language } = useI18n();
  const comparisons = detail?.progress?.completed_comparisons ?? 0;
  const counts = detail?.data_counts;
  const tasks = counts ? counts.train + counts.validation : 0;
  const outcome = detail?.frozen_outcome;
  const bundle = detail?.plugin_bundle;
  const hasOutcome = outcome && Boolean(outcome.stop_basis || typeof outcome.target === "number"
    || outcome.base_harness || outcome.plugin_changes);
  const hasDelivery = detail?.stage === "frozen" && Boolean(bundle || hasOutcome);
  const sections: { key: WorkSection; id: string; label: string; count?: number }[] = [
    { key: "activity", id: "domain-activity-card", label: t("Run process", "运行过程") },
  ];

  if (detail?.comparison || comparisons > 0) sections.push({
    key: "comparison",
    id: "domain-evidence-card",
    label: t("Candidate comparisons", "候选对比"), count: comparisons || undefined,
  });
  if (tasks > 0) sections.push({
    key: "tasks",
    id: "domain-tasks-card",
    label: t("Development tasks", "评测题库"), count: tasks,
  });
  if (hasDelivery) sections.push({ key: "delivery", id: "domain-delivery-card", label: t("Deliverables", "交付产物") });
  const defaultSection = hasDelivery ? "delivery" : "activity";
  const selection = section && sections.some(item => item.key === section) ? section : defaultSection;
  const label = t("Run workspace", "运行工作区");

  return <section id="domain-run-work-area" aria-label={label} className="card domain-run-work-area">
    <SegmentedControl label={label} selection={selection} id="domain-work-sections">
      {sections.map(section => <button key={section.key} type="button" id={`domain-work-${section.key}`}
        className="btn btn--sm" aria-pressed={section.key === selection} aria-controls={section.id}
        onClick={() => onSelect(section.key)}>
        {section.label}
        {section.count !== undefined && <span aria-hidden="true"
          className="rounded-full bg-inset px-1.5 text-xs tabular-nums">{formatNumber(section.count, language)}</span>}
      </button>)}
    </SegmentedControl>
    {sections.map(section => {
      const active = section.key === selection;
      return <div id={section.id} key={`${runId}:${section.key}`} hidden={!active}>
        {section.key === "activity" && <DomainRunActivity detail={detail} active={active} />}
        {section.key === "comparison" && <RecentComparison runId={runId} detail={detail}
          active={active} selected={active} />}
        {section.key === "tasks" && counts && <PublishedTasks runId={runId} counts={counts} active={active} />}
        {section.key === "delivery" && <div className="grid gap-4">
          {bundle && <PluginBundle bundle={bundle} runId={runId}
            busy={busy} disabled={disabled} onRetry={onRetry} onRefresh={onRefresh} />}
          <DomainFrontendCard runId={runId} />
          {outcome && <FrozenOutcomeCard outcome={outcome} cliVersion={detail?.base_harness_cli_version} />}
        </div>}
      </div>;
    })}
  </section>;
}
