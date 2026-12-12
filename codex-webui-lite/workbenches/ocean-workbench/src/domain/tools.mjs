/**
 * Full 6-tool Command-Registry & multi-module Agent tool handlers.
 * Implements strict expectedRevision checking, visual Diff/Preview confirmation,
 * and automatic Agent-driven tab switching + update banners.
 */
import { computeLineDiff } from "./engines/ocean-physics.mjs";
import { validateOceanModelConfig } from "./engines/model-validator.mjs";

export function createOceanTools(store) {
  const { state } = store;

  function assertRevision(expectedRevision) {
    if (expectedRevision !== state.revision) {
      throw new Error(
        `版本已变化（期望 ${expectedRevision}，当前 ${state.revision}），请先调用 ocean_inspect_workspace 重新读取最新状态。`,
      );
    }
  }

  return {
    ocean_list_capabilities: async (args = {}) => {
      const query = String(args.query || "").trim().toLowerCase();
      const catalog = [
        {
          workspace: "map",
          title: "海图观测 (Map & Live Observatory)",
          backedBy: ["coops-mcp", "ndbc-mcp", "ww3-mcp", "winds-mcp", "usgs-mcp", "erddap-mcp", "coastal.readings"],
          commands: [
            { tool: "ocean_focus_context", action: "select_station", params: "stationId, hours (24|48|72)" },
            { tool: "ocean_focus_context", action: "pipe_station_to_qc", params: "none (transfers active tide station to QC Lab)" },
            { tool: "ocean_publish_overlay", action: "map_pin", params: "label, lat, lon, tone, summary" },
          ],
        },
        {
          workspace: "qc",
          title: "潮位质控 (Tide-Gauge QC Lab)",
          backedBy: ["ocean-water-level-qc", "coops-mcp", "vdatum-mcp"],
          commands: [
            { tool: "ocean_qc_mutate", action: "configure", params: "station, unit, datum, timeColumn, levelColumn, flagColumn, gapThresholdSeconds" },
            { tool: "ocean_qc_mutate", action: "exclude | restore", params: "records (1-based indices), reason, code" },
            { tool: "ocean_qc_mutate", action: "load_csv", params: "fileName, csvText, station, unit, datum" },
          ],
        },
        {
          workspace: "storm",
          title: "台风与卫星 (Cyclones, Storm Surge & GOES)",
          backedBy: ["nhc-mcp", "recon-mcp", "stofs-mcp", "goes-mcp", "usgs-mcp"],
          commands: [
            { tool: "ocean_focus_context", action: "select_storm_node", params: "stormId, nodeId, goesBand" },
            { tool: "ocean_publish_overlay", action: "storm_track", params: "stormName, track[]" },
          ],
        },
        {
          workspace: "profile",
          title: "剖面与基准 (Argo T-S-P & VDatum Studio)",
          backedBy: ["argo", "vdatum-mcp", "erddap-mcp", "rtofs-mcp", "ofs-mcp"],
          commands: [
            { tool: "ocean_focus_context", action: "select_profile_or_datum", params: "floatId, depthM, vdatumStationId, vdatumValue, vdatumFrom, vdatumTo" },
            { tool: "ocean_publish_overlay", action: "argo_profile", params: "floatId, name, lat, lon, levels[]" },
          ],
        },
        {
          workspace: "model",
          title: "模式与MCP (ADCIRC/SCHISM Validator & Live MCP Feed)",
          backedBy: ["adcirc-mcp", "schism-mcp", "rtofs-mcp", "ofs-mcp", "all-15-ocean-mcps"],
          commands: [
            { tool: "ocean_update_model_config", action: "patch_config", params: "modelKind (adcirc|schism), configText, summary" },
          ],
        },
      ];
      const filtered = query
        ? catalog.filter((c) => JSON.stringify(c).toLowerCase().includes(query))
        : catalog;
      return {
        workbench: "ocean-workbench",
        revision: state.revision,
        activeTab: state.activeTab,
        availableStations: state.map.stations.map((s) => ({ id: s.id, name: s.zhName, network: s.network, basin: s.basin })),
        availableStorms: state.storm.storms.map((s) => ({ id: s.id, name: s.name, nodes: s.track.map((n) => n.id) })),
        availableFloats: state.profile.floats.map((f) => ({ id: f.id, name: f.name })),
        workspaces: filtered,
      };
    },

    ocean_inspect_workspace: async (args = {}) => {
      const scope = args.scope || "overview";
      const st = store.selectedStation();
      const comp = store.nearestCompanion(st);
      const base = {
        revision: state.revision,
        activeTab: state.activeTab,
        sourceModes: {
          map: state.map.sourceMode,
          qc: state.qc.sourceMode,
          storm: state.storm.sourceMode,
          profile: state.profile.sourceMode,
        },
      };

      const mapSummary = () => {
        const feeds = state.map.readings?.feeds || {};
        const lastOf = (k) => {
          const pts = feeds[k]?.points || [];
          return pts.length ? pts[pts.length - 1] : null;
        };
        return {
          basinId: state.map.basinId,
          hours: state.map.hours,
          sourceMode: state.map.sourceMode,
          station: st,
          nearestCompanion: comp,
          latest: {
            level: lastOf("level"),
            prediction: lastOf("prediction"),
            wave: lastOf("wave"),
            period: lastOf("period"),
            wind: lastOf("wind"),
            direction: lastOf("direction"),
            water: lastOf("water"),
            pressure: lastOf("pressure"),
          },
          threshold: state.map.readings?.threshold || null,
          customOverlays: state.map.customOverlays,
        };
      };

      const qcSummary = () => {
        const a = state.qc.analysis;
        if (!a) return { loaded: false };
        const offset = Math.max(0, Number(args.offset || 0));
        const limit = Math.min(30, Math.max(1, Number(args.limit || 15)));
        const selRec = a.records.find((r) => r.recordIndex === state.qc.selectedRecordIndex) || null;
        const selGap = a.gaps.find((g) => g.id === state.qc.selectedGapId) || null;
        return {
          loaded: true,
          fileName: state.qc.fileName,
          station: state.qc.station || "unknown",
          unit: state.qc.unit,
          datum: state.qc.datum,
          columns: a.columns,
          oceanography: a.oceanography,
          inspectLevelsReport: a.report,
          rawStats: a.rawStats,
          cleanStats: a.cleanStats,
          selectedRecord: selRec,
          selectedGap: selGap,
          excludedRecords: a.excludedRecords,
          flaggedRecords: a.records
            .filter((r) => r.qartodFlag !== 1 || r.issues.length || r.excluded)
            .slice(offset, offset + limit)
            .map((r) => ({
              recordIndex: r.recordIndex,
              rawTime: r.rawTime,
              rawLevel: r.rawLevel,
              residual: r.residual,
              qartodFlag: r.qartodFlag,
              issues: r.issues,
              excluded: r.excluded,
            })),
        };
      };

      const stormSummary = () => {
        const s = state.storm.storms.find((x) => x.id === state.storm.selectedStormId) || state.storm.storms[0];
        const node = s.track.find((n) => n.id === state.storm.selectedNodeId) || s.track[0];
        return {
          sourceMode: state.storm.sourceMode,
          storm: { id: s.id, name: s.name, advisory: s.advisory, stofsSummary: s.stofsSummary },
          selectedNode: node,
          trackCount: s.track.length,
          goesBand: state.storm.goesBand,
          goesSector: state.storm.goesSector,
        };
      };

      const profileSummary = () => {
        const fl = state.profile.floats.find((f) => f.id === state.profile.selectedFloatId) || state.profile.floats[0];
        const closest = (state.profile.analysis?.enriched || []).reduce((best, cur) => {
          if (!best) return cur;
          return Math.abs(cur.depth - state.profile.selectedDepthM) < Math.abs(best.depth - state.profile.selectedDepthM)
            ? cur
            : best;
        }, null);
        return {
          sourceMode: state.profile.sourceMode,
          float: { id: fl.id, name: fl.name, lat: fl.lat, lon: fl.lon, cycle: fl.cycle, dateUtc: fl.dateUtc },
          selectedDepthM: state.profile.selectedDepthM,
          nearestLevel: closest,
          analysis: {
            mixedLayerDepthM: state.profile.analysis?.mixedLayerDepthM,
            thermoclineDepthM: state.profile.analysis?.thermoclineDepthM,
            maxGradCPer100m: state.profile.analysis?.maxGradCPer100m,
          },
          vdatum: state.profile.vdatumResult,
        };
      };

      const modelSummary = () => ({
        activeModel: state.model.activeModel,
        configText: state.model.configs[state.model.activeModel],
        validation: state.model.validation,
        subscribedMcpResults: state.model.mcpResults.slice(0, 12),
        artifactsCount: state.model.artifacts.length,
      });

      if (scope === "map") return { ...base, map: mapSummary() };
      if (scope === "qc") return { ...base, qc: qcSummary() };
      if (scope === "storm") return { ...base, storm: stormSummary() };
      if (scope === "profile") return { ...base, profile: profileSummary() };
      if (scope === "model") return { ...base, model: modelSummary() };
      return {
        ...base,
        map: mapSummary(),
        qc: {
          station: state.qc.station,
          unit: state.qc.unit,
          datum: state.qc.datum,
          qartodCounts: state.qc.analysis?.oceanography.qartodCounts,
          excludedCount: state.qc.exclusions.size,
        },
        storm: stormSummary(),
        profile: profileSummary(),
        model: {
          activeModel: state.model.activeModel,
          validationSummary: state.model.validation?.summary,
          mcpResultsCount: state.model.mcpResults.length,
        },
      };
    },

    ocean_focus_context: {
      async prepare(args) {
        assertRevision(args.expectedRevision);
        return {
          preview: {
            kind: "focus",
            summary: args.summary,
            expectedRevision: args.expectedRevision,
            details: args,
          },
          async apply() {
            assertRevision(args.expectedRevision);
            if (args.tab && ["map", "qc", "storm", "profile", "model"].includes(args.tab)) {
              state.activeTab = args.tab;
            }
            if (args.stationId) store.selectStation(args.stationId, { switchBasin: true, tryLive: true });
            if (args.hours && [24, 48, 72].includes(Number(args.hours))) {
              state.map.hours = Number(args.hours);
              void store.refreshLiveStation();
            }
            if (args.pipeStationToQc === true) store.sendCurrentStationToQc();
            if (args.stormId && state.storm.storms.some((s) => s.id === args.stormId)) {
              state.storm.selectedStormId = args.stormId;
              const s = state.storm.storms.find((x) => x.id === args.stormId);
              state.storm.selectedNodeId = args.nodeId || s.track[s.track.length - 1].id;
            } else if (args.nodeId) {
              state.storm.selectedNodeId = args.nodeId;
            }
            if (args.goesBand) state.storm.goesBand = args.goesBand;
            if (args.floatId && state.profile.floats.some((f) => f.id === args.floatId)) {
              state.profile.selectedFloatId = args.floatId;
            }
            if (typeof args.depthM === "number") state.profile.selectedDepthM = Math.max(0, Math.min(2000, args.depthM));
            if (args.vdatumStationId) state.profile.vdatumStationId = args.vdatumStationId;
            if (typeof args.vdatumValue === "number") state.profile.vdatumValue = args.vdatumValue;
            if (args.vdatumFrom) state.profile.vdatumFrom = args.vdatumFrom;
            if (args.vdatumTo) state.profile.vdatumTo = args.vdatumTo;
            store.recomputeProfile();
            if (args.modelKind === "adcirc" || args.modelKind === "schism") {
              state.model.activeModel = args.modelKind;
              store.recomputeModel();
            }
            store.bump({ tone: "agent", text: `Agent 已切换工作台视图：${args.summary}` });
            return { ok: true, activeTab: state.activeTab, revision: state.revision };
          },
        };
      },
    },

    ocean_qc_mutate: {
      async prepare(args) {
        assertRevision(args.expectedRevision);
        return {
          preview: {
            kind: "qc",
            summary: args.summary,
            expectedRevision: args.expectedRevision,
            details: {
              action: args.action,
              records: args.records,
              reason: args.reason,
              station: args.station,
              unit: args.unit,
              datum: args.datum,
              fileName: args.fileName,
            },
          },
          async apply() {
            assertRevision(args.expectedRevision);
            state.activeTab = "qc";
            if (args.action === "load_csv") {
              if (!args.csvText || !args.fileName) throw new Error("load_csv 需要 fileName 与 csvText。");
              const ok = store.loadQcSeries({
                fileName: args.fileName,
                csvText: args.csvText,
                station: args.station,
                unit: args.unit,
                datum: args.datum,
                gapThresholdSeconds: args.gapThresholdSeconds,
                sourceMode: "live",
              });
              if (!ok) throw new Error(state.qc.notice || "CSV 解析失败。");
            } else if (args.action === "configure") {
              const patch = {};
              for (const k of ["station", "unit", "datum", "timeColumn", "levelColumn", "flagColumn", "gapThresholdSeconds"]) {
                if (args[k] !== undefined) patch[k] = args[k];
              }
              store.updateQcMeta(patch);
            } else if (args.action === "exclude" || args.action === "restore") {
              if (!Array.isArray(args.records) || !args.records.length) {
                throw new Error("请提供至少一条 1-based 记录编号。");
              }
              for (const idx of args.records) {
                if (args.action === "exclude") {
                  state.qc.exclusions.set(idx, {
                    reason: args.reason || "Agent 质控复核剔除",
                    code: args.code || "agent_qc",
                    at: new Date().toISOString(),
                  });
                } else {
                  state.qc.exclusions.delete(idx);
                }
              }
              store.updateQcMeta({});
            } else {
              throw new Error(`未知 QC 操作：${args.action}`);
            }
            store.bump({ tone: "agent", text: `Agent 已完成质控更新：${args.summary}` });
            return {
              ok: true,
              revision: state.revision,
              excludedCount: state.qc.exclusions.size,
              cleanStats: state.qc.analysis?.cleanStats,
              rawStats: state.qc.analysis?.rawStats,
            };
          },
        };
      },
    },

    ocean_update_model_config: {
      async prepare(args) {
        assertRevision(args.expectedRevision);
        const kind = args.modelKind === "schism" ? "schism" : "adcirc";
        const before = state.model.configs[kind];
        const after = String(args.configText || "");
        const diff = computeLineDiff(before, after);
        const afterCheck = validateOceanModelConfig(kind, after);
        return {
          preview: {
            kind: "config_diff",
            summary: args.summary,
            expectedRevision: args.expectedRevision,
            modelKind: kind.toUpperCase(),
            diff,
            afterSummary: afterCheck.summary,
          },
          async apply() {
            assertRevision(args.expectedRevision);
            const validation = store.updateModelConfig(kind, after, {
              agentDriven: true,
              summary: args.summary,
            });
            return { ok: true, revision: state.revision, validation };
          },
        };
      },
    },

    ocean_publish_overlay: {
      async prepare(args) {
        assertRevision(args.expectedRevision);
        return {
          preview: {
            kind: "overlay",
            summary: args.summary,
            expectedRevision: args.expectedRevision,
            details: { target: args.target, payload: args.payload },
          },
          async apply() {
            assertRevision(args.expectedRevision);
            if (args.target === "map_pin" && args.payload) {
              const p = args.payload;
              state.map.customOverlays.push({
                id: `ov-${Date.now()}`,
                label: String(p.label || "Agent 标注").slice(0, 48),
                lat: Number(p.lat),
                lon: Number(p.lon),
                tone: p.tone || "warn",
                summary: String(p.summary || "").slice(0, 200),
              });
              state.activeTab = "map";
            } else if (args.target === "argo_profile" && args.payload && Array.isArray(args.payload.levels)) {
              const id = String(args.payload.id || `AGENT-${Date.now().toString().slice(-4)}`);
              const entry = {
                id,
                name: String(args.payload.name || `Agent 剖面 ${id}`),
                basin: state.map.basinId,
                lat: Number(args.payload.lat || 28.0),
                lon: Number(args.payload.lon || -89.0),
                cycle: Number(args.payload.cycle || 1),
                dateUtc: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
                levels: args.payload.levels,
              };
              state.profile.floats.unshift(entry);
              state.profile.selectedFloatId = id;
              state.profile.sourceMode = "live";
              store.recomputeProfile();
              state.activeTab = "profile";
            } else if (args.target === "storm_track" && args.payload && Array.isArray(args.payload.track)) {
              const id = String(args.payload.id || `STORM-${Date.now().toString().slice(-4)}`);
              state.storm.storms.unshift({
                id,
                name: String(args.payload.name || id),
                basin: args.payload.basin || "gulf",
                advisory: String(args.payload.advisory || "Agent 实时轨迹"),
                stofsSummary: args.payload.stofsSummary || state.storm.storms[0].stofsSummary,
                track: args.payload.track,
              });
              state.storm.selectedStormId = id;
              state.storm.selectedNodeId = args.payload.track[args.payload.track.length - 1]?.id || "N1";
              state.storm.sourceMode = "live";
              state.activeTab = "storm";
            } else {
              throw new Error("overlay target 需为 map_pin、argo_profile 或 storm_track，并附有效 payload。");
            }
            store.bump({ tone: "agent", text: `Agent 已将新图层发布到画布：${args.summary}` });
            return { ok: true, revision: state.revision, activeTab: state.activeTab };
          },
        };
      },
    },
  };
}
