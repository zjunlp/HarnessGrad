import "./styles.css";
import { analyzeWaterLevelCsv, buildCleanCsv, formatDuration } from "./qc-engine.mjs";
import { renderOceanInstrument } from "./chart.mjs";
import { PRESETS } from "./demo-data.mjs";

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "className") node.className = value;
    else if (key.startsWith("on") && typeof value === "function")
      node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function downloadBlob(fileName, text, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const PHASE_LABELS = {
  flood: ["↗ 涨潮 (Flood)", "qc-pill--sea"],
  ebb: ["↘ 落潮 (Ebb)", "qc-pill--sea"],
  high_slack: ["≈ 高平潮 (High Slack)", "qc-pill--ok"],
  low_slack: ["≈ 低平潮 (Low Slack)", "qc-pill--warn"],
  unknown: ["相位未知", "qc-pill"],
};

const QARTOD_BADGE = {
  1: ["QARTOD 1 · PASS", "qc-pill--ok"],
  3: ["QARTOD 3 · SUSPECT", "qc-pill--warn"],
  4: ["QARTOD 4 · FAIL", "qc-pill--danger"],
  9: ["QARTOD 9 · MISSING", "qc-pill--danger"],
};

const ISSUE_LABELS = {
  invalid_row_width: ["行宽异常", "qc-pill--danger"],
  invalid_timestamp: ["时间非法/缺UTC偏移", "qc-pill--danger"],
  invalid_level: ["数值非法", "qc-pill--danger"],
  missing_level: ["水位缺测", "qc-pill--warn"],
  out_of_order_timestamp: ["时间乱序", "qc-pill--violet"],
  conflicting_duplicate: ["冲突重复", "qc-pill--danger"],
  duplicate_timestamp: ["重复时间戳", "qc-pill--warn"],
  flat_line_sensor: ["传感器卡死(Flat-Line)", "qc-pill--warn"],
  surge_or_spike: ["非潮残差突刺", "qc-pill--warn"],
};

export async function createWorkbench(root, bridge) {
  const state = {
    revision: 0,
    connected: false,
    draftAvailable: false,
    dragging: false,
    showSettings: false,
    activeTab: "triage",
    issueFilter: "all",
    activePresetId: PRESETS[0].id,
    fileName: null,
    csvText: null,
    station: "",
    unit: "unknown",
    datum: "unknown",
    timeColumn: "",
    levelColumn: "",
    flagColumn: "",
    gapThresholdSeconds: 600,
    exclusions: new Map(),
    analysis: null,
    notice: null, // non-destructive inline warning (never blanks the UI!)
    selectedRecordIndex: null,
    selectedGapId: null,
    artifacts: [],
    pendingConfirm: null,
    statusLine: "",
  };

  let scheduled = false;
  function scheduleRender() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      render();
    });
  }

  function applySafeRecompute({ fallbackKeepLast = true } = {}) {
    if (!state.csvText) {
      state.analysis = null;
      return true;
    }
    try {
      const next = analyzeWaterLevelCsv(state.csvText, {
        timeColumn: state.timeColumn || undefined,
        levelColumn: state.levelColumn || undefined,
        flagColumn: state.flagColumn || undefined,
        gapThresholdSeconds: state.gapThresholdSeconds,
        exclusions: state.exclusions,
        strict: false,
      });
      state.analysis = next;
      state.timeColumn = next.columns.timeColumn;
      state.levelColumn = next.columns.levelColumn;
      state.flagColumn = next.columns.flagColumn;
      state.gapThresholdSeconds = next.gapThresholdSeconds;
      state.notice = next.importNotices.length ? next.importNotices.join(" ") : null;
      return true;
    } catch (err) {
      state.notice = `数据解析提示：${err instanceof Error ? err.message : String(err)}`;
      if (!fallbackKeepLast) state.analysis = null;
      return false;
    }
  }

  function loadSeries({
    fileName,
    csvText,
    station,
    unit,
    datum,
    timeColumn,
    levelColumn,
    flagColumn,
    gapThresholdSeconds,
    presetId = "",
  }) {
    const snapshot = {
      fileName: state.fileName,
      csvText: state.csvText,
      station: state.station,
      unit: state.unit,
      datum: state.datum,
      timeColumn: state.timeColumn,
      levelColumn: state.levelColumn,
      flagColumn: state.flagColumn,
      gapThresholdSeconds: state.gapThresholdSeconds,
      exclusions: state.exclusions,
      activePresetId: state.activePresetId,
    };
    state.activePresetId = presetId;
    state.fileName = fileName;
    state.csvText = csvText;
    state.station = station ?? "";
    state.unit = unit?.trim() || "unknown";
    state.datum = datum?.trim() || "unknown";
    state.timeColumn = timeColumn || "";
    state.levelColumn = levelColumn || "";
    state.flagColumn = flagColumn || "";
    state.gapThresholdSeconds = gapThresholdSeconds === undefined ? 600 : gapThresholdSeconds;
    state.exclusions = new Map();
    state.selectedRecordIndex = null;
    state.selectedGapId = null;

    const ok = applySafeRecompute({ fallbackKeepLast: true });
    if (!ok) {
      // Restore previous working dataset so the user is NEVER trapped in an empty error screen!
      const errMsg = state.notice;
      Object.assign(state, snapshot);
      state.notice = `${errMsg}（已保留当前有效潮位序列，可检查文件后重试）`;
      scheduleRender();
      return false;
    }
    state.revision += 1;
    state.statusLine = presetId ? "" : `已载入 ${fileName}`;
    scheduleRender();
    return true;
  }

  function toggleExclusion(recordIndex, reason, code = "manual_qc") {
    if (state.exclusions.has(recordIndex)) {
      state.exclusions.delete(recordIndex);
      state.statusLine = `已恢复记录 #${recordIndex} 至清洁潮位序列`;
    } else {
      state.exclusions.set(recordIndex, {
        reason: reason || "质控剔除（保留原始观测值）",
        code,
        at: new Date().toISOString(),
      });
      state.statusLine = `已剔除记录 #${recordIndex}（原始值保持不变）`;
    }
    applySafeRecompute();
    state.revision += 1;
    scheduleRender();
  }

  async function sendToComposer(text) {
    const ok = await bridge.insertDraft(text);
    state.statusLine = ok ? "已填入左侧对话输入框。" : "当前无法写入输入框（请先在左侧选择工作目录或会话）。";
    scheduleRender();
  }

  function collectAnomalies() {
    const a = state.analysis;
    if (!a) return [];
    const items = [];
    for (const rec of a.records) {
      if (rec.qartodFlag !== 1 || rec.issues.length || rec.excluded) {
        items.push({ kind: "record", record: rec });
      }
    }
    for (const gap of a.gaps) items.push({ kind: "gap", gap });

    return items.filter((entry) => {
      if (state.issueFilter === "all") return true;
      if (state.issueFilter === "gaps") return entry.kind === "gap";
      if (entry.kind !== "record") return false;
      const r = entry.record;
      if (state.issueFilter === "fail") return r.qartodFlag === 4 || r.qartodFlag === 9;
      if (state.issueFilter === "suspect") return r.qartodFlag === 3;
      if (state.issueFilter === "excluded") return r.excluded;
      return true;
    });
  }

  function renderConfirmation() {
    const pending = state.pendingConfirm;
    if (!pending) return null;
    const { preview, resolve } = pending;
    return el("section", { className: "qc-card qc-card--confirm", role: "alertdialog" },
      el("div", { className: "qc-card-head" },
        el("h3", { className: "qc-card-title" }, `Codex 请求修改工作台：${preview.summary}`),
        el("span", { className: "qc-pill qc-pill--warn" }, `rev ${preview.expectedRevision}`),
      ),
      el("pre", { className: "qc-pre" }, JSON.stringify(preview.details, null, 2)),
      el("div", { className: "qc-toolbar" },
        el("button", { type: "button", className: "qc-btn qc-btn--primary", onClick: () => resolve(true) }, "批准执行"),
        el("button", { type: "button", className: "qc-btn qc-btn--danger", onClick: () => resolve(false) }, "拒绝"),
      ),
    );
  }

  function renderSettingsDrawer() {
    if (!state.showSettings || !state.analysis) return null;
    const headers = state.analysis.headers;
    const updateMeta = (patch) => {
      if (patch.timeColumn && patch.timeColumn === state.levelColumn) {
        patch.levelColumn = state.timeColumn;
      } else if (patch.levelColumn && patch.levelColumn === state.timeColumn) {
        patch.timeColumn = state.levelColumn;
      }
      Object.assign(state, patch);
      applySafeRecompute();
      state.revision += 1;
      scheduleRender();
    };
    return el("section", { className: "qc-card" },
      el("div", { className: "qc-card-head" },
        el("h3", { className: "qc-card-title" }, "验潮元数据与质控参数"),
        el("button", {
          type: "button",
          className: "qc-btn qc-btn--sm",
          onClick: () => {
            state.showSettings = false;
            scheduleRender();
          },
        }, "收起"),
      ),
      el("div", { className: "qc-meta-grid" },
        el("div", { className: "qc-field qc-field--wide" },
          el("label", {}, "测站名称"),
          el("input", {
            className: "qc-input",
            value: state.station,
            placeholder: "unknown",
            onChange: (e) => updateMeta({ station: e.target.value.trim() }),
          }),
        ),
        el("div", { className: "qc-field" },
          el("label", {}, "水位单位"),
          el("input", {
            className: state.unit === "unknown" ? "qc-input is-unknown" : "qc-input",
            value: state.unit,
            onChange: (e) => updateMeta({ unit: e.target.value.trim() || "unknown" }),
          }),
        ),
        el("div", { className: "qc-field" },
          el("label", {}, "垂向基准"),
          el("input", {
            className: state.datum === "unknown" ? "qc-input is-unknown" : "qc-input",
            value: state.datum,
            onChange: (e) => updateMeta({ datum: e.target.value.trim() || "unknown" }),
          }),
        ),
        el("div", { className: "qc-field" },
          el("label", {}, "断档阈值 (秒)"),
          el("input", {
            className: "qc-input",
            type: "number",
            min: 60,
            step: 60,
            value: state.gapThresholdSeconds ?? "",
            placeholder: "留空=不限",
            onChange: (e) => {
              const raw = e.target.value.trim();
              if (!raw) return updateMeta({ gapThresholdSeconds: null });
              const num = Number(raw);
              if (!Number.isFinite(num) || num <= 0) {
                state.notice = "断档阈值须为正数（秒）；留空可关闭断档告警。";
                scheduleRender();
                return;
              }
              updateMeta({ gapThresholdSeconds: num });
            },
          }),
        ),
        el("div", { className: "qc-field" },
          el("label", {}, "时间列"),
          el("select", {
            className: "qc-select",
            onChange: (e) => updateMeta({ timeColumn: e.target.value }),
          }, headers.map((h) => el("option", { value: h, selected: h === state.timeColumn }, h))),
        ),
        el("div", { className: "qc-field" },
          el("label", {}, "水位列"),
          el("select", {
            className: "qc-select",
            onChange: (e) => updateMeta({ levelColumn: e.target.value }),
          }, headers.map((h) => el("option", { value: h, selected: h === state.levelColumn }, h))),
        ),
        el("div", { className: "qc-field" },
          el("label", {}, "源质控标列"),
          el("select", {
            className: "qc-select",
            onChange: (e) => updateMeta({ flagColumn: e.target.value }),
          }, [
            el("option", { value: "__none__", selected: !state.flagColumn }, "(无)"),
            ...headers.map((h) => el("option", { value: h, selected: h === state.flagColumn }, h)),
          ]),
        ),
      ),
    );
  }

  function renderTelemetry() {
    const a = state.analysis;
    const o = a.oceanography;
    const q = o.qartodCounts;
    const total = Math.max(1, a.records.length);
    const passPct = Math.round(((q[1] || 0) / total) * 100);
    const failAndMiss = (q[4] || 0) + (q[9] || 0);
    const unitLabel = state.unit === "unknown" ? "" : state.unit;

    const jumpToFilter = (filterId) => {
      state.activeTab = "triage";
      state.issueFilter = filterId;
      scheduleRender();
    };
    const metricBtn = ({ cls, active, label, val, sub, title, onClick }) =>
      el("button", {
        type: "button",
        className: `${cls}${active ? " is-active" : ""}`,
        title,
        onClick,
      },
        el("span", { className: "qc-metric__label" }, label),
        el("span", { className: "qc-metric__val" }, val),
        sub ? el("span", { className: "qc-metric__sub" }, sub) : null,
      );

    return el("section", { className: "qc-telemetry", "aria-label": "核心潮位质控指标（点击可快速筛选）" },
      metricBtn({
        cls: "qc-metric qc-metric--sea",
        active: state.activeTab === "report",
        label: "潮差",
        val: o.tidalRange !== null ? `${o.tidalRange.toFixed(2)}${unitLabel}` : "—",
        sub: o.observedMsl !== null ? `均值 ${o.observedMsl.toFixed(2)}${unitLabel}` : "均值 —",
        title: "点击查看原始与清洁统计报告",
        onClick: () => {
          state.activeTab = "report";
          scheduleRender();
        },
      }),
      metricBtn({
        cls: passPct >= 80 ? "qc-metric qc-metric--ok" : "qc-metric qc-metric--warn",
        active: state.activeTab === "triage" && state.issueFilter === "all",
        label: "质控通过率",
        val: `${passPct}%`,
        sub: `${q[1] || 0}/${a.records.length} 条`,
        title: "点击查看全部待核查异常",
        onClick: () => jumpToFilter("all"),
      }),
      metricBtn({
        cls: failAndMiss ? "qc-metric qc-metric--danger" : "qc-metric",
        active: state.activeTab === "triage" && state.issueFilter === "fail",
        label: "严重异常 / 缺测",
        val: `${q[4] || 0} / ${q[9] || 0}`,
        sub: "点击筛选",
        title: "点击筛选严重异常与缺测点",
        onClick: () => jumpToFilter("fail"),
      }),
      metricBtn({
        cls: q[3] ? "qc-metric qc-metric--warn" : "qc-metric",
        active: state.activeTab === "triage" && state.issueFilter === "suspect",
        label: "存疑待核",
        val: `${q[3] || 0} 条`,
        sub: "点击筛选",
        title: "点击筛选存疑测点",
        onClick: () => jumpToFilter("suspect"),
      }),
      metricBtn({
        cls: a.gaps.length ? "qc-metric qc-metric--warn" : "qc-metric",
        active: state.activeTab === "triage" && state.issueFilter === "gaps",
        label: "采样断档",
        val: `${a.gaps.length} 处`,
        sub: `周期 ${formatDuration(o.nominalCadenceSeconds)}`,
        title: "点击筛选采样断档",
        onClick: () => jumpToFilter("gaps"),
      }),
      metricBtn({
        cls: "qc-metric",
        active: false,
        label: "最大非潮残差",
        val: o.maxAbsResidual !== null ? `±${o.maxAbsResidual.toFixed(2)}${unitLabel}` : "—",
        sub: o.constituents.length ? `${o.constituents.join("+")} 拟合` : "拟合不足",
        title: "点击查看原始逐行数据",
        onClick: () => {
          state.activeTab = "records";
          scheduleRender();
        },
      }),
    );
  }

  function renderInstrumentCard() {
    const a = state.analysis;
    const o = a.oceanography;
    const readout = el("div", { className: "qc-chart-readout" });
    const updateReadout = (hover) => {
      if (!hover) {
        const selRec = a.records.find((r) => r.recordIndex === state.selectedRecordIndex);
        const selGap = a.gaps.find((g) => g.id === state.selectedGapId);
        if (selRec) {
          readout.textContent =
            `选中 #${selRec.recordIndex} · ${selRec.timestampUtc || selRec.rawTime} · 实测=${selRec.rawLevel || "缺测"}${state.unit} · 残差=${selRec.residual ?? "—"} · QARTOD=${selRec.qartodFlag}${selRec.excluded ? " [已剔除]" : ""}`;
        } else if (selGap) {
          readout.textContent = `选中断档：${selGap.from} → ${selGap.to}（${formatDuration(selGap.seconds)} / ${selGap.seconds}s）`;
        } else {
          readout.textContent =
            `${a.report.start_utc || "—"} → ${a.report.end_utc || "—"} · 拟合分潮: ${o.constituents.join("+") || "样本不足"} · 点击任意测点或断档查看`;
        }
        return;
      }
      if (hover.kind === "gap") {
        readout.textContent = `通信断档 ${formatDuration(hover.gap.seconds)}：${hover.gap.from} → ${hover.gap.to}`;
      } else {
        const r = hover.record;
        readout.textContent =
          `#${r.recordIndex} · ${r.timestampUtc || r.rawTime} · 水位=${r.rawLevel || "缺测"} · 天文潮=${r.predictedLevel ?? "—"} · 残差=${r.residual ?? "—"} · flag=${r.sourceFlag || "—"}`;
      }
    };
    updateReadout(null);

    const svg = renderOceanInstrument(a, {
      unit: state.unit,
      datum: state.datum,
      selectedRecordIndex: state.selectedRecordIndex,
      selectedGapId: state.selectedGapId,
      onSelectRecord: (rec) => {
        state.selectedRecordIndex = rec.recordIndex;
        state.selectedGapId = null;
        scheduleRender();
      },
      onSelectGap: (gap) => {
        state.selectedGapId = gap.id;
        state.selectedRecordIndex = null;
        scheduleRender();
      },
      onHover: updateReadout,
    });

    const selectedRec = a.records.find((r) => r.recordIndex === state.selectedRecordIndex) || null;
    const selectedGap = a.gaps.find((g) => g.id === state.selectedGapId) || null;
    const spotlight = selectedRec
      ? el("div", { className: "qc-spotlight" },
          el("span", { className: "qc-spotlight__text" },
            `已选 #${selectedRec.recordIndex} · 水位 ${selectedRec.rawLevel || "缺测"}${state.unit === "unknown" ? "" : state.unit} · 残差 ${selectedRec.residual ?? "—"}`),
          el("div", { className: "qc-toolbar" },
            el("button", {
              type: "button",
              className: selectedRec.excluded ? "qc-btn qc-btn--sm" : "qc-btn qc-btn--sm qc-btn--danger",
              onClick: () => toggleExclusion(
                selectedRec.recordIndex,
                `QARTOD-${selectedRec.qartodFlag}: ${selectedRec.issues.join(", ") || "manual"}`,
                selectedRec.issues[0] || "qartod",
              ),
            }, selectedRec.excluded ? "恢复此点" : "剔除此点"),
            el("button", {
              type: "button",
              className: "qc-btn qc-btn--sm qc-btn--primary",
              disabled: !state.draftAvailable,
              onClick: () => void sendToComposer(
                `请用 water_level_qc_inspect 重点复核记录 #${selectedRec.recordIndex}（time="${selectedRec.rawTime}", level="${selectedRec.rawLevel}", residual=${selectedRec.residual ?? "null"}, QARTOD=${selectedRec.qartodFlag}, revision=${state.revision}），判断是否应剔除并说明原因。`,
              ),
            }, "让 Agent 分析此点"),
          ),
        )
      : selectedGap
        ? el("div", { className: "qc-spotlight" },
            el("span", { className: "qc-spotlight__text" },
              `已选断档：${selectedGap.from} → ${selectedGap.to}（${formatDuration(selectedGap.seconds)}）`),
            el("button", {
              type: "button",
              className: "qc-btn qc-btn--sm qc-btn--primary",
              disabled: !state.draftAvailable,
              onClick: () => void sendToComposer(
                `请评估潮位序列中的采样断档 ${selectedGap.from} → ${selectedGap.to}（${selectedGap.seconds}s，revision=${state.revision}），建议是否保留缺口不做插值。`,
              ),
            }, "让 Agent 评估断档"),
          )
        : null;

    return el("section", { className: "qc-card" },
      el("div", { className: "qc-card-head" },
        el("h3", { className: "qc-card-title" }, "验潮水尺 · 实测/天文潮对比 · 非潮残差"),
        el("div", { className: "qc-pills" },
          state.datum === "unknown"
            ? el("span", { className: "qc-pill qc-pill--warn" }, "⚠ 垂向基准面未知")
            : el("span", { className: "qc-pill qc-pill--sea" }, `基准: ${state.datum}`),
          el("span", { className: "qc-pill" }, `清洁样本 n=${a.cleanStats.count}`),
        ),
      ),
      readout,
      svg,
      spotlight,
      el("div", { className: "qc-legend" },
        el("span", { className: "qc-legend-item" }, el("span", { className: "qc-dot qc-dot--sea" }), "实测清洁潮位"),
        el("span", { className: "qc-legend-item" }, el("span", { className: "qc-dot qc-dot--astro" }), "M2/K1 天文潮拟合"),
        el("span", { className: "qc-legend-item" }, el("span", { className: "qc-dot qc-dot--danger" }), "FAIL(冲突/缺测)"),
        el("span", { className: "qc-legend-item" }, el("span", { className: "qc-dot qc-dot--warn" }), "SUSPECT(断档/残差/卡死)"),
        el("span", { className: "qc-legend-item" }, el("span", { className: "qc-dot qc-dot--order" }), "乱序"),
        el("span", { className: "qc-legend-item" }, el("span", { className: "qc-dot qc-dot--excl" }), "已剔除(保留原值)"),
      ),
      o.cadenceHistogram.length
        ? el("div", { className: "qc-cadence-bar" },
            el("span", {}, "采样间隔分布："),
            o.cadenceHistogram.map((b) =>
              el("span", { className: b.overThreshold ? "qc-pill qc-pill--warn" : "qc-pill" },
                `${formatDuration(b.seconds)} × ${b.count}`),
            ),
          )
        : null,
    );
  }

  function renderTriageTab() {
    const items = collectAnomalies();
    const filters = [
      ["all", "全部异常"],
      ["fail", "FAIL / 缺测"],
      ["suspect", "SUSPECT 存疑"],
      ["gaps", "采样断档"],
      ["excluded", `已剔除 (${state.exclusions.size})`],
    ];
    return el("section", { className: "qc-card" },
      el("div", { className: "qc-card-head" },
        el("h3", { className: "qc-card-title" }, `QARTOD 与结构化异常处置 (${items.length})`),
        el("button", {
          type: "button",
          className: "qc-btn qc-btn--sm",
          disabled: !state.draftAvailable,
          onClick: () => void sendToComposer(
            `请调用 water_level_qc_inspect 读取当前海洋潮位质控工作台（station=${state.station || "unknown"}, file=${state.fileName}, unit=${state.unit}, datum=${state.datum}, revision=${state.revision}），结合 ocean-water-level-qc 与 IOOS QARTOD 规范逐项复核 FAIL/SUSPECT 测点，并对确认失效的测点调用 water_level_qc_set_exclusions。`,
          ),
        }, "发送全量质控复核给 Codex"),
      ),
      el("div", { className: "qc-chips" },
        filters.map(([id, label]) =>
          el("button", {
            type: "button",
            className: "qc-chip",
            "aria-pressed": String(state.issueFilter === id),
            onClick: () => {
              state.issueFilter = id;
              scheduleRender();
            },
          }, label),
        ),
      ),
      items.length
        ? el("div", { className: "qc-list" },
            items.map((entry) => {
              if (entry.kind === "gap") {
                const g = entry.gap;
                return el("div", {
                  className: g.id === state.selectedGapId ? "qc-item is-selected" : "qc-item",
                  onClick: () => {
                    state.selectedGapId = g.id;
                    state.selectedRecordIndex = null;
                    scheduleRender();
                  },
                },
                  el("div", { className: "qc-card-head" },
                    el("strong", {}, `通信/采样断档 ${formatDuration(g.seconds)} (${g.seconds}s)`),
                    el("span", { className: "qc-pill qc-pill--warn" }, `> ${state.gapThresholdSeconds}s`),
                  ),
                  el("p", { className: "qc-muted" }, `${g.from} → ${g.to}`),
                  el("div", { className: "qc-toolbar" },
                    el("button", {
                      type: "button",
                      className: "qc-btn qc-btn--sm",
                      disabled: !state.draftAvailable,
                      onClick: (e) => {
                        e.stopPropagation();
                        void sendToComposer(
                          `请评估潮位序列中的采样断档 ${g.from} → ${g.to}（${g.seconds}s，标称周期 ${formatDuration(state.analysis.oceanography.nominalCadenceSeconds)}，revision=${state.revision}），判断是否应保持不插值并记录数据缺口。`,
                        );
                      },
                    }, "发给 Codex 分析"),
                  ),
                );
              }
              const r = entry.record;
              const [qLbl, qCls] = QARTOD_BADGE[r.qartodFlag] || ["QARTOD", "qc-pill"];
              return el("div", {
                className: r.recordIndex === state.selectedRecordIndex ? "qc-item is-selected" : "qc-item",
                onClick: () => {
                  state.selectedRecordIndex = r.recordIndex;
                  state.selectedGapId = null;
                  scheduleRender();
                },
              },
                el("div", { className: "qc-card-head" },
                  el("strong", {}, `#${r.recordIndex} · ${r.timestampUtc || r.rawTime || "(空时间)"}`),
                  el("div", { className: "qc-pills" },
                    el("span", { className: `qc-pill ${qCls}` }, qLbl),
                    r.issues.map((code) => {
                      const [lbl, cls] = ISSUE_LABELS[code] || [code, "qc-pill--warn"];
                      return el("span", { className: `qc-pill ${cls}` }, lbl);
                    }),
                    r.excluded ? el("span", { className: "qc-pill" }, "已剔除") : null,
                  ),
                ),
                el("p", { className: "qc-muted" },
                  `实测="${r.rawLevel || "缺测"}" · 天文潮=${r.predictedLevel ?? "—"} · 残差=${r.residual ?? "—"} · 源标=${r.sourceFlag || "—"}${r.duplicateGroup ? ` · 同组=#${r.duplicateGroup.records.join(",#")}` : ""}`,
                ),
                r.exclusion ? el("p", { className: "qc-muted" }, `处置记录：${r.exclusion.reason}`) : null,
                el("div", { className: "qc-toolbar" },
                  el("button", {
                    type: "button",
                    className: r.excluded ? "qc-btn qc-btn--sm" : "qc-btn qc-btn--sm qc-btn--danger",
                    onClick: (e) => {
                      e.stopPropagation();
                      toggleExclusion(
                        r.recordIndex,
                        `QARTOD-${r.qartodFlag}: ${r.issues.join(", ") || r.qartodTests.join(", ") || "manual"}`,
                        r.issues[0] || "qartod",
                      );
                    },
                  }, r.excluded ? "恢复纳入清洁统计" : "剔除出清洁统计"),
                  el("button", {
                    type: "button",
                    className: "qc-btn qc-btn--sm",
                    disabled: !state.draftAvailable,
                    onClick: (e) => {
                      e.stopPropagation();
                      void sendToComposer(
                        `请用 water_level_qc_inspect 查看记录 #${r.recordIndex}（time="${r.rawTime}", level="${r.rawLevel}", residual=${r.residual ?? "null"}, flag="${r.sourceFlag}", QARTOD=${r.qartodFlag}, issues=[${r.issues.join(", ")}], revision=${state.revision}），并给出海洋质控处置建议或直接执行剔除。`,
                      );
                    },
                  }, "引用到对话"),
                ),
              );
            }),
          )
        : el("p", { className: "qc-muted" }, "当前筛选条件下未检出异常。"),
    );
  }

  function renderRecordsTab() {
    const shortTime = (raw) => {
      if (!raw) return "∅";
      const m = String(raw).match(/(\d{2}:\d{2}(?::\d{2})?)/);
      return m ? m[1] : String(raw).slice(0, 12);
    };
    return el("section", { className: "qc-card" },
      el("div", { className: "qc-card-head" },
        el("h3", { className: "qc-card-title" }, `原始验潮序列（1-based，共 ${state.analysis.records.length} 行）`),
      ),
      el("div", { className: "qc-table-wrap" },
        el("table", { className: "qc-table" },
          el("thead", {},
            el("tr", {},
              ["#", "时间", "实测/残差", "质控", "处置"].map((h) => el("th", {}, h)),
            ),
          ),
          el("tbody", {},
            state.analysis.records.map((rec) =>
              el("tr", {
                title: `${rec.rawTime || "∅"} · 源标=${rec.sourceFlag || "—"} · ${rec.issues.join(", ") || "正常"}`,
                className: [
                  rec.recordIndex === state.selectedRecordIndex ? "is-selected" : "",
                  rec.excluded ? "is-excluded" : "",
                ].filter(Boolean).join(" "),
                onClick: () => {
                  state.selectedRecordIndex = rec.recordIndex;
                  state.selectedGapId = null;
                  scheduleRender();
                },
              },
                el("td", {}, `#${rec.recordIndex}`),
                el("td", {}, shortTime(rec.rawTime)),
                el(
                  "td",
                  {},
                  `${rec.rawLevel || "∅"}${rec.residual !== null ? ` (${rec.residual >= 0 ? "+" : ""}${rec.residual.toFixed(2)})` : ""}`,
                ),
                el("td", {}, `Q${rec.qartodFlag}${rec.issues.length ? "!" : ""}`),
                el("td", {},
                  el("button", {
                    type: "button",
                    className: "qc-btn qc-btn--sm",
                    onClick: (e) => {
                      e.stopPropagation();
                      toggleExclusion(rec.recordIndex, rec.issues.join(", ") || "Manual review");
                    },
                  }, rec.excluded ? "恢复" : "剔除"),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  function renderReportTab() {
    const a = state.analysis;
    const bundle = {
      file_name: state.fileName,
      station: state.station || "unknown",
      unit: state.unit,
      vertical_datum: state.datum,
      columns: a.columns,
      oceanography: a.oceanography,
      inspect_levels_report: a.report,
      raw_statistics: a.rawStats,
      clean_statistics: a.cleanStats,
      qc_exclusions: a.excludedRecords,
    };
    const statCard = (title, stats) =>
      el("div", { className: "qc-item" },
        el("strong", {}, title),
        el("p", { className: "qc-muted" }, `n=${stats.count} · 最低=${stats.min ?? "—"} · 最高=${stats.max ?? "—"}`),
        el("p", { className: "qc-muted" }, `均值=${stats.mean ?? "—"} · 标准差=${stats.std ?? "—"} (${state.unit})`),
      );
    return el("section", { className: "qc-card" },
      el("div", { className: "qc-card-head" },
        el("h3", { className: "qc-card-title" }, "原始 vs 清洁潮位统计 & inspect_levels.py 兼容报告"),
        el("button", {
          type: "button",
          className: "qc-btn qc-btn--sm",
          onClick: () => downloadBlob(
            `${(state.fileName || "tide").replace(/\.csv$/i, "")}_qc_report.json`,
            JSON.stringify(bundle, null, 2),
            "application/json",
          ),
        }, "导出 JSON 报告"),
      ),
      el("div", { className: "qc-stats-grid" },
        statCard("原始有限观测 (Raw)", a.rawStats),
        statCard(`清洁潮位子集 (Clean · 已剔除 ${state.exclusions.size})`, a.cleanStats),
      ),
      el("pre", { className: "qc-pre" }, JSON.stringify(a.report, null, 2)),
      state.artifacts.length
        ? el("div", { className: "qc-list" },
            el("h4", { className: "qc-card-title" }, "Codex 结构化复核产物"),
            state.artifacts.map((art) => el("pre", { className: "qc-pre" }, JSON.stringify(art.data, null, 2))),
          )
        : null,
    );
  }

  function render() {
    const fileInput = el("input", {
      type: "file",
      accept: ".csv,.txt,text/csv,text/plain",
      style: "display:none",
      onChange: async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const text = await file.text();
        loadSeries({ fileName: file.name, csvText: text, station: "", unit: "unknown", datum: "unknown" });
        fileInput.value = "";
      },
    });

    const phaseKey = state.analysis?.oceanography.tidalPhase || "unknown";
    const [phaseLbl, phaseCls] = PHASE_LABELS[phaseKey] || PHASE_LABELS.unknown;

    const app = el("div", {
      className: state.dragging ? "qc-app is-dragging" : "qc-app",
      onDragOver: (e) => {
        e.preventDefault();
        if (!state.dragging) {
          state.dragging = true;
          scheduleRender();
        }
      },
      onDragLeave: (e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        state.dragging = false;
        scheduleRender();
      },
      onDrop: async (e) => {
        e.preventDefault();
        state.dragging = false;
        const file = e.dataTransfer?.files?.[0];
        if (file) {
          const text = await file.text();
          loadSeries({ fileName: file.name, csvText: text, station: "", unit: "unknown", datum: "unknown" });
        } else {
          scheduleRender();
        }
      },
    },
      el("header", { className: "qc-header" },
        el("div", { className: "qc-head-top" },
          el("div", { className: "qc-brand" },
            el("h2", { className: "qc-title" }, "海洋潮位质控仪表台"),
            el("p", { className: "qc-subtitle" },
              `${state.station || "未命名测站"} · ${state.fileName || "拖入 CSV 即可质控"}`,
            ),
          ),
          el("div", { className: "qc-pills" },
            el("span", { className: `qc-pill ${phaseCls}` }, phaseLbl),
            el("span", { className: state.connected ? "qc-pill qc-pill--ok" : "qc-pill" },
              state.connected ? "Agent 已联动" : "本地预览",
            ),
          ),
        ),
        el("div", { className: "qc-toolbar qc-toolbar--header" },
          fileInput,
          el("select", {
            className: "qc-preset-select",
            "aria-label": "切换内置海洋验潮示例站",
            onChange: (e) => {
              const found = PRESETS.find((p) => p.id === e.target.value);
              if (found) loadSeries({ ...found.metadata, csvText: found.csv, presetId: found.id });
            },
          }, [
            ...PRESETS.map((p) => el("option", { value: p.id, selected: p.id === state.activePresetId }, p.label)),
            !state.activePresetId ? el("option", { value: "", selected: true }, `自定义: ${state.fileName || "CSV"}`) : null,
          ]),
          el("button", {
            type: "button",
            className: "qc-btn qc-btn--primary",
            disabled: !state.draftAvailable || !state.analysis,
            onClick: () => void sendToComposer(
              `请调用 water_level_qc_inspect 读取当前海洋潮位质控台（station=${state.station || "unknown"}, file=${state.fileName}, unit=${state.unit}, datum=${state.datum}, revision=${state.revision}），按 IOOS QARTOD 规范复核全部异常并提出剔除或修正建议。`,
            ),
          }, "一键请 Agent 诊断"),
        ),
        el("div", { className: "qc-toolbar-secondary" },
          el("button", { type: "button", className: "qc-btn", onClick: () => fileInput.click() }, "上传 CSV"),
          el("button", {
            type: "button",
            className: "qc-btn",
            onClick: () => {
              state.showSettings = !state.showSettings;
              scheduleRender();
            },
          }, state.showSettings ? "收起设置" : "参数设置"),
          state.analysis
            ? el("button", {
                type: "button",
                className: "qc-btn",
                onClick: () => downloadBlob(
                  `${(state.fileName || "tide").replace(/\.csv$/i, "")}_clean.csv`,
                  buildCleanCsv(state.analysis),
                  "text/csv",
                ),
              }, "导出清洁 CSV")
            : null,
        ),
        state.statusLine ? el("span", { className: "qc-status-line", role: "status" }, state.statusLine) : null,
      ),
      el("main", { className: "qc-body" },
        renderConfirmation(),
        state.notice
          ? el("section", { className: "qc-card qc-card--notice", role: "status" },
              el("div", { className: "qc-card-head" },
                el("span", { className: "qc-muted" }, state.notice),
                el("button", {
                  type: "button",
                  className: "qc-btn qc-btn--sm",
                  onClick: () => {
                    state.notice = null;
                    scheduleRender();
                  },
                }, "知道了"),
              ),
            )
          : null,
        renderSettingsDrawer(),
        state.analysis
          ? [
              renderTelemetry(),
              renderInstrumentCard(),
              el("nav", { className: "qc-tabs", role: "tablist" },
                [
                  ["triage", `QARTOD 异常处置 (${collectAnomalies().length})`],
                  ["records", `原始逐行 (${state.analysis.records.length})`],
                  ["report", "质控报告与统计"],
                ].map(([id, label]) =>
                  el("button", {
                    type: "button",
                    role: "tab",
                    className: "qc-tab",
                    "aria-selected": String(state.activeTab === id),
                    onClick: () => {
                      state.activeTab = id;
                      scheduleRender();
                    },
                  }, label),
                ),
              ),
              state.activeTab === "triage"
                ? renderTriageTab()
                : state.activeTab === "records"
                  ? renderRecordsTab()
                  : renderReportTab(),
            ]
          : null,
      ),
    );
    root.replaceChildren(app);
  }

  loadSeries({ ...PRESETS[0].metadata, csvText: PRESETS[0].csv, presetId: PRESETS[0].id });

  return {
    tools: {
      water_level_qc_inspect: async (args = {}) => {
        if (!state.analysis) return { loaded: false, revision: state.revision };
        const scope = args.scope || "summary";
        const offset = Math.max(0, Number(args.offset || 0));
        const limit = Math.min(40, Math.max(1, Number(args.limit || 25)));
        const selectedRecord = args.recordIndex
          ? state.analysis.records.find((r) => r.recordIndex === args.recordIndex) || null
          : state.analysis.records.find((r) => r.recordIndex === state.selectedRecordIndex) || null;
        const selectedGap = state.analysis.gaps.find((g) => g.id === state.selectedGapId) || null;
        const base = {
          loaded: true,
          revision: state.revision,
          fileName: state.fileName,
          station: state.station || "unknown",
          unit: state.unit,
          datum: state.datum,
          columns: state.analysis.columns,
          oceanography: state.analysis.oceanography,
          report: state.analysis.report,
          rawStats: state.analysis.rawStats,
          cleanStats: state.analysis.cleanStats,
          excludedRecords: state.analysis.excludedRecords,
          selectedRecord,
          selectedGap,
        };
        if (scope === "issues") {
          const flagged = state.analysis.records.filter((r) => r.qartodFlag !== 1 || r.issues.length || r.excluded);
          return { ...base, issueRecords: flagged.slice(offset, offset + limit), totalIssueRecords: flagged.length };
        }
        if (scope === "records") {
          return {
            ...base,
            records: state.analysis.records.slice(offset, offset + limit),
            totalRecords: state.analysis.records.length,
          };
        }
        return base;
      },

      water_level_qc_configure: {
        async prepare(args) {
          if (args.expectedRevision !== state.revision) {
            throw new Error(`Stale revision: expected ${args.expectedRevision}, current is ${state.revision}.`);
          }
          const changes = {};
          for (const key of ["station", "unit", "datum", "timeColumn", "levelColumn", "flagColumn", "gapThresholdSeconds"]) {
            if (Object.hasOwn(args, key)) changes[key] = args[key];
          }
          return {
            preview: { summary: args.summary, expectedRevision: args.expectedRevision, details: changes },
            async apply() {
              if (args.expectedRevision !== state.revision) {
                throw new Error(`Stale revision at commit: expected ${args.expectedRevision}, current is ${state.revision}.`);
              }
              Object.assign(state, changes);
              if (!state.unit) state.unit = "unknown";
              if (!state.datum) state.datum = "unknown";
              applySafeRecompute();
              state.revision += 1;
              state.statusLine = `已更新质控参数 (rev ${state.revision})`;
              scheduleRender();
              return {
                revision: state.revision,
                station: state.station || "unknown",
                unit: state.unit,
                datum: state.datum,
                columns: state.analysis?.columns || null,
                gapThresholdSeconds: state.gapThresholdSeconds,
                report: state.analysis?.report || null,
              };
            },
          };
        },
      },

      water_level_qc_set_exclusions: {
        async prepare(args) {
          if (!state.analysis) throw new Error("No CSV loaded in the workbench.");
          if (args.expectedRevision !== state.revision) {
            throw new Error(`Stale revision: expected ${args.expectedRevision}, current is ${state.revision}.`);
          }
          const maxIdx = state.analysis.records.length;
          const invalid = args.records.filter((idx) => idx < 1 || idx > maxIdx);
          if (invalid.length) throw new Error(`Record index out of range (1..${maxIdx}): ${invalid.join(", ")}`);
          return {
            preview: {
              summary: args.summary,
              expectedRevision: args.expectedRevision,
              details: { action: args.action, records: args.records, reason: args.reason, code: args.code || "agent_qc" },
            },
            async apply() {
              if (args.expectedRevision !== state.revision) {
                throw new Error(`Stale revision at commit: expected ${args.expectedRevision}, current is ${state.revision}.`);
              }
              for (const idx of args.records) {
                if (args.action === "exclude") {
                  state.exclusions.set(idx, { reason: args.reason, code: args.code || "agent_qc", at: new Date().toISOString() });
                } else {
                  state.exclusions.delete(idx);
                }
              }
              applySafeRecompute();
              state.revision += 1;
              state.statusLine = `已对记录 #${args.records.join(", #")} 执行 ${args.action} (rev ${state.revision})`;
              scheduleRender();
              return {
                revision: state.revision,
                action: args.action,
                records: args.records,
                rawStats: state.analysis.rawStats,
                cleanStats: state.analysis.cleanStats,
                oceanography: state.analysis.oceanography,
                excludedRecords: state.analysis.excludedRecords,
              };
            },
          };
        },
      },

      water_level_qc_load_csv: {
        async prepare(args) {
          if (args.expectedRevision !== state.revision) {
            throw new Error(`Stale revision: expected ${args.expectedRevision}, current is ${state.revision}.`);
          }
          const previewAnalysis = analyzeWaterLevelCsv(args.csvText, {
            timeColumn: args.timeColumn,
            levelColumn: args.levelColumn,
            flagColumn: args.flagColumn,
            gapThresholdSeconds: args.gapThresholdSeconds === undefined ? 600 : args.gapThresholdSeconds,
            strict: false,
          });
          return {
            preview: {
              summary: args.summary,
              expectedRevision: args.expectedRevision,
              details: {
                fileName: args.fileName,
                rows: previewAnalysis.report.rows,
                finite_observations: previewAnalysis.report.finite_observations,
                unit: args.unit || "unknown",
                datum: args.datum || "unknown",
              },
            },
            async apply() {
              if (args.expectedRevision !== state.revision) {
                throw new Error(`Stale revision at commit: expected ${args.expectedRevision}, current is ${state.revision}.`);
              }
              loadSeries(args);
              return {
                revision: state.revision,
                fileName: state.fileName,
                oceanography: state.analysis?.oceanography || null,
                report: state.analysis?.report || null,
              };
            },
          };
        },
      },
    },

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
      state.draftAvailable = context.draftAvailable === true;
      state.artifacts = Array.isArray(context.artifacts) ? context.artifacts : [];
      scheduleRender();
    },

    onConnection(connected) {
      state.connected = connected === true;
      scheduleRender();
    },
  };
}
