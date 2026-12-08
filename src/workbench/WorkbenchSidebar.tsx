import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import {
  Activity as ActivityIcon,
  BookOpen,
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
import {
  isAppWorkbench,
  workbenchKey,
  type AppWorkbench,
  type WorkbenchBlock,
} from "../../server/workbench/manifest";
import type { useSidebarResize } from "../hooks/useSidebarResize";
import type { UiItem } from "../types";
import type { useWorkbench } from "./useWorkbench";
import { getField, latestResult, type HostBridge, type ToolItem } from "./result";

import { WorkbenchFrame, type WorkbenchBinding } from "./WorkbenchFrame";
const ObservationWorkbench = lazy(() => import("./observations/ObservationWorkbench"));
const DocumentWorkbench = lazy(() => import("./documents/DocumentWorkbench"));

export const WORKBENCH_OVERLAY_QUERY = "(max-width: 1050px)";
type ActivityItem = Extract<UiItem, { type: "command" | "file_change" | "file_read" }>;
type TableBlock = Extract<WorkbenchBlock, { kind: "tool-table" }>;

function DomainBadge({ id }: { id?: string }) {
  if (id === "coastal-observatory") return <Compass aria-hidden="true" />;
  if (id === "document-evidence") return <BookOpen aria-hidden="true" />;
  if (id === "station-observations") return <ActivityIcon aria-hidden="true" />;
  return <Layers aria-hidden="true" />;
}

function Activity({ title, items }: { title: string; items: UiItem[] }) {
  const activity = items
    .filter(
      (item): item is ActivityItem =>
        item.type === "command" || item.type === "file_change" || item.type === "file_read",
    )
    .slice(-12)
    .reverse();
  return (
    <section className="workbench-section">
      <h3>{title}</h3>
      {activity.length ? (
        <ul className="workbench-activity">
          {activity.map((item) => {
            const state =
              item.type === "file_read"
                ? { label: "Read", tone: "neutral" }
                : item.status === "running" || item.status === "inProgress"
                  ? { label: "Running", tone: "running" }
                  : item.status === "error" || item.status === "failed"
                    ? { label: "Failed", tone: "failed" }
                    : item.type === "file_change"
                      ? { label: "Changed", tone: "changed" }
                      : { label: "Completed", tone: "done" };
            return (
              <li key={item.id}>
                <span>{item.type === "command" ? item.command : item.path}</span>
                <small data-tone={state.tone}>{state.label}</small>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="workbench-muted">Tool calls and file activity will appear here.</p>
      )}
    </section>
  );
}

const scalar = (value: unknown): value is string | number | boolean =>
  ["string", "number", "boolean"].includes(typeof value);
const display = (value: unknown) => (scalar(value) ? String(value).slice(0, 320) : "—");
const selectable = (value: unknown): value is string | number | boolean =>
  scalar(value) && (typeof value !== "string" || (value.length > 0 && value.length <= 320));

function ResultTable({
  item,
  block,
  bridge,
  disabled,
}: {
  item: ToolItem;
  block: TableBlock;
  bridge: HostBridge;
  disabled: boolean;
}) {
  const [selectedRow, setSelectedRow] = useState<number | null>(null);
  const group = useId();
  const { workbenchResult } = item;
  const rows = block.rows ? getField(workbenchResult.data, block.rows) : workbenchResult.data;
  if (!Array.isArray(rows))
    return <p className="workbench-muted">This result does not contain the configured row list.</p>;
  if (!rows.length) return <p className="workbench-muted">The tool returned no rows.</p>;
  const selection = block.selection;
  const selectedValue =
    selectedRow === null || !selection ? undefined : getField(rows[selectedRow], selection.field);
  return (
    <>
      <div className="workbench-table-scroll" tabIndex={0} aria-label={block.title}>
        <table className="workbench-table">
          <thead>
            <tr>
              {selection && (
                <th scope="col" className="workbench-select-cell">
                  Use
                </th>
              )}
              {block.columns.map((column) => (
                <th key={column.field} scope="col">
                  {column.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 50).map((row, index) => {
              const value = selection && getField(row, selection.field);
              return (
                <tr key={index}>
                  {selection && (
                    <td className="workbench-select-cell">
                      <input
                        type="radio"
                        name={group}
                        aria-label={`Select ${display(value)}`}
                        checked={selectedRow === index}
                        disabled={!selectable(value)}
                        onChange={() => setSelectedRow(index)}
                      />
                    </td>
                  )}
                  {block.columns.map((column) => (
                    <td key={column.field}>{display(getField(row, column.field))}</td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="workbench-muted workbench-result-source">
        {item.command}
        {rows.length > 50 ? ` · Showing 50 of ${rows.length} rows` : ""}
      </p>
      {selection && (
        <button
          className="workbench-action"
          disabled={disabled || !selectable(selectedValue)}
          onClick={() => {
            if (!selectable(selectedValue)) return;
            bridge.insertDraft(
              `${selection.prompt}\n\nSelection from ${item.command}, result ${item.id}: ${JSON.stringify(
                {
                  [selection.field]: selectedValue,
                },
              )}`,
            );
          }}
        >
          Use selection in draft
        </button>
      )}
    </>
  );
}

function Block({
  block,
  items,
  bridge,
  disabled,
  scope,
  basePath,
  demo,
  coastal,
  open,
  close,
}: {
  block: WorkbenchBlock;
  items: UiItem[];
  bridge: HostBridge;
  disabled: boolean;
  scope: string;
  basePath: string;
  demo: boolean;
  coastal?: AppWorkbench;
  open: boolean;
  close: () => void;
}) {
  switch (block.kind) {
    case "text":
      return <p className="workbench-text">{block.text}</p>;
    case "activity":
      return <Activity title={block.title} items={items} />;
    case "prompt":
      return (
        <button
          className="workbench-action"
          disabled={disabled}
          onClick={() => bridge.insertDraft(block.text)}
        >
          {block.label}
        </button>
      );
    case "tool-table": {
      const result = latestResult(items, block);
      return (
        <section className="workbench-section">
          <h3>{block.title}</h3>
          {result ? (
            <ResultTable
              key={result.id}
              item={result}
              block={block}
              bridge={bridge}
              disabled={disabled}
            />
          ) : (
            <p className="workbench-muted">
              Waiting for a structured result from{" "}
              <strong>
                {block.server} · {block.tool}
              </strong>{" "}
              in this session.
            </p>
          )}
        </section>
      );
    }
    case "station-observations": {
      const item = latestResult(items, block);
      return item ? (
        <Suspense fallback={<p className="workbench-muted">Loading station workspace…</p>}>
          <ObservationWorkbench
            title={block.title}
            item={item}
            insertDraft={bridge.insertDraft}
            disabled={disabled}
            demo={demo}
          />
        </Suspense>
      ) : (
        <section className="domain-empty">
          <h3>{block.title}</h3>
          <p>
            Waiting for observation data from{" "}
            <strong>
              {block.server} · {block.tool}
            </strong>{" "}
            in this session.
          </p>
        </section>
      );
    }
    case "coastal-observatory":
      return coastal ? (
        <WorkbenchFrame
          plugin={coastal}
          basePath={basePath}
          scope={scope}
          items={items}
          bridge={bridge}
          disabled={disabled}
          open={open}
          close={close}
          legacySource={
            block.server && block.tool ? { server: block.server, tool: block.tool } : undefined
          }
        />
      ) : (
        <p className="workbench-muted">请安装海洋观测工作台包。</p>
      );
    case "document-review":
      return (
        <Suspense fallback={<p className="workbench-muted">Loading document workspace…</p>}>
          <DocumentWorkbench
            title={block.title}
            bridge={bridge}
            scope={scope}
            demo={demo}
            disabled={disabled}
          />
        </Suspense>
      );
  }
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
  const [views, setViews] = useState<Record<string, string>>({});
  const [zoom, setZoom] = useState(100);
  const pluginScope = plugin ? `${scope}:${workbenchKey(plugin)}` : scope;
  const app = isAppWorkbench(plugin) ? plugin : undefined;
  const declaredViews = plugin && "views" in plugin ? plugin.views : [];
  const activeView =
    declaredViews.find((view) => view.id === views[pluginScope]) ?? declaredViews[0];
  const framed = Boolean(
    app || activeView?.blocks.some((block) => block.kind === "coastal-observatory"),
  );
  const domainView = activeView?.blocks.some(
    (block) => block.kind === "station-observations" || block.kind === "document-review",
  );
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
      {declaredViews.length > 1 && (
        <nav className="workbench-views" aria-label="Workbench views">
          {declaredViews.map((view) => (
            <button
              key={view.id}
              aria-current={view.id === activeView?.id ? "page" : undefined}
              disabled={sessionLoading}
              onClick={() => setViews((current) => ({ ...current, [pluginScope]: view.id }))}
            >
              {view.title}
            </button>
          ))}
        </nav>
      )}
      <div
        className={`workbench-body${framed ? " workbench-body-frame" : ""}`}
        key={app ? workbench.frameId : `${pluginScope}:${activeView?.id || ""}`}
        data-magnified={zoom > 100 || undefined}
        style={{ "--workbench-zoom": zoom / 100 } as CSSProperties}
      >
        {demo && !domainView && !framed && <p className="workbench-muted">Example data</p>}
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
        {app && workbench.frameActive ? (
          <WorkbenchFrame
            plugin={app}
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
        ) : app ? null : activeView ? (
          activeView.blocks.map((block, index) => (
            <Block
              key={index}
              block={block}
              items={items}
              bridge={bridge}
              disabled={disabled}
              scope={`${pluginScope}:${activeView.id}:${index}`}
              basePath={basePath}
              demo={demo}
              coastal={workbench.coastal}
              open={open}
              close={close}
            />
          ))
        ) : !catalog.plugins.length && !error ? (
          <div className="workbench-section">
            <h3>No workbenches installed</h3>
            <p className="workbench-muted">
              Install a manifest on the server, then reload workbenches.
            </p>
            <code>npm run workbench:install -- path/to/workbench.json</code>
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
