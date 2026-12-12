import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeWaterLevelCsv, buildCleanCsv } from "../workbenches/ocean-workbench/src/domain/engines/qc-engine.mjs";
import {
  VDATUM_STATIONS,
  analyzeArgoProfile,
  beaufortScale,
  computeLineDiff,
  convertVerticalDatum,
  douglasWaveScale,
  haversineKm,
  relaxVerticalLabels,
  sigmaT,
} from "../workbenches/ocean-workbench/src/domain/engines/ocean-physics.mjs";
import { validateOceanModelConfig } from "../workbenches/ocean-workbench/src/domain/engines/model-validator.mjs";
import { BASELINE_ARGO_FLOATS, BASELINE_MODEL_CONFIGS, QC_PRESETS } from "../workbenches/ocean-workbench/src/domain/data/baselines.mjs";
import { createOceanState } from "../workbenches/ocean-workbench/src/domain/state.mjs";
import { buildContextualActions } from "../workbenches/ocean-workbench/src/domain/copilot.mjs";
import { createOceanTools } from "../workbenches/ocean-workbench/src/domain/tools.mjs";
import { resolveGoesUrl, resolveTileUrl } from "../server/workbench/tiles.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const inspectLevelsPy = path.resolve(
  here,
  "../../harnessgrad/plugins/sources/ocean-water-level-qc/scripts/inspect_levels.py",
);

function createMockBridge() {
  const drafts = [];
  return {
    drafts,
    async insertDraft(text) {
      drafts.push(text);
      return true;
    },
    async read() {
      throw new Error("offline synthetic test");
    },
  };
}

test("ocean-workbench QC engine matches Step 1 inspect_levels.py report identically", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ocean-wb-qc-parity-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const csvPath = path.join(dir, "zhoushan.csv");
  const csvWithWidthIssue = `${QC_PRESETS[0].csv}\n2026-12-10T04:00:00Z,1.08\n`;
  await fs.writeFile(csvPath, csvWithWidthIssue, "utf8");

  const pyStdout = execFileSync(
    "python3",
    [
      inspectLevelsPy,
      csvPath,
      "--time-column",
      "observed_at",
      "--level-column",
      "water_level",
      "--gap-threshold-seconds",
      "600",
    ],
    { encoding: "utf8" },
  );
  const pyReport = JSON.parse(pyStdout);
  const jsAnalysis = analyzeWaterLevelCsv(csvWithWidthIssue, {
    timeColumn: "observed_at",
    levelColumn: "water_level",
    flagColumn: "quality_flag",
    gapThresholdSeconds: 600,
    strict: true,
  });

  assert.deepEqual(jsAnalysis.report, pyReport);
});

test("ocean-physics computes seawater sigma-t, Argo MLD/thermocline, VDatum shifts, scales, and collision-free labels", () => {
  // Standard UNESCO 1981 reference check: T=10C, S=35 PSU => sigma-t ~ 26.97
  const st = sigmaT(10, 35);
  assert.ok(st !== null && Math.abs(st - 26.97) < 0.05, `Unexpected sigma-t: ${st}`);

  // Haversine sanity: Boston Harbor (42.354, -71.05) to Buoy 44013 (42.346, -70.651) ~ 33 km
  const km = haversineKm(42.354, -71.05, 42.346, -70.651);
  assert.ok(km > 30 && km < 36, `Unexpected distance: ${km}`);

  assert.equal(beaufortScale(18.5).force, 8);
  assert.equal(douglasWaveScale(3.2).code, 5);

  const argo = analyzeArgoProfile(BASELINE_ARGO_FLOATS[0].levels);
  assert.ok(argo.mixedLayerDepthM !== null && argo.mixedLayerDepthM > 0);
  assert.ok(argo.thermoclineDepthM !== null && argo.thermoclineDepthM >= argo.mixedLayerDepthM);
  assert.equal(argo.enriched.length, BASELINE_ARGO_FLOATS[0].levels.length);

  // VDatum conversion for Boston 8443970: MLLW 2.45 -> NAVD88 = 2.45 + 0 - 1.608 = 0.842
  const vd = convertVerticalDatum(VDATUM_STATIONS[0].id, 2.45, "MLLW", "NAVD88");
  assert.ok(vd !== null);
  assert.equal(vd.converted, 0.842);
  assert.equal(vd.shift, -1.608);

  // Tightly clustered datum ticks (Galveston MHHW 0.562, MHW 0.511, MSL 0.305, MTL 0.296)
  const relaxed = relaxVerticalLabels(
    [
      { key: "MHHW", y: 20 },
      { key: "MHW", y: 23 },
      { key: "NAVD88", y: 40 },
      { key: "MSL", y: 50 },
      { key: "MTL", y: 51 },
      { key: "MLW", y: 78 },
      { key: "MLLW", y: 90 },
    ],
    18,
    180,
    16,
  );
  for (let i = 1; i < relaxed.length; i++) {
    const gap = relaxed[i].labelY - relaxed[i - 1].labelY;
    assert.ok(gap >= 16, `Expected >=16px gap between ${relaxed[i - 1].key} and ${relaxed[i].key}, got ${gap}`);
  }

  const diff = computeLineDiff("12.0 ! DT\n6.0 ! DRAMP", "2.0 ! DT\n6.0 ! DRAMP");
  assert.deepEqual(diff, [
    { kind: "del", line: 1, text: "12.0 ! DT" },
    { kind: "add", line: 1, text: "2.0 ! DT" },
  ]);
});

