/**
 * Tab 2: Tide-Gauge QC Lab (100% parity with Step 1 ocean-water-level-qc/scripts/inspect_levels.py).
 * Combines calibrated vertical tidal datum staff, harmonic/residual plot, clickable KPI filters,
 * selected-point spotlight, non-destructive exclusions, and resilient CSV upload/export.
 */
import { el, downloadBlob, sourceModeBadge } from "../ui.mjs";
import { buildCleanCsv, formatDuration } from "../engines/qc-engine.mjs";
import { renderOceanInstrument } from "./qc-chart.mjs";

const QARTOD_BADGE = {
  1: ["QARTOD 1 · PASS", "ow-pill--ok"],
  3: ["QARTOD 3 · SUSPECT", "ow-pill--warn"],
  4: ["QARTOD 4 · FAIL", "ow-pill--danger"],
  9: ["QARTOD 9 · MISSING", "ow-pill--danger"],
};

const ISSUE_LABELS = {
  invalid_row_width: ["行宽异常", "ow-pill--danger"],
  invalid_timestamp: ["时间非法", "ow-pill--danger"],
  invalid_level: ["数值非法", "ow-pill--danger"],
  missing_level: ["水位缺测", "ow-pill--warn"],
  out_of_order_timestamp: ["时间乱序", "ow-pill--violet"],
  conflicting_duplicate: ["冲突重复", "ow-pill--danger"],
  duplicate_timestamp: ["重复时间戳", "ow-pill--warn"],
  flat_line_sensor: ["传感器卡死", "ow-pill--warn"],
  surge_or_spike: ["非潮残差突刺", "ow-pill--warn"],
};

