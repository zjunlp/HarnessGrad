/**
 * Tab 5: Ocean Model Config Validator (ADCIRC fort.15 / SCHISM param.nml) & Live 15-MCP Feed.
 * Covers adcirc-mcp, schism-mcp, rtofs-mcp, ofs-mcp + all subscribed ocean MCP results.
 */
import { el } from "../ui.mjs";
import { MODEL_PARAM_DOCS } from "../engines/model-validator.mjs";

const SEVERITY_META = {
  red: ["红灯错误", "ow-pill--danger"],
  amber: ["黄灯提示", "ow-pill--warn"],
  green: ["校验通过", "ow-pill--ok"],
};

export function renderModelWorkspace(store) {
  const { state } = store;
  const m = state.model;
  const kind = m.activeModel;
  const val = m.validation;
  const docs = MODEL_PARAM_DOCS[kind];
  const docKeys = Object.keys(docs);
  if (!docs[m.selectedParam]) m.selectedParam = docKeys[0];
  const activeDoc = docs[m.selectedParam];
  const canRollback = m.history[kind].length > 0;

  const editorCard = el("section", { className: "ow-card" },
    el("div", { className: "ow-card-head" },
      el("h3", { className: "ow-card-title" }, "海洋数值模式配置体检 (CFL & 物理规则)"),
      el("div", { className: "ow-pills" },
        el("span", { className: val.summary.red ? "ow-pill ow-pill--danger" : "ow-pill ow-pill--ok" }, `红 ${val.summary.red}`),
        el("span", { className: val.summary.amber ? "ow-pill ow-pill--warn" : "ow-pill" }, `黄 ${val.summary.amber}`),
        el("span", { className: "ow-pill ow-pill--ok" }, `绿 ${val.summary.green}`),
      ),
    ),
    el("div", { className: "ow-row-wrap" },
      el("div", { className: "ow-chips" },
        [["adcirc", "ADCIRC · fort.15"], ["schism", "SCHISM · param.nml"]].map(([id, lbl]) =>
          el("button", {
            type: "button",
            className: "ow-chip",
            "aria-pressed": String(kind === id),
            onClick: () => {
              m.activeModel = id;
              store.recomputeModel();
              store.bump();
            },
          }, lbl),
        ),
      ),
      canRollback
        ? el("button", {
            type: "button",
            className: "ow-btn ow-btn--sm",
            onClick: () => store.rollbackModelConfig(kind),
          }, "撤销上次修改")
        : null,
    ),
    el("textarea", {
      className: "ow-code-editor",
      rows: 9,
      spellcheck: "false",
      "aria-label": `${kind.toUpperCase()} 配置文件编辑器`,
      value: m.configs[kind],
      onInput: (e) => store.updateModelConfig(kind, e.target.value),
    }),
    el("div", { className: "ow-list" },
      val.checks.map((chk) => {
        const [sevLbl, sevCls] = SEVERITY_META[chk.severity] || ["检查", ""];
        return el("div", { className: `ow-rule ow-rule--${chk.severity}` },
          el("div", { className: "ow-card-head" },
            el("strong", {}, chk.title),
            el("span", { className: `ow-pill ${sevCls}` }, sevLbl),
          ),
          el("p", { className: "ow-muted" }, chk.detail),
          chk.suggestion
            ? el("div", { className: "ow-row-wrap" },
                el("span", { className: "ow-muted" }, `建议：${chk.suggestion}`),
                chk.severity !== "green"
                  ? el("button", {
                      type: "button",
                      className: "ow-btn ow-btn--sm ow-btn--primary",
                      disabled: !state.draftAvailable,
                      onClick: () => void store.sendDraft(
                        `请针对 ${kind.toUpperCase()} 配置中的「${chk.title}」（参数 ${chk.param}，建议：${chk.suggestion}），结合 ${kind}-mcp 调用 ocean_update_model_config 提交修复后的配置 Diff 供我审核（expectedRevision=${state.revision}）。`,
                      ),
                    }, "让 Agent 修复此项")
                  : null,
              )
            : null,
        );
      }),
    ),
    el("div", { className: "ow-doc-box" },
      el("div", { className: "ow-chips" },
        docKeys.map((k) =>
          el("button", {
            type: "button",
            className: "ow-chip",
            "aria-pressed": String(k === m.selectedParam),
            onClick: () => {
              m.selectedParam = k;
              store.bump();
            },
          }, k),
        ),
      ),
      activeDoc
        ? el("div", { className: "ow-doc-body" },
            el("strong", {}, activeDoc.name),
            el("p", { className: "ow-muted" }, activeDoc.summary),
            el("p", { className: "ow-muted" }, `安全参考区间：${activeDoc.safeRange}`),
          )
        : null,
    ),
  );

  const mcpCard = el("section", { className: "ow-card" },
    el("div", { className: "ow-card-head" },
      el("h3", { className: "ow-card-title" }, `海洋 MCP 实时回执与产物 (${m.mcpResults.length + m.artifacts.length})`),
      el("span", { className: "ow-pill ow-pill--sea" }, "已订阅 15 项海洋 MCP"),
    ),
    m.mcpResults.length
      ? el("div", { className: "ow-list" },
          m.mcpResults.map((res) =>
            el("div", { className: "ow-item" },
              el("div", { className: "ow-card-head" },
                el("strong", {}, `${res.server} · ${res.tool}`),
                el("button", {
                  type: "button",
                  className: "ow-btn ow-btn--sm",
                  disabled: !state.draftAvailable,
                  onClick: () => void store.sendDraft(
                    `请基于刚才 ${res.server}.${res.tool} 返回的结构化海洋数据，汇总关键指标并用 ocean_publish_overlay 将重点结果可视化到当前工作台（expectedRevision=${state.revision}）。`,
                  ),
                }, "追问并绘图"),
              ),
              el("pre", { className: "ow-pre" }, JSON.stringify(res.data, null, 2).slice(0, 900)),
            ),
          ),
        )
      : el("p", { className: "ow-muted" },
          "在左侧对话中调用任意海洋 MCP（如 coops-mcp、ndbc-mcp、nhc-mcp、stofs-mcp、goes-mcp、erddap-mcp、vdatum-mcp、adcirc-mcp、schism-mcp 等），其结构化回执将实时汇入此处并联动画布。"),
    m.artifacts.length
      ? el("div", { className: "ow-list" },
          m.artifacts.map((art) =>
            el("div", { className: "ow-item" },
              el("strong", {}, `Agent 结构化产物 · ${art.format}`),
              el("pre", { className: "ow-pre" }, JSON.stringify(art.data, null, 2).slice(0, 900)),
            ),
          ),
        )
      : null,
  );

  return [editorCard, mcpCard];
}