test("model-validator flags ADCIRC CFL & DRAMP errors and passes once fixed; validates SCHISM param.nml", () => {
  const brokenAdcirc = validateOceanModelConfig("adcirc", BASELINE_MODEL_CONFIGS.adcirc);
  assert.equal(brokenAdcirc.status, "fail");
  assert.equal(brokenAdcirc.summary.red, 2);
  assert.ok(brokenAdcirc.checks.some((c) => c.id === "adcirc-dt-cfl" && c.severity === "red"));
  assert.ok(brokenAdcirc.checks.some((c) => c.id === "adcirc-dramp-ge-rnday" && c.severity === "red"));

  const fixedText = BASELINE_MODEL_CONFIGS.adcirc
    .replace("12.0 ! DT", "2.0 ! DT")
    .replace("6.0 ! DRAMP", "2.0 ! DRAMP");
  const cleanAdcirc = validateOceanModelConfig("adcirc", fixedText);
  assert.equal(cleanAdcirc.status, "pass");
  assert.equal(cleanAdcirc.summary.red, 0);

  const schismCheck = validateOceanModelConfig("schism", BASELINE_MODEL_CONFIGS.schism);
  assert.equal(schismCheck.status, "warn");
  assert.equal(schismCheck.summary.red, 0);
  assert.ok(schismCheck.checks.some((c) => c.id === "schism-indvel-warn" && c.severity === "amber"));
});