export function renderQcWorkspace(store) {
  const { state } = store;
  const qc = state.qc;
  const a = qc.analysis;
  const fileInput = el("input", {
    type: "file",
    accept: ".csv,.txt,text/csv,text/plain",
    style: "display:none",
    onChange: async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      store.loadQcSeries({
        fileName: file.name,
        csvText: text,
        station: "",
        unit: "unknown",
        datum: "unknown",
        sourceMode: "live",
      });
      fileInput.value = "";
    },
  });

  const controlsCard = el("section", { className: "ow-card ow-card--compact" },
    el("div", { className: "ow-card-head" },
      el("h3", { className: "ow-card-title" }, "潮位数据源与质控操作"),
      sourceModeBadge(qc.sourceMode),
    ),
    el("div", { className: "ow-row-wrap" },
      fileInput,
      el("select", {
        className: "ow-select ow-select--grow",
        "aria-label": "切换潮位质控示例站",
        onChange: (e) => {
          const found = store.qcPresets.find((p) => p.id === e.target.value);
          if (found) store.loadQcSeries({ ...found.metadata, csvText: found.csv, presetId: found.id, sourceMode: "baseline" });
        },
      }, [
        ...store.qcPresets.map((p) => el("option", { value: p.id, selected: p.id === qc.activePresetId }, p.label)),
        !qc.activePresetId ? el("option", { value: "", selected: true }, `当前序列: ${qc.fileName || "CSV"}`) : null,
      ]),
      el("button", { type: "button", className: "ow-btn ow-btn--primary", onClick: () => fileInput.click() }, "上传 CSV"),
    ),
    el("div", { className: "ow-row-wrap" },
      el("button", {
        type: "button",
        className: "ow-btn ow-btn--sm",
        onClick: () => {
          qc.showSettings = !qc.showSettings;
          store.bump();
        },
      }, qc.showSettings ? "收起设置" : "列与基准设置"),
      a
        ? el("button", {
            type: "button",
            className: "ow-btn ow-btn--sm",
            onClick: () => downloadBlob(
              `${(qc.fileName || "tide").replace(/\.csv$/i, "")}_clean.csv`,
              buildCleanCsv(a),
              "text/csv",
            ),
          }, "导出清洁 CSV")
        : null,
    ),
    qc.notice
      ? el("div", { className: "ow-inline-notice", role: "status" },
          el("span", {}, qc.notice),
          el("button", {
            type: "button",
            className: "ow-btn ow-btn--sm",
            onClick: () => {
              qc.notice = null;
              store.bump();
            },
          }, "知道了"),
        )
      : null,
  );

  const settingsCard = qc.showSettings && a
    ? el("section", { className: "ow-card" },
        el("div", { className: "ow-card-head" },
          el("h3", { className: "ow-card-title" }, "验潮元数据与质控参数"),
          el("button", {
            type: "button",
            className: "ow-btn ow-btn--sm",
            onClick: () => {
              qc.showSettings = false;
              store.bump();
            },
          }, "收起"),
        ),
        el("div", { className: "ow-form-grid" },
          el("div", { className: "ow-field ow-field--wide" },
            el("label", {}, "测站名称"),
            el("input", {
              className: "ow-input",
              value: qc.station,
              placeholder: "unknown",
              onChange: (e) => store.updateQcMeta({ station: e.target.value.trim() }),
            }),
          ),
          el("div", { className: "ow-field" },
            el("label", {}, "水位单位"),
            el("input", {
              className: qc.unit === "unknown" ? "ow-input is-warn" : "ow-input",
              value: qc.unit,
              onChange: (e) => store.updateQcMeta({ unit: e.target.value.trim() || "unknown" }),
            }),
          ),
          el("div", { className: "ow-field" },
            el("label", {}, "垂向基准"),
            el("input", {
              className: qc.datum === "unknown" ? "ow-input is-warn" : "ow-input",
              value: qc.datum,
              onChange: (e) => store.updateQcMeta({ datum: e.target.value.trim() || "unknown" }),
            }),
          ),
          el("div", { className: "ow-field" },
            el("label", {}, "断档阈值 (秒)"),
            el("input", {
              className: "ow-input",
              type: "number",
              min: 60,
              step: 60,
              value: qc.gapThresholdSeconds ?? "",
              onChange: (e) => {
                const raw = e.target.value.trim();
                if (!raw) return store.updateQcMeta({ gapThresholdSeconds: null });
                const num = Number(raw);
                if (!Number.isFinite(num) || num <= 0) {
                  qc.notice = "断档阈值须为正数（秒）；留空可关闭断档告警。";
                  store.bump();
                  return;
                }
                store.updateQcMeta({ gapThresholdSeconds: num });
              },
            }),
          ),
          el("div", { className: "ow-field" },
            el("label", {}, "时间列"),
            el("select", {
              className: "ow-select",
              onChange: (e) => store.updateQcMeta({ timeColumn: e.target.value }),
            }, a.headers.map((h) => el("option", { value: h, selected: h === qc.timeColumn }, h))),
          ),
          el("div", { className: "ow-field" },
            el("label", {}, "水位列"),
            el("select", {
              className: "ow-select",
              onChange: (e) => store.updateQcMeta({ levelColumn: e.target.value }),
            }, a.headers.map((h) => el("option", { value: h, selected: h === qc.levelColumn }, h))),
          ),
          el("div", { className: "ow-field" },
            el("label", {}, "源质控标列"),
            el("select", {
              className: "ow-select",
              onChange: (e) => store.updateQcMeta({ flagColumn: e.target.value }),
            }, [
              el("option", { value: "__none__", selected: !qc.flagColumn }, "(无)"),
              ...a.headers.map((h) => el("option", { value: h, selected: h === qc.flagColumn }, h)),
            ]),
          ),
        ),
      )
    : null;

  if (!a) return [controlsCard, settingsCard];

  const o = a.oceanography;
  const q = o.qartodCounts;
  const passPct = Math.round(((q[1] || 0) / Math.max(1, a.records.length)) * 100);
  const unitLabel = qc.unit === "unknown" ? "" : qc.unit;

  const kpiBtn = (cls, active, label, val, sub, onClick) =>
    el("button", {
      type: "button",
      className: `ow-kpi ow-kpi--btn ${cls}${active ? " is-active" : ""}`,
      onClick,
    },
      el("span", { className: "ow-kpi__label" }, label),
      el("span", { className: "ow-kpi__val" }, val),
      el("span", { className: "ow-kpi__sub" }, sub),
    );

  const telemetry = el("section", { className: "ow-kpi-grid ow-kpi-grid--3" },
    kpiBtn("ow-kpi--sea", qc.subView === "report", "潮差",
      o.tidalRange !== null ? `${o.tidalRange.toFixed(2)}${unitLabel}` : "—",
      o.observedMsl !== null ? `均值 ${o.observedMsl.toFixed(2)}${unitLabel}` : "统计报告",
      () => { qc.subView = "report"; store.bump(); }),
    kpiBtn(passPct >= 80 ? "ow-kpi--ok" : "ow-kpi--warn", qc.subView === "triage" && qc.issueFilter === "all", "质控通过率",
      `${passPct}%`, `${q[1] || 0}/${a.records.length} 条`,
      () => { qc.subView = "triage"; qc.issueFilter = "all"; store.bump(); }),
    kpiBtn((q[4] || 0) + (q[9] || 0) ? "ow-kpi--danger" : "", qc.subView === "triage" && qc.issueFilter === "fail", "严重异常 / 缺测",
      `${q[4] || 0} / ${q[9] || 0}`, "点击筛选",
      () => { qc.subView = "triage"; qc.issueFilter = "fail"; store.bump(); }),
    kpiBtn(q[3] ? "ow-kpi--warn" : "", qc.subView === "triage" && qc.issueFilter === "suspect", "存疑待核",
      `${q[3] || 0} 条`, "点击筛选",
      () => { qc.subView = "triage"; qc.issueFilter = "suspect"; store.bump(); }),
    kpiBtn(a.gaps.length ? "ow-kpi--warn" : "", qc.subView === "triage" && qc.issueFilter === "gaps", "采样断档",
      `${a.gaps.length} 处`, `周期 ${formatDuration(o.nominalCadenceSeconds)}`,
      () => { qc.subView = "triage"; qc.issueFilter = "gaps"; store.bump(); }),
    kpiBtn("", qc.subView === "records", "最大非潮残差",
      o.maxAbsResidual !== null ? `±${o.maxAbsResidual.toFixed(2)}${unitLabel}` : "—",
      "查看逐行数据",
      () => { qc.subView = "records"; store.bump(); }),
  );

  const readout = el("div", { className: "ow-readout" });
  const setReadout = (hover) => {
    if (!hover) {
      readout.textContent = `${a.report.start_utc || "—"} → ${a.report.end_utc || "—"} · 拟合分潮: ${o.constituents.join("+") || "样本不足"} · 点击测点或断档立即定位`;
      return;
    }
    if (hover.kind === "gap") {
      readout.textContent = `采样断档 ${formatDuration(hover.gap.seconds)}：${hover.gap.from} → ${hover.gap.to}`;
    } else {
      const r = hover.record;
      readout.textContent = `#${r.recordIndex} · ${r.timestampUtc || r.rawTime} · 水位=${r.rawLevel || "缺测"} · 天文潮=${r.predictedLevel ?? "—"} · 残差=${r.residual ?? "—"}`;
    }
  };
  setReadout(null);

  const selRec = a.records.find((r) => r.recordIndex === qc.selectedRecordIndex) || null;
  const selGap = a.gaps.find((g) => g.id === qc.selectedGapId) || null;
  const spotlight = selRec
    ? el("div", { className: "ow-spotlight" },
        el("span", { className: "ow-spotlight__text" },
          `已选 #${selRec.recordIndex} · 水位 ${selRec.rawLevel || "缺测"}${unitLabel} · 残差 ${selRec.residual ?? "—"}`),
        el("div", { className: "ow-row-wrap" },
          el("button", {
            type: "button",
            className: selRec.excluded ? "ow-btn ow-btn--sm" : "ow-btn ow-btn--sm ow-btn--danger",
            onClick: () => store.toggleQcExclusion(selRec.recordIndex, `QARTOD-${selRec.qartodFlag}`, selRec.issues[0] || "qartod"),
          }, selRec.excluded ? "恢复此点" : "剔除此点"),
          el("button", {
            type: "button",
            className: "ow-btn ow-btn--sm ow-btn--primary",
            disabled: !state.draftAvailable,
            onClick: () => void store.sendDraft(
              `请用 ocean_inspect_workspace(scope="qc") 核查测点 #${selRec.recordIndex}（time="${selRec.rawTime}", level="${selRec.rawLevel}", residual=${selRec.residual ?? "null"}, QARTOD=${selRec.qartodFlag}, revision=${state.revision}），判断是否应调用 ocean_qc_mutate 剔除。`,
            ),
          }, "让 Agent 核查此点"),
        ),
      )
    : selGap
      ? el("div", { className: "ow-spotlight" },
          el("span", { className: "ow-spotlight__text" }, `已选断档：${selGap.from} → ${selGap.to}（${formatDuration(selGap.seconds)}）`),
          el("button", {
            type: "button",
            className: "ow-btn ow-btn--sm ow-btn--primary",
            disabled: !state.draftAvailable,
            onClick: () => void store.sendDraft(
              `请评估潮位序列断档 ${selGap.from} → ${selGap.to}（${selGap.seconds}s，revision=${state.revision}）对统计与预报的影响。`,
            ),
          }, "让 Agent 评估断档"),
        )
      : null;

  const instrumentCard = el("section", { className: "ow-card" },
    el("div", { className: "ow-card-head" },
      el("h3", { className: "ow-card-title" }, "验潮水尺 · 天文潮拟合 · 非潮残差"),
      el("div", { className: "ow-pills" },
        el("span", { className: qc.datum === "unknown" ? "ow-pill ow-pill--warn" : "ow-pill ow-pill--sea" },
          qc.datum === "unknown" ? "基准未知" : `基准 ${qc.datum}`),
        el("span", { className: "ow-pill" }, `清洁 n=${a.cleanStats.count}`),
      ),
    ),
    readout,
    renderOceanInstrument(a, {
      unit: qc.unit,
      datum: qc.datum,
      selectedRecordIndex: qc.selectedRecordIndex,
      selectedGapId: qc.selectedGapId,
      onSelectRecord: (rec) => {
        qc.selectedRecordIndex = rec.recordIndex;
        qc.selectedGapId = null;
        store.bump();
      },
      onSelectGap: (gap) => {
        qc.selectedGapId = gap.id;
        qc.selectedRecordIndex = null;
        store.bump();
      },
      onHover: setReadout,
    }),
    spotlight,
  );

  // Anomalies / Records / Report sub-switcher
  const allAnomalies = [
    ...a.records.filter((r) => r.qartodFlag !== 1 || r.issues.length || r.excluded).map((record) => ({ kind: "record", record })),
    ...a.gaps.map((gap) => ({ kind: "gap", gap })),
  ];
  const filteredAnomalies = allAnomalies.filter((entry) => {
    if (qc.issueFilter === "all") return true;
    if (qc.issueFilter === "gaps") return entry.kind === "gap";
    if (entry.kind !== "record") return false;
    if (qc.issueFilter === "fail") return entry.record.qartodFlag === 4 || entry.record.qartodFlag === 9;
    if (qc.issueFilter === "suspect") return entry.record.qartodFlag === 3;
    if (qc.issueFilter === "excluded") return entry.record.excluded;
    return true;
  });

  const subCard = el("section", { className: "ow-card" },
    el("div", { className: "ow-card-head" },
      el("div", { className: "ow-chips" },
        [
          ["triage", `异常处置 (${allAnomalies.length})`],
          ["records", `原始逐行 (${a.records.length})`],
          ["report", "统计与报告"],
        ].map(([id, lbl]) =>
          el("button", {
            type: "button",
            className: "ow-chip",
            "aria-pressed": String(qc.subView === id),
            onClick: () => {
              qc.subView = id;
              store.bump();
            },
          }, lbl),
        ),
      ),
      qc.subView === "report"
        ? el("button", {
            type: "button",
            className: "ow-btn ow-btn--sm",
            onClick: () => downloadBlob(
              `${(qc.fileName || "tide").replace(/\.csv$/i, "")}_qc_report.json`,
              JSON.stringify({ station: qc.station, unit: qc.unit, datum: qc.datum, report: a.report, rawStats: a.rawStats, cleanStats: a.cleanStats }, null, 2),
              "application/json",
            ),
          }, "导出 JSON 报告")
        : null,
    ),
    qc.subView === "triage"
      ? [
          el("div", { className: "ow-chips" },
            [
              ["all", "全部"],
              ["fail", "FAIL/缺测"],
              ["suspect", "存疑"],
              ["gaps", "断档"],
              ["excluded", `已剔除 (${qc.exclusions.size})`],
            ].map(([id, lbl]) =>
              el("button", {
                type: "button",
                className: "ow-chip",
                "aria-pressed": String(qc.issueFilter === id),
                onClick: () => {
                  qc.issueFilter = id;
                  store.bump();
                },
              }, lbl),
            ),
          ),
          filteredAnomalies.length
            ? el("div", { className: "ow-list" },
                filteredAnomalies.slice(0, 12).map((entry) => {
                  if (entry.kind === "gap") {
                    const g = entry.gap;
                    return el("div", {
                      className: g.id === qc.selectedGapId ? "ow-item is-selected" : "ow-item",
                      onClick: () => { qc.selectedGapId = g.id; qc.selectedRecordIndex = null; store.bump(); },
                    },
                      el("div", { className: "ow-card-head" },
                        el("strong", {}, `采样断档 ${formatDuration(g.seconds)}`),
                        el("span", { className: "ow-pill ow-pill--warn" }, `${g.seconds}s`),
                      ),
                      el("p", { className: "ow-muted" }, `${g.from} → ${g.to}`),
                    );
                  }
                  const r = entry.record;
                  const [qLbl, qCls] = QARTOD_BADGE[r.qartodFlag] || ["QARTOD", ""];
                  return el("div", {
                    className: r.recordIndex === qc.selectedRecordIndex ? "ow-item is-selected" : "ow-item",
                    onClick: () => { qc.selectedRecordIndex = r.recordIndex; qc.selectedGapId = null; store.bump(); },
                  },
                    el("div", { className: "ow-card-head" },
                      el("strong", {}, `#${r.recordIndex} · ${r.timestampUtc || r.rawTime}`),
                      el("div", { className: "ow-pills" },
                        el("span", { className: `ow-pill ${qCls}` }, qLbl),
                        ...r.issues.map((code) => {
                          const [lbl, cls] = ISSUE_LABELS[code] || [code, "ow-pill--warn"];
                          return el("span", { className: `ow-pill ${cls}` }, lbl);
                        }),
                      ),
                    ),
                    el("p", { className: "ow-muted" }, `实测=${r.rawLevel || "缺测"} · 天文潮=${r.predictedLevel ?? "—"} · 残差=${r.residual ?? "—"} · 源标=${r.sourceFlag || "—"}`),
                    el("div", { className: "ow-row-wrap" },
                      el("button", {
                        type: "button",
                        className: r.excluded ? "ow-btn ow-btn--sm" : "ow-btn ow-btn--sm ow-btn--danger",
                        onClick: (e) => {
                          e.stopPropagation();
                          store.toggleQcExclusion(r.recordIndex, `QARTOD-${r.qartodFlag}`, r.issues[0] || "qartod");
                        },
                      }, r.excluded ? "恢复纳入清洁统计" : "剔除出清洁统计"),
                    ),
                  );
                }),
              )
            : el("p", { className: "ow-muted" }, "当前筛选条件下未检出异常。"),
        ]
      : qc.subView === "records"
        ? el("div", { className: "ow-table-wrap" },
            el("table", { className: "ow-table" },
              el("thead", {}, el("tr", {}, ["#", "时间", "水位", "残差", "QARTOD", "处置"].map((h) => el("th", {}, h)))),
              el("tbody", {},
                a.records.slice(0, 60).map((r) =>
                  el("tr", { className: r.excluded ? "is-excluded" : "" },
                    el("td", {}, `#${r.recordIndex}`),
                    el("td", {}, (r.rawTime || "∅").replace(/^\d{4}-/, "")),
                    el("td", {}, r.rawLevel || "∅"),
                    el("td", {}, r.residual !== null ? `${r.residual >= 0 ? "+" : ""}${r.residual.toFixed(2)}` : "—"),
                    el("td", {}, String(r.qartodFlag)),
                    el("td", {},
                      el("button", {
                        type: "button",
                        className: "ow-btn ow-btn--sm",
                        onClick: () => store.toggleQcExclusion(r.recordIndex, "人工逐行复核"),
                      }, r.excluded ? "恢复" : "剔除"),
                    ),
                  ),
                ),
              ),
            ),
          )
        : [
            el("div", { className: "ow-kpi-grid ow-kpi-grid--2" },
              el("div", { className: "ow-kpi" },
                el("span", { className: "ow-kpi__label" }, "原始有限观测 (Raw)"),
                el("span", { className: "ow-kpi__val" }, `n=${a.rawStats.count}`),
                el("span", { className: "ow-kpi__sub" }, `均值 ${a.rawStats.mean ?? "—"} · 极值 ${a.rawStats.min ?? "—"}~${a.rawStats.max ?? "—"}`),
              ),
              el("div", { className: "ow-kpi ow-kpi--ok" },
                el("span", { className: "ow-kpi__label" }, `清洁子集 (已剔除 ${qc.exclusions.size})`),
                el("span", { className: "ow-kpi__val" }, `n=${a.cleanStats.count}`),
                el("span", { className: "ow-kpi__sub" }, `均值 ${a.cleanStats.mean ?? "—"} · 标准差 ${a.cleanStats.std ?? "—"}`),
              ),
            ),
            el("pre", { className: "ow-pre" }, JSON.stringify(a.report, null, 2)),
          ],
  );

  return [controlsCard, settingsCard, telemetry, instrumentCard, subCard];
}
