/**
 * Unified DomainStateEngine for Ocean Workbench.
 * Shared single source of truth across all 5 workspaces, live NOAA host reads,
 * subscribed MCP results, and bidirectional Codex dynamic tools.
 */
import {
  BASINS,
  BASELINE_ARGO_FLOATS,
  BASELINE_MODEL_CONFIGS,
  BASELINE_STATIONS,
  BASELINE_STORMS,
  GOES_BANDS,
  QC_PRESETS,
  buildBaselineReadings,
} from "./data/baselines.mjs";
import { analyzeWaterLevelCsv } from "./engines/qc-engine.mjs";
import { validateOceanModelConfig } from "./engines/model-validator.mjs";
import {
  VDATUM_STATIONS,
  analyzeArgoProfile,
  convertVerticalDatum,
  haversineKm,
} from "./engines/ocean-physics.mjs";

export function readingsToQcCsv(readings) {
  const pts = readings?.feeds?.level?.points || [];
  if (!pts.length) return "";
  const lines = ["observed_at,water_level,quality_flag"];
  for (const pt of pts) {
    const iso = new Date(pt.time).toISOString().replace(".000Z", "Z");
    const flag = pt.quality || "V";
    lines.push(`${iso},${pt.value},${flag}`);
  }
  return lines.join("\n");
}

