/**
 * Ocean Workbench (domain-workbench.v1) main entry.
 * Unifies all 5 operational oceanography workspaces, live NOAA reads,
 * HITL visual diff/preview approvals, dynamic Co-Pilot dock, and 6 Agent tools.
 */
import "./styles.css";
import { el } from "./ui.mjs";
import { createOceanState } from "./state.mjs";
import { buildContextualActions } from "./copilot.mjs";
import { createOceanTools } from "./tools.mjs";
import { renderMapWorkspace } from "./views/map-view.mjs";
import { renderQcWorkspace } from "./views/qc-view.mjs";
import { renderStormWorkspace } from "./views/storm-view.mjs";
import { renderProfileWorkspace } from "./views/profile-view.mjs";
import { renderModelWorkspace } from "./views/model-view.mjs";

const TABS = [
  ["map", "海图观测"],
  ["qc", "潮位质控"],
  ["storm", "台风卫星"],
  ["profile", "剖面基准"],
  ["model", "模式工具"],
];

export async function createWorkbench(root, bridge) {
  let scheduled = false;
  let dragging = false;

  function scheduleRender() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      render();
    });
  }

  const store = createOceanState(bridge, scheduleRender);
  const { state } = store;

  function renderConfirmation() {
    const pending = state.pendingConfirm;
    if (!pending) return null;
    const { preview, resolve } = pending;
    const diffBody =
      preview.kind === "config_diff" && Array.isArray(preview.diff)
        ? el("div", { className: "ow-diff-box" },
            preview.diff.length
              ? preview.diff.map((h) =>
                  el("div", { className: `ow-diff-line ow-diff-line--${h.kind}` },
                    `${h.kind === "add" ? "+" : "-"} L${h.line}: ${h.text}`),
                )
              : el("p", { className: "ow-muted" }, "配置内容未发生变化。"),
            preview.afterSummary
              ? el("p", { className: "ow-muted" },
                  `应用后校验预期：红灯 ${preview.afterSummary.red} · 黄灯 ${preview.afterSummary.amber} · 绿灯 ${preview.afterSummary.green}`)
              : null,
          )
        : el("pre", { className: "ow-pre" }, JSON.stringify(preview.details, null, 2));

    return el("section", { className: "ow-card ow-card--confirm", role: "alertdialog", "aria-label": "确认 Agent 修改" },
      el("div", { className: "ow-card-head" },
        el("h3", { className: "ow-card-title" }, `Agent 请求执行操作：${preview.summary}`),
        el("span", { className: "ow-pill ow-pill--warn" }, "待你批准"),
      ),
      diffBody,
      el("div", { className: "ow-row-wrap" },
        el("button", { type: "button", className: "ow-btn ow-btn--primary", onClick: () => resolve(true) }, "批准执行"),
        el("button", { type: "button", className: "ow-btn ow-btn--danger", onClick: () => resolve(false) }, "拒绝"),
      ),
    );
  }

  function renderWorkspaceBody() {
    if (state.activeTab === "map") return renderMapWorkspace(store);
    if (state.activeTab === "qc") return renderQcWorkspace(store);
    if (state.activeTab === "storm") return renderStormWorkspace(store);
    if (state.activeTab === "profile") return renderProfileWorkspace(store);
    return renderModelWorkspace(store);
  }

  function renderCoPilotDock() {
    const actions = buildContextualActions(store);
    return el("footer", { className: "ow-copilot", "aria-label": "上下文智能协同动作" },
      el("div", { className: "ow-copilot-head" },
        el("span", { className: "ow-copilot-title" }, "智能协同 · 点一下填入左侧对话"),
      ),
      el("div", { className: "ow-copilot-actions" },
        actions.map((act) =>
          el("button", {
            type: "button",
            className: act.primary ? "ow-btn ow-btn--primary ow-copilot-btn" : "ow-btn ow-copilot-btn",
            "data-qa-draft": "true",
            disabled: !state.draftAvailable,
            onClick: () => void store.sendDraft(act.prompt),
          }, act.label),
        ),
      ),
    );
  }

  function render() {
    const app = el("div", {
      className: dragging ? "ow-app is-dragging" : "ow-app",
      onDragOver: (e) => {
        e.preventDefault();
        if (!dragging) {
          dragging = true;
          scheduleRender();
        }
      },
      onDragLeave: (e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        dragging = false;
        scheduleRender();
      },
      onDrop: async (e) => {
        e.preventDefault();
        dragging = false;
        const file = e.dataTransfer?.files?.[0];
        if (file) {
          const text = await file.text();
          store.loadQcSeries({
            fileName: file.name,
            csvText: text,
            station: "",
            unit: "unknown",
            datum: "unknown",
            sourceMode: "live",
          });
          state.activeTab = "qc";
          store.bump({ tone: "info", text: `已将 ${file.name} 载入潮位质控台。` });
        } else {
          scheduleRender();
        }
      },
    },
      el("header", { className: "ow-header" },
        el("div", { className: "ow-head-top" },
          el("div", { className: "ow-brand" },
            el("h2", { className: "ow-title" }, "海洋科学智能工作台"),
            el("p", { className: "ow-subtitle" }, "海图观测 · 潮位质控 · 台风卫星 · 剖面基准 · 数值模式"),
          ),
          el("div", { className: "ow-pills" },
            el("span", { className: state.connected ? "ow-pill ow-pill--ok" : "ow-pill" },
              state.connected ? "Agent 已联动" : "本地模式",
            ),
          ),
        ),
        el("nav", { className: "ow-tabs", role: "tablist", "aria-label": "海洋工作台模块切换" },
          TABS.map(([id, label]) =>
            el("button", {
              type: "button",
              role: "tab",
              className: "ow-tab",
              "aria-selected": String(state.activeTab === id),
              onClick: () => {
                state.activeTab = id;
                scheduleRender();
              },
            }, label),
          ),
        ),
      ),
      state.statusBanner
        ? el("div", { className: `ow-banner ow-banner--${state.statusBanner.tone}`, role: "status" },
            el("span", {}, state.statusBanner.text),
            el("button", {
              type: "button",
              className: "ow-btn ow-btn--sm",
              onClick: () => {
                state.statusBanner = null;
                scheduleRender();
              },
            }, "关闭"),
          )
        : null,
      el("main", { className: "ow-body" },
        renderConfirmation(),
        ...renderWorkspaceBody(),
      ),
      renderCoPilotDock(),
    );

    root.replaceChildren(app);
  }

  render();
  // Opportunistically hydrate live NOAA station catalog & telemetry (honestly keeps baseline if offline)
  void store.refreshLiveStation({ fresh: false });
  void store.loadRemoteStationCatalog();

  return {
    tools: createOceanTools(store),
    confirm(preview, { signal }) {
      return new Promise((resolve) => {
        const finish = (accepted) => {
          signal?.removeEventListener("abort", onAbort);
          state.pendingConfirm = null;
          scheduleRender();
          resolve(accepted);
        };
        const onAbort = () => finish(false);
        signal?.addEventListener("abort", onAbort, { once: true });
        state.pendingConfirm = { preview, resolve: finish };
        scheduleRender();
      });
    },
    onContext(context) {
      store.ingestContext(context);
    },
    onConnection(connected) {
      state.connected = connected === true;
      scheduleRender();
    },
  };
}
