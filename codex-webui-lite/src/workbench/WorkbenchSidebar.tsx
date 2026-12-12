import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import {
  ChevronDown,
  Compass,
  Expand,
  Layers,
  Minus,
  PanelRightClose,
  Plus,
  RefreshCw,
  Shrink,
} from "lucide-react";
import { workbenchKey } from "../../server/workbench/manifest";
import type { useSidebarResize } from "../hooks/useSidebarResize";
import type { UiItem } from "../types";
import type { useWorkbench } from "./useWorkbench";
import type { HostBridge } from "./result";
import { WorkbenchFrame, type WorkbenchBinding } from "./WorkbenchFrame";

export const WORKBENCH_OVERLAY_QUERY = "(max-width: 1050px)";

function DomainBadge({ id }: { id?: string }) {
  if (id === "coastal-observatory") return <Compass aria-hidden="true" />;
  return <Layers aria-hidden="true" />;
}

export function WorkbenchSidebar({
  open,
  expanded,
  scope,
  basePath,
  items,
  workbench,
  bridge,
  resize,
  demo,
  disabled,
  sessionLoading,
  close,
  reveal,
  toggleExpanded,
  bindingRef,
}: {
  open: boolean;
  expanded: boolean;
  scope: string;
  basePath: string;
  items: UiItem[];
  workbench: ReturnType<typeof useWorkbench>;
  bridge: HostBridge;
  resize: ReturnType<typeof useSidebarResize>;
  demo: boolean;
  disabled: boolean;
  sessionLoading: boolean;
  close: () => void;
  reveal: () => void;
  toggleExpanded: () => void;
  bindingRef: { current: WorkbenchBinding | null };
}) {
  const { plugin, catalog, choices, selection, error } = workbench;
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open) closeButton.current?.focus();
  }, [open]);
  const [zoom, setZoom] = useState(100);
  const framed = Boolean(plugin);
  const handleKeys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      close();
    }
    if (event.key !== "Tab" || !matchMedia(WORKBENCH_OVERLAY_QUERY).matches) return;
    const controls = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        'button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]',
      ),
    ).filter((control) => control.getClientRects().length > 0);
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  };

  const activeLegacyVersion = plugin && !choices.some((entry) => workbenchKey(entry) === selection);
  const showPicker =
    choices.length > 1 || Boolean(activeLegacyVersion) || (!plugin && choices.length > 0);
  const domainId = plugin?.id || "";

  return (
    <aside
      id="workbench-sidebar"
      className="workbench-sidebar"
      data-domain={domainId || undefined}
      aria-labelledby="workbench-heading"
      hidden={!open}
      inert={!open}
      onKeyDown={handleKeys}
    >
      <div className="workbench-resize" {...resize.handleProps} />
      <header className="workbench-header">
        <div className="workbench-identity">
          <span className="workbench-domain-icon">
            <DomainBadge id={domainId} />
          </span>
          {showPicker ? (
            <div className="workbench-title-picker">
              <h2 id="workbench-heading" className="sr-only">
                {plugin?.title || "Workbench"}
              </h2>
              <select
                aria-label="Workbench plugin"
                value={selection}
                disabled={sessionLoading}
                onChange={(event) => workbench.select(event.target.value)}
              >
                <option value="">No workbench</option>
                {selection && (activeLegacyVersion || !plugin) && (
                  <option value={selection} hidden>
                    {plugin ? `${plugin.title} · v${plugin.version}` : `Unavailable · ${selection}`}
                  </option>
                )}
                {choices.map((entry) => (
                  <option key={workbenchKey(entry)} value={workbenchKey(entry)}>
                    {entry.title} · v{entry.version}
                  </option>
                ))}
              </select>
              <ChevronDown className="workbench-picker-chevron" aria-hidden="true" />
            </div>
          ) : (
            <div className="workbench-title-static">
              <h2 id="workbench-heading">{plugin?.title || "Workbench"}</h2>
              {plugin?.version && <span className="workbench-version-pill">v{plugin.version}</span>}
            </div>
          )}
        </div>
        <div className="workbench-header-actions">
          {plugin && (
            <div className="workbench-zoom" role="group" aria-label="Workbench zoom">
              <button
                type="button"
                aria-label="Zoom out"
                title="Zoom out"
                disabled={zoom <= 80}
                onClick={() => setZoom(zoom - 10)}
              >
                <Minus aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={`Reset zoom, currently ${zoom}%`}
                title="Reset zoom"
                onClick={() => setZoom(100)}
              >
                {zoom}%
              </button>
              <button
                type="button"
                aria-label="Zoom in"
                title="Zoom in"
                disabled={zoom >= 150}
                onClick={() => setZoom(zoom + 10)}
              >
                <Plus aria-hidden="true" />
              </button>
            </div>
          )}
          {!demo && (
            <button
              className="icon-button"
              aria-label="Reload workbenches"
              title="Reload workbenches"
              onClick={workbench.refresh}
            >
              <RefreshCw />
            </button>
          )}
          <button
            className="icon-button workbench-expand"
            aria-label={expanded ? "Restore workbench width" : "Expand workbench"}
            title={expanded ? "Restore width" : "Expand workbench"}
            onClick={toggleExpanded}
          >
            {expanded ? <Shrink /> : <Expand />}
          </button>
          <button
            className="icon-button"
            ref={closeButton}
            onClick={close}
            aria-label="Close workbench"
            title="Close workbench"
          >
            <PanelRightClose />
          </button>
        </div>
      </header>
      <div
        className={`workbench-body${framed ? " workbench-body-frame" : ""}`}
        key={plugin ? workbench.frameId : scope}
        data-magnified={zoom > 100 || undefined}
        style={{ "--workbench-zoom": zoom / 100 } as CSSProperties}
      >
        {error && (
          <p className="workbench-notice" role="status">
            {error}
          </p>
        )}
        {!!catalog.invalidCount && (
          <p className="workbench-notice" role="status">
            {catalog.invalidCount} registry{" "}
            {catalog.invalidCount === 1 ? "entry could" : "entries could"} not be loaded.
          </p>
        )}
        {plugin && workbench.frameActive ? (
          <WorkbenchFrame
            plugin={plugin}
            frameId={workbench.frameId}
            bindingRef={bindingRef}
            basePath={basePath}
            scope={scope}
            items={items}
            bridge={bridge}
            disabled={disabled || sessionLoading}
            open={open}
            close={close}
            reveal={reveal}
          />
        ) : sessionLoading ? (
          <p className="workbench-muted" role="status">
            Opening session…
          </p>
        ) : workbench.loading ? (
          <p className="workbench-muted" role="status">
            Loading workbenches…
          </p>
        ) : plugin ? null : !catalog.plugins.length && !error ? (
          <div className="workbench-section">
            <h3>No workbenches installed</h3>
            <p className="workbench-muted">
              Install a domain-workbench.v1 package on the server, then reload workbenches.
            </p>
            <code>npm run workbench:install -- path/to/workbench-package</code>
          </div>
        ) : selection && !error ? (
          <p className="workbench-muted">
            This plugin version is unavailable. Choose an installed version.
          </p>
        ) : !error ? (
          <p className="workbench-muted">Choose a workbench for this session.</p>
        ) : null}
      </div>
    </aside>
  );
}
