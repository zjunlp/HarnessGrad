import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { SplitPaneHandle, usePaneSize, usePaneWorkspace } from "../../components/primitives/SplitPane";
import { consoleHistoryPosition, navigate, useConsoleLocation } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
import DomainRunActivity from "./DomainRunActivity";
import DomainRunControlRail from "./DomainRunControlRail";
import { FrozenOutcomeCard, PluginBundle } from "./DomainRunDelivery";
import type { RunDetail } from "./model";
import RunInspector from "./RunInspector";
import RunOverview from "./RunOverview";
import RunRecordList from "./RunRecordList";
import { sectionLabels, sections, type Section, type Target } from "./runRecords";
import "./run-workspace.css";

type DetailParent = { title: string; href: string; position: number; parent?: DetailParent };
type SavedDetail = { target: Target; back?: DetailParent };
type DetailHistory = { href: string; back?: DetailParent; keepPosition?: boolean };
const detailHistoryKey = "hgRunDetail";

function isRunInfo(target?: Target) {
  return target?.view === "overview";
}

function useSelection(frozen: boolean) {
  // Keep the reader's place if this run finishes while they are inspecting it.
  const [initial] = useState<Section>(frozen ? "delivery" : "activity");
  const location = useConsoleLocation();
  const requested = location.searchParams.get("section");
  const section = sections.find(key => key === requested) ?? initial;
  const view = location.searchParams.get("view");
  const item = location.searchParams.get("item");
  const target = view && item && Object.hasOwn(sectionLabels, view) ? { view, item } : undefined;
  const positions = useRef(new Map<Section, SavedDetail>());
  const entries = useRef(new Map<number, string>());
  const stored = history.state?.[detailHistoryKey] as DetailHistory | undefined;
  const entry = stored?.href === location.href ? stored : undefined;
  const back = target ? entry?.back : undefined;
  const keepPosition = entry?.keepPosition;
  const opener = useRef<HTMLElement | null>(null);
  const [wide, expand] = useState(false);

  function address(next: Section, selection?: Target) {
    const url = new URL(location);
    url.searchParams.set("section", next);
    if (selection) {
      url.searchParams.set("view", selection.view);
      url.searchParams.set("item", selection.item);
    } else {
      url.searchParams.delete("view");
      url.searchParams.delete("item");
    }
    return url.href;
  }
  function select(next: Section) {
    if (section !== next) {
      const saved = positions.current.get(next);
      visit(address(next, saved?.target), { back: saved?.back });
    }
  }
  function visit(href: string, { replace, ...state }: Omit<DetailHistory, "href"> & { replace?: boolean } = {}) {
    void navigate(href, { replace, state: { [detailHistoryKey]: { href, ...state } } });
  }
  function open(view: string, item: string, from?: string) {
    const selection = { view, item };
    const auxiliary = isRunInfo(selection);
    if (target?.view === view && target.item === item) {
      if (auxiliary) close();
      return;
    }
    const replace = auxiliary && isRunInfo(target);
    const parent: DetailParent | undefined = replace ? back : target && (auxiliary || from)
      ? { title: from ?? "", href: location.href, position: consoleHistoryPosition(), parent: back }
      : undefined;
    const focused = document.activeElement;
    if (!parent && !replace && focused instanceof HTMLElement) opener.current = focused;
    visit(address(section, selection), { back: parent, replace });
  }
  function close() {
    visit(address(section), { replace: true, keepPosition: isRunInfo(target) });
  }
  function backToParent() {
    if (!back) return;
    const previous = entries.current.get(back.position);
    // Follow the browser stack when the parent is still adjacent. A restored tab
    // or an entry replaced by closing a panel can need the saved parent instead.
    if (back.position === consoleHistoryPosition() - 1 && (previous === undefined || previous === back.href)) {
      history.back();
    } else {
      visit(back.href, { back: back.parent, replace: true });
    }
  }
  useLayoutEffect(() => {
    entries.current.set(consoleHistoryPosition(), location.href);
    if (target) {
      if (!isRunInfo(target)) positions.current.set(section, { target, back });
    } else {
      if (!keepPosition) positions.current.delete(section);
      expand(false);
      if (opener.current && opener.current.getClientRects().length) opener.current.focus({ preventScroll: true });
      opener.current = null;
    }
  }, [location, back, keepPosition]);
  useEffect(() => {
    if (!target) return;
    function dismiss(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== "Escape" || event.isComposing ||
          document.querySelector("dialog[open], :popover-open")) return;
      event.preventDefault();
      if (wide) expand(false);
      else close();
    }
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [location, wide]);
  return { section, target, select, open, close, back, backToParent, wide, expand };
}