test("ocean-workbench Co-Pilot adapts across all 5 workspaces and 6 dynamic tools enforce revision & visual Diff", async () => {
  const bridge = createMockBridge();
  const store = createOceanState(bridge, () => {});
  const tools = createOceanTools(store);

  // Co-Pilot actions must dynamically change across all 5 tabs (no hardcoded single button)
  const tabActionSets = [];
  for (const tab of ["map", "qc", "storm", "profile", "model"]) {
    store.state.activeTab = tab;
    const actions = buildContextualActions(store);
    assert.equal(actions.length, 3, `Expected 3 contextual actions on tab ${tab}`);
    assert.ok(actions[0].primary);
    tabActionSets.push(actions.map((a) => a.id).join(","));
  }
  assert.equal(new Set(tabActionSets).size, 5, "Each workspace tab must produce distinct Co-Pilot actions");

  // 1. ocean_list_capabilities returns all 5 workspaces
  const caps = await tools.ocean_list_capabilities({});
  assert.equal(caps.workspaces.length, 5);
  assert.ok(caps.availableStations.length >= 6);

  // 2. ocean_inspect_workspace reads structured state
  const overview = await tools.ocean_inspect_workspace({ scope: "overview" });
  assert.equal(overview.revision, store.state.revision);
  assert.ok(overview.map.station.id);

  // 3. Stale expectedRevision must be rejected cleanly
  await assert.rejects(
    () =>
      tools.ocean_focus_context.prepare({
        expectedRevision: store.state.revision + 99,
        summary: "stale check",
        tab: "storm",
      }),
    /版本已变化/,
  );

  // 4. ocean_focus_context pipes tide station -> QC Lab and updates revision
  const focusPrepared = await tools.ocean_focus_context.prepare({
    expectedRevision: store.state.revision,
    summary: "把当前潮位站导入质控",
    stationId: "8443970",
    pipeStationToQc: true,
  });
  const focusRes = await focusPrepared.apply();
  assert.equal(focusRes.ok, true);
  assert.equal(store.state.activeTab, "qc");
  assert.ok(store.state.qc.station.includes("8443970"));

  // 5. ocean_qc_mutate excludes a flagged record without altering raw stats
  store.loadQcSeries({
    fileName: QC_PRESETS[0].metadata.fileName,
    csvText: QC_PRESETS[0].csv,
    station: QC_PRESETS[0].metadata.station,
    unit: QC_PRESETS[0].metadata.unit,
    datum: QC_PRESETS[0].metadata.datum,
    gapThresholdSeconds: 600,
    presetId: QC_PRESETS[0].id,
  });
  const qcPrepared = await tools.ocean_qc_mutate.prepare({
    expectedRevision: store.state.revision,
    summary: "剔除 00:48Z 突刺",
    action: "exclude",
    records: [10],
    reason: "QARTOD 突刺复核",
  });
  const qcRes = await qcPrepared.apply();
  assert.equal(qcRes.ok, true);
  assert.equal(qcRes.excludedCount, 1);
  assert.equal(qcRes.rawStats.max, 3.46);
  assert.equal(qcRes.cleanStats.max, 2.68);
  assert.ok(!buildCleanCsv(store.state.qc.analysis).includes("\n10,"));

  // 6. ocean_update_model_config produces a line Diff preview, applies cleanly, and supports rollback
  const fixedAdcirc = store.state.model.configs.adcirc
    .replace("12.0 ! DT", "2.0 ! DT")
    .replace("6.0 ! DRAMP", "2.0 ! DRAMP");
  const modelPrepared = await tools.ocean_update_model_config.prepare({
    expectedRevision: store.state.revision,
    summary: "修复 ADCIRC CFL 与预热步长",
    modelKind: "adcirc",
    configText: fixedAdcirc,
  });
  assert.equal(modelPrepared.preview.kind, "config_diff");
  assert.equal(modelPrepared.preview.diff.length, 4);
  assert.equal(modelPrepared.preview.afterSummary.red, 0);
  const modelRes = await modelPrepared.apply();
  assert.equal(modelRes.ok, true);
  assert.equal(modelRes.validation.status, "pass");
  assert.equal(store.state.activeTab, "model");

  assert.equal(store.rollbackModelConfig("adcirc"), true);
  assert.equal(store.state.model.validation.status, "fail");

  // 7. ocean_publish_overlay adds a map pin cleanly
  const pinPrepared = await tools.ocean_publish_overlay.prepare({
    expectedRevision: store.state.revision,
    summary: "标注冷涡中心",
    target: "map_pin",
    payload: { label: "中尺度冷涡", lat: 39.8, lon: -71.5, tone: "warn", summary: "SST -2.4C 异常" },
  });
  const pinRes = await pinPrepared.apply();
  assert.equal(pinRes.ok, true);
  assert.equal(store.state.activeTab, "map");
  assert.equal(store.state.map.customOverlays.length, 1);
});

test("host map-tile and GOES proxy URL resolvers strictly allowlist styles, sectors, bands, and integer bounds", () => {
  assert.equal(
    resolveTileUrl("ocean", 4, 5, 6),
    "https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Base/MapServer/tile/4/6/5",
  );
  assert.equal(
    resolveTileUrl("ocean-ref", 3, 2, 3),
    "https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Reference/MapServer/tile/3/3/2",
  );
  assert.equal(
    resolveTileUrl("dark", 5, 10, 12),
    "https://a.basemaps.cartocdn.com/dark_all/5/10/12.png",
  );
  assert.equal(resolveTileUrl("evil-host", 4, 5, 6), null);
  assert.equal(resolveTileUrl("ocean", 15, 0, 0), null);
  assert.equal(resolveTileUrl("ocean", 2, 4, 0), null);
  assert.equal(resolveTileUrl("ocean", -1, 0, 0), null);

  assert.equal(
    resolveGoesUrl("taw", "13"),
    "https://cdn.star.nesdis.noaa.gov/GOES19/ABI/SECTOR/taw/13/900x540.jpg",
  );
  assert.equal(
    resolveGoesUrl("tpw", "geocolor"),
    "https://cdn.star.nesdis.noaa.gov/GOES18/ABI/SECTOR/tpw/GEOCOLOR/900x540.jpg",
  );
  assert.equal(resolveGoesUrl("../etc", "13"), null);
  assert.equal(resolveGoesUrl("taw", "99"), null);
});
