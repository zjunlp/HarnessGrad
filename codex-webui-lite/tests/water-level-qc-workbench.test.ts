import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeWaterLevelCsv, buildCleanCsv } from "../workbenches/water-level-qc/src/domain/qc-engine.mjs";
import { PRESETS, SAMPLE_CSV } from "../workbenches/water-level-qc/src/domain/demo-data.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const inspectLevelsPy = path.resolve(
  here,
  "../../harnessgrad/plugins/sources/ocean-water-level-qc/scripts/inspect_levels.py",
);

test("water-level-qc browser engine matches Step 1 inspect_levels.py report identically", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "water-level-qc-parity-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const csvPath = path.join(dir, "sample.csv");
  const csvWithWidthIssue = `${SAMPLE_CSV}\n2026-12-10T02:24:00Z,1.08\n`;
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

test("water-level-qc resilient parser handles comments, semicolons, blank lines, and invalid thresholds without throwing", () => {
  const messy = [
    "# Station: Dinghai Tide Gauge",
    "# Datum: 85 National Elevation",
    "observed_at;water_level;;quality_flag",
    "2026-12-10T00:00:00Z;1.10;;V",
    "2026-12-10T00:06:00Z;1.20;;V",
    "",
    "",
  ].join("\n");

  const analysis = analyzeWaterLevelCsv(messy, { gapThresholdSeconds: 0, strict: false });
  assert.equal(analysis.delimiter, ";");
  assert.equal(analysis.preambleLines.length, 2);
  assert.equal(analysis.report.rows, 2);
  assert.equal(analysis.report.finite_observations, 2);
  assert.equal(analysis.gapThresholdSeconds, null);
  assert.ok(analysis.importNotices.length >= 2);
});

test("water-level-qc computes harmonic tide fit, flat-line sensor lock, QARTOD flags, and raw/clean separation", () => {
  const zhoushan = PRESETS[0];
  const analysis = analyzeWaterLevelCsv(zhoushan.csv, {
    gapThresholdSeconds: 600,
  });
  assert.equal(analysis.columns.flagColumn, "quality_flag");
  assert.equal(analysis.oceanography.harmonicFitted, true);
  assert.ok(analysis.oceanography.tidalRange !== null && analysis.oceanography.tidalRange > 1.5);
  assert.ok(analysis.records.some((r) => r.issues.includes("flat_line_sensor")));
  assert.ok(analysis.oceanography.qartodCounts[4] > 0);
  assert.ok(analysis.oceanography.qartodCounts[3] > 0);
  assert.ok(analysis.oceanography.qartodCounts[9] > 0);

  const exclusions = new Map([
    [10, { reason: "Conflicting sensor spike at 00:48Z", code: "conflicting_duplicate", at: "2026-12-11T00:00:00Z" }],
  ]);
  const filtered = analyzeWaterLevelCsv(zhoushan.csv, { gapThresholdSeconds: 600, exclusions });
  assert.equal(filtered.rawStats.max, 3.46);
  assert.equal(filtered.cleanStats.max, 2.68);
  const cleanCsv = buildCleanCsv(filtered);
  assert.ok(!cleanCsv.includes("\n10,"));
  assert.ok(cleanCsv.includes("predicted_tide,residual"));
});