type Controls = Pick<ComponentProps<typeof DomainRunControlRail>, "busy" | "loadState" | "error" | "onAdvance" | "onPause">;

export default function RunWorkspace({ detail, controls, references, disabled, onRetry, onRefresh }: {
  detail: RunDetail; controls: Controls; references: ReactNode; disabled: boolean; onRetry: () => void; onRefresh: () => void;
}) {
  const { t } = useI18n();
  const frozen = detail.stage === "frozen";
  const { section, target, select, open, close, back, backToParent, wide, expand } = useSelection(frozen);
  const { workspace, width } = usePaneWorkspace<HTMLDivElement>();
  const size = usePaneSize("hg.customization.details-width", Math.round(width * .43), 350, Math.max(350, width - 390));
  const narrow = width > 0 && width < 760;
  const split = Boolean(target) && !wide && !narrow;
  const [wasFrozen] = useState(frozen);
  const label = t("Run workspace", "运行工作区");
  return <>
    <DomainRunControlRail {...controls} detail={detail} onConfig={() => open("overview", "config")}
      overview={<RunOverview detail={detail} open={open} select={select} />} />
    <section id="domain-run-work-area" className="card run-workspace" aria-label={label}>
      <nav id="domain-work-sections" className="run-sections" aria-label={label}>
        {sections.map(key => <button type="button" key={key} id={"domain-work-" + key}
          aria-pressed={section === key} aria-controls={"domain-" + key + "-card"} onClick={() => select(key)}>
          {t(sectionLabels[key][0], sectionLabels[key][1])}
          {key === "delivery" && frozen && !wasFrozen && section !== key &&
            <span role="status" className="text-xs text-ok">{t("New", "新结果")}</span>}
        </button>)}
      </nav>
      <div ref={workspace} className="run-panes" style={split ? {
        gridTemplateColumns: `minmax(0, 1fr) 14px ${size.size}px`,
      } : undefined}>
        <div id="domain-run-content" className="run-sections-content" hidden={Boolean(target) && !split}>
          {sections.map(key => {
            const active = key === section;
            return <div key={key} id={"domain-" + key + "-card"} hidden={!active}>
              {key === "activity" && detail.activity?.available
                ? <DomainRunActivity detail={detail} active={active} onOpen={open} selectedId={target?.item} />
                : key === "delivery"
                  ? frozen ? <div className="grid gap-4">
                    <div><button type="button" className="btn btn--sm" id="run-delivery-report"
                      onClick={() => open("delivery", "report")}>{t("Delivery report", "查看交付报告")}</button></div>
                    {detail.plugin_bundle && <PluginBundle bundle={detail.plugin_bundle} runId={detail.id}
                      busy={controls.busy} disabled={disabled} onRetry={onRetry} onRefresh={onRefresh} />}
                    {detail.frozen_outcome && <FrozenOutcomeCard outcome={detail.frozen_outcome}
                      cliVersion={detail.base_harness_cli_version} />}
                  </div> : <p className="run-empty">{t("The report and plugin bundle appear after finalization.",
                    "定制结束并确定交付版本后，这里会显示交付报告和插件包。")}</p>
                  : <RunRecordList detail={detail} section={key} active={active} selected={target?.item} open={open}
                    action={key === "sources" ? references : key === "tasks" && <button className="btn btn--sm" type="button" onClick={() => open("overview", "plan")}>
                      {t("Coverage and difficulty", "覆盖与难度")}</button>} />}
            </div>;
          })}
        </div>
        {split && <SplitPaneHandle {...size} direction="horizontal" reverse controls="run-inspector"
          label={t("Resize details", "调整详情宽度")} />}
        {target && <RunInspector detail={detail} target={target} open={open} close={close} back={back?.title}
          goBack={backToParent}
          split={split} wide={wide} toggle={narrow ? undefined : () => expand(!wide)} />}
      </div>
    </section>
  </>;
}