export function createOceanState(bridge, onChange) {
  const defaultStation = BASELINE_STATIONS[0];
  const state = {
    revision: 1,
    activeTab: "map", // map | qc | storm | profile | model
    theme: "light",
    connected: false,
    draftAvailable: false,
    statusBanner: null, // { tone: "info"|"agent"|"warn", text: string }
    pendingConfirm: null,

    // Tab 1: Map & Live Observatory
    map: {
      basinId: "us-east",
      basemap: "auto", // auto | ocean | satellite | dark | light
      tileStatus: "loading", // live | fallback | loading
      tileStyleLoaded: "ocean",
      networkFilter: "all", // all | tide | buoy
      searchQuery: "",
      remoteCatalog: [],
      catalogLoaded: false,
      hours: 24,
      stations: BASELINE_STATIONS.slice(),
      selectedStationId: defaultStation.id,
      readings: buildBaselineReadings(defaultStation, 24),
      sourceMode: "baseline", // live | cached | baseline
      loading: false,
      lastError: "",
      customOverlays: [], // published by Agent via ocean_publish_overlay
    },

    // Tab 2: Tide-Gauge QC Lab
    qc: {
      activePresetId: QC_PRESETS[0].id,
      fileName: QC_PRESETS[0].metadata.fileName,
      csvText: QC_PRESETS[0].csv,
      station: QC_PRESETS[0].metadata.station,
      unit: QC_PRESETS[0].metadata.unit,
      datum: QC_PRESETS[0].metadata.datum,
      timeColumn: "",
      levelColumn: "",
      flagColumn: "",
      gapThresholdSeconds: 600,
      exclusions: new Map(),
      analysis: null,
      notice: null,
      showSettings: false,
      subView: "triage", // triage | records | report
      issueFilter: "all",
      selectedRecordIndex: null,
      selectedGapId: null,
      sourceMode: "baseline",
    },

    // Tab 3: Cyclone, Storm Surge & GOES Satellite
    storm: {
      storms: BASELINE_STORMS.map((s) => ({ ...s, track: s.track.slice() })),
      selectedStormId: BASELINE_STORMS[0].id,
      selectedNodeId: BASELINE_STORMS[0].track[4].id,
      basemap: "auto",
      tileStatus: "loading",
      goesBand: GOES_BANDS[0].id,
      goesSectorCode: "taw", // taw | ga | eus | tpw
      goesSector: "热带大西洋/墨西哥湾 (GOES-19)",
      goesLiveStatus: "loading", // live | offline | loading
      sourceMode: "baseline",
    },

    // Tab 4: Argo Profiles & Vertical Datum Studio
    profile: {
      floats: BASELINE_ARGO_FLOATS.map((f) => ({ ...f, levels: f.levels.slice() })),
      selectedFloatId: BASELINE_ARGO_FLOATS[0].id,
      selectedDepthM: 100,
      analysis: null,
      vdatumStationId: VDATUM_STATIONS[0].id,
      vdatumValue: 2.45,
      vdatumFrom: "MLLW",
      vdatumTo: "NAVD88",
      vdatumResult: null,
      sourceMode: "baseline",
    },

    // Tab 5: Ocean Model Config Validator & Live MCP Feed
    model: {
      activeModel: "adcirc", // adcirc | schism
      configs: { ...BASELINE_MODEL_CONFIGS },
      history: { adcirc: [], schism: [] },
      selectedParam: "DT",
      validation: null,
      mcpFilter: "all",
      mcpResults: [],
      artifacts: [],
    },
  };

  function bump(banner) {
    state.revision += 1;
    if (banner) state.statusBanner = banner;
    onChange();
  }

  function recomputeQc({ keepLast = true } = {}) {
    try {
      const next = analyzeWaterLevelCsv(state.qc.csvText, {
        timeColumn: state.qc.timeColumn || undefined,
        levelColumn: state.qc.levelColumn || undefined,
        flagColumn: state.qc.flagColumn || undefined,
        gapThresholdSeconds: state.qc.gapThresholdSeconds,
        exclusions: state.qc.exclusions,
        strict: false,
      });
      state.qc.analysis = next;
      state.qc.timeColumn = next.columns.timeColumn;
      state.qc.levelColumn = next.columns.levelColumn;
      state.qc.flagColumn = next.columns.flagColumn;
      state.qc.gapThresholdSeconds = next.gapThresholdSeconds;
      state.qc.notice = next.importNotices.length ? next.importNotices.join(" ") : null;
      return true;
    } catch (err) {
      state.qc.notice = `数据解析提示：${err instanceof Error ? err.message : String(err)}`;
      if (!keepLast) state.qc.analysis = null;
      return false;
    }
  }

  function recomputeProfile() {
    const fl = state.profile.floats.find((f) => f.id === state.profile.selectedFloatId) || state.profile.floats[0];
    state.profile.selectedFloatId = fl.id;
    state.profile.analysis = analyzeArgoProfile(fl.levels);
    const station = VDATUM_STATIONS.find((s) => s.id === state.profile.vdatumStationId) || VDATUM_STATIONS[0];
    const keys = Object.keys(station.datums);
    if (!keys.includes(state.profile.vdatumFrom)) state.profile.vdatumFrom = keys[keys.length - 1];
    if (!keys.includes(state.profile.vdatumTo)) state.profile.vdatumTo = keys[0];
    state.profile.vdatumResult = convertVerticalDatum(
      station.id,
      state.profile.vdatumValue,
      state.profile.vdatumFrom,
      state.profile.vdatumTo,
    );
  }

  function recomputeModel() {
    const kind = state.model.activeModel;
    state.model.validation = validateOceanModelConfig(kind, state.model.configs[kind]);
  }

  recomputeQc();
  recomputeProfile();
  recomputeModel();

  function selectedStation() {
    return state.map.stations.find((s) => s.id === state.map.selectedStationId) || state.map.stations[0];
  }

  function nearestCompanion(station) {
    if (!station) return null;
    const otherNet = station.network === "tide" ? "buoy" : "tide";
    let best = null;
    let bestKm = Infinity;
    for (const cand of state.map.stations) {
      if (cand.network !== otherNet) continue;
      const km = haversineKm(station.lat, station.lon, cand.lat, cand.lon);
      if (km < bestKm) {
        bestKm = km;
        best = { ...cand, distanceKm: Math.round(km) };
      }
    }
    return best;
  }

  async function refreshLiveStation({ fresh = false } = {}) {
    const station = selectedStation();
    if (!station) return { ok: false, sourceMode: "baseline" };
    // Only NOAA 7-digit tide gauges or NDBC 3-8 char US buoys use coastal.readings host reader
    const isNoaaCapable =
      (station.network === "tide" && /^\d{7}$/.test(station.id)) ||
      (station.network === "buoy" && /^[A-Z0-9]{5}$/.test(station.id));
    if (!isNoaaCapable) {
      state.map.readings = buildBaselineReadings(station, state.map.hours);
      state.map.sourceMode = "baseline";
      state.map.lastError = "";
      onChange();
      return { ok: true, sourceMode: "baseline" };
    }
    state.map.loading = true;
    state.map.lastError = "";
    onChange();
    try {
      const data = await bridge.read("coastal.readings", {
        network: station.network,
        station: station.id,
        hours: String(state.map.hours),
        product: "main",
        ...(fresh ? { refresh: "1" } : {}),
      });
      if (data && data.feeds) {
        state.map.readings = { ...data, sourceMode: data.cached ? "cached" : "live" };
        state.map.sourceMode = data.cached ? "cached" : "live";
        state.map.loading = false;
        state.revision += 1;
        onChange();
        return { ok: true, sourceMode: state.map.sourceMode };
      }
    } catch {
      // Offline or sandboxed host: honestly keep baseline snapshot!
    }
    state.map.readings = buildBaselineReadings(station, state.map.hours);
    state.map.sourceMode = "baseline";
    state.map.loading = false;
    state.map.lastError = "";
    onChange();
    return { ok: false, sourceMode: "baseline" };
  }

  function selectStation(stationId, { switchBasin = true, tryLive = true } = {}) {
    let found = state.map.stations.find((s) => s.id === stationId);
    if (!found) {
      const remote = state.map.remoteCatalog.find((s) => s.id === stationId);
      if (!remote) return false;
      found = {
        id: remote.id,
        name: remote.name,
        zhName: remote.region ? `${remote.name} (${remote.region})` : remote.name,
        network: remote.network,
        basin: state.map.basinId,
        lat: remote.lat,
        lon: remote.lon,
        datum: remote.network === "tide" ? "MLLW" : "MSL",
        minorFloodM: null,
        baseLevelM: 1.2,
        ampM: 0.85,
      };
      state.map.stations.push(found);
    }
    state.map.selectedStationId = found.id;
    if (switchBasin && found.basin) state.map.basinId = found.basin;
    state.map.readings = buildBaselineReadings(found, state.map.hours);
    state.map.sourceMode = "baseline";
    state.revision += 1;
    onChange();
    if (tryLive) void refreshLiveStation({ fresh: false });
    return true;
  }

  async function loadRemoteStationCatalog() {
    if (state.map.catalogLoaded) return state.map.remoteCatalog.length;
    try {
      const [tides, buoys] = await Promise.all([
        bridge.read("coastal.stations", { network: "tide" }).catch(() => null),
        bridge.read("coastal.stations", { network: "buoy" }).catch(() => null),
      ]);
      const combined = [];
      for (const s of tides?.stations || []) {
        combined.push({ ...s, network: "tide" });
      }
      for (const s of buoys?.stations || []) {
        combined.push({ ...s, network: "buoy" });
      }
      if (combined.length) {
        state.map.remoteCatalog = combined;
        state.map.catalogLoaded = true;
        onChange();
      }
      return combined.length;
    } catch {
      return 0;
    }
  }

  function sendCurrentStationToQc() {
    const st = selectedStation();
    if (!st || st.network !== "tide") return false;
    const csv = readingsToQcCsv(state.map.readings);
    if (!csv) return false;
    loadQcSeries({
      fileName: `${st.id}_${state.map.hours}h_${state.map.sourceMode}.csv`,
      csvText: csv,
      station: `${st.zhName || st.name} (${st.id})`,
      unit: "m",
      datum: st.datum || "MLLW",
      gapThresholdSeconds: 900,
      presetId: "",
      sourceMode: state.map.sourceMode,
    });
    state.activeTab = "qc";
    bump({ tone: "info", text: `已将 ${st.zhName || st.name} 的 ${state.map.hours}h 潮位序列导入质控实验室。` });
    return true;
  }

  function loadQcSeries({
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
    sourceMode = "baseline",
  }) {
    const snapshot = { ...state.qc, exclusions: new Map(state.qc.exclusions) };
    state.qc.activePresetId = presetId;
    state.qc.fileName = fileName;
    state.qc.csvText = csvText;
    state.qc.station = station ?? "";
    state.qc.unit = unit?.trim() || "unknown";
    state.qc.datum = datum?.trim() || "unknown";
    state.qc.timeColumn = timeColumn || "";
    state.qc.levelColumn = levelColumn || "";
    state.qc.flagColumn = flagColumn || "";
    state.qc.gapThresholdSeconds = gapThresholdSeconds === undefined ? 600 : gapThresholdSeconds;
    state.qc.exclusions = new Map();
    state.qc.selectedRecordIndex = null;
    state.qc.selectedGapId = null;
    state.qc.sourceMode = sourceMode;
    const ok = recomputeQc({ keepLast: true });
    if (!ok) {
      const errMsg = state.qc.notice;
      Object.assign(state.qc, snapshot);
      state.qc.notice = `${errMsg}（已保留当前有效序列，请检查文件格式后重试）`;
      onChange();
      return false;
    }
    state.revision += 1;
    onChange();
    return true;
  }

  function toggleQcExclusion(recordIndex, reason, code = "manual_qc") {
    if (state.qc.exclusions.has(recordIndex)) {
      state.qc.exclusions.delete(recordIndex);
      state.statusBanner = { tone: "info", text: `已恢复记录 #${recordIndex} 至清洁潮位统计。` };
    } else {
      state.qc.exclusions.set(recordIndex, {
        reason: reason || "质控剔除（保留原始观测值）",
        code,
        at: new Date().toISOString(),
      });
      state.statusBanner = { tone: "info", text: `已将记录 #${recordIndex} 剔除出清洁统计（原值未修改）。` };
    }
    recomputeQc();
    state.revision += 1;
    onChange();
  }

  function updateQcMeta(patch) {
    if (patch.timeColumn && patch.timeColumn === state.qc.levelColumn) {
      patch.levelColumn = state.qc.timeColumn;
    } else if (patch.levelColumn && patch.levelColumn === state.qc.timeColumn) {
      patch.timeColumn = state.qc.levelColumn;
    }
    Object.assign(state.qc, patch);
    recomputeQc();
    state.revision += 1;
    onChange();
  }

  function updateModelConfig(modelKind, nextText, { agentDriven = false, summary = "" } = {}) {
    const kind = modelKind === "schism" ? "schism" : "adcirc";
    const prev = state.model.configs[kind];
    if (prev !== nextText) {
      state.model.history[kind].push(prev);
      if (state.model.history[kind].length > 10) state.model.history[kind].shift();
    }
    state.model.activeModel = kind;
    state.model.configs[kind] = nextText;
    recomputeModel();
    state.revision += 1;
    if (agentDriven) {
      state.activeTab = "model";
      state.statusBanner = { tone: "agent", text: `Agent 已更新 ${kind.toUpperCase()} 配置：${summary || "已自动重新校验"}` };
    }
    onChange();
    return state.model.validation;
  }

  function rollbackModelConfig(modelKind) {
    const kind = modelKind === "schism" ? "schism" : "adcirc";
    const prev = state.model.history[kind].pop();
    if (prev === undefined) return false;
    state.model.configs[kind] = prev;
    recomputeModel();
    bump({ tone: "info", text: `已回滚 ${kind.toUpperCase()} 配置至上一版本。` });
    return true;
  }

  function ingestContext(context) {
    if (context.theme === "dark" || context.theme === "light") {
      state.theme = context.theme;
    }
    state.draftAvailable = context.draftAvailable === true;
    const incomingResults = Array.isArray(context.results) ? context.results : [];
    state.model.mcpResults = incomingResults;
    state.model.artifacts = Array.isArray(context.artifacts) ? context.artifacts : [];
    // If an MCP result carries a recognizable stationId, surface it cleanly
    for (const res of incomingResults) {
      const sid = res?.data?.stationId || res?.data?.station;
      if (typeof sid === "string" && state.map.stations.some((s) => s.id === sid)) {
        state.map.sourceMode = "live";
      }
    }
    onChange();
  }

  async function sendDraft(text) {
    const ok = await bridge.insertDraft(text);
    state.statusBanner = ok
      ? { tone: "info", text: "已将上下文指令填入左侧对话输入框，可直接编辑或回车发送。" }
      : { tone: "warn", text: "左侧输入框暂不可用，请先在左侧选择或新建会话。" };
    onChange();
    return ok;
  }

  return {
    state,
    basins: BASINS,
    goesBands: GOES_BANDS,
    vdatumStations: VDATUM_STATIONS,
    qcPresets: QC_PRESETS,
    selectedStation,
    nearestCompanion,
    refreshLiveStation,
    loadRemoteStationCatalog,
    selectStation,
    sendCurrentStationToQc,
    loadQcSeries,
    toggleQcExclusion,
    updateQcMeta,
    recomputeProfile,
    recomputeModel,
    updateModelConfig,
    rollbackModelConfig,
    ingestContext,
    sendDraft,
    bump,
  };
}
