import assert from "node:assert/strict";
import test from "node:test";
import {
  parseBuoyData,
  parseCoopsData,
  parseMinorThreshold,
  validStation,
} from "../server/workbench/coastal.js";
import { parseWorkbenchManifest } from "../server/workbench/manifest.js";
import {
  beaufortScale,
  cardinalDirection,
  coastalCsv,
  coastalQuickDraft,
  closest,
  douglasWaveScale,
  residual,
  tidePhaseSummary,
} from "../workbenches/ocean/src/model.js";
import type { CoastalReadings, Feed } from "../server/workbench/coastal-contract.js";

const first = Date.parse("2026-12-04T17:40:00Z");
const second = first + 6 * 60_000;
const third = second + 6 * 60_000;

test("CO-OPS blank values stay missing and a provisional zero is preserved", () => {
  const result = parseCoopsData({
    data: [
      { t: "2026-12-04 17:46", v: "", q: "p" },
      { t: "2026-12-04 17:40", v: "0", q: "p", f: "0,0,0,0" },
      { t: "2026-12-04 17:52", v: "-0.258", q: "v" },
    ],
  });
  assert.deepEqual(result, [
    { time: first, value: 0, quality: "p", flags: "0,0,0,0" },
    { time: third, value: -0.258, quality: "v" },
  ]);
});

test("NDBC parses columns by name and preserves independent measurement timestamps", () => {
  const result = parseBuoyData(
    [
      "#YY MM DD hh mm WVHT DPD WSPD",
      "#yr mo dd hh mn m sec m/s",
      "2026 12 04 17 46 MM MM 0",
      "2026 12 04 17 40 0.7 6 2.4",
    ].join("\n"),
    first,
    third,
  );
  assert.deepEqual(result.wave?.points, [{ time: first, value: 0.7 }]);
  assert.deepEqual(result.period?.points, [{ time: first, value: 6 }]);
  assert.deepEqual(result.wind?.points, [
    { time: first, value: 2.4 },
    { time: second, value: 0 },
  ]);
  assert.deepEqual(result.water?.points, []);
});

test("Boston minor flood threshold and chart levels use the same vertical datum", () => {
  const data = {
    stations: [
      {
        floodlevels: { nos_minor: 4.83 },
        datums: {
          units: "meters",
          datums: [
            { name: "MLLW", value: 1.074 },
            { name: "MHHW", value: 4.205 },
          ],
        },
      },
    ],
  };
  assert.equal(parseMinorThreshold(data), 3.756);
  assert.equal(
    parseMinorThreshold({ stations: [{ floodlevels: data.stations[0].floodlevels }] }),
    undefined,
  );
});

test("residual and CSV include only exact pairs within the selection", () => {
  const level: Feed = {
    points: [
      { time: first, value: 1.5 },
      { time: third, value: 0.75, quality: "p" },
    ],
    state: "ok",
    url: "level-source",
  };
  const prediction: Feed = {
    points: [
      { time: second, value: 0 },
      { time: third, value: 0.25 },
    ],
    state: "ok",
    url: "prediction-source",
  };
  assert.deepEqual(residual(level, prediction), [{ time: third, value: 0.5, quality: "p" }]);
  assert.equal(closest(level.points, second, 2 * 60_000), undefined);
  const readings: CoastalReadings = {
    station: "8443970",
    network: "tide",
    start: first,
    now: third,
    fetchedAt: third,
    cached: false,
    feeds: { level, prediction },
  };
  const csv = coastalCsv(readings, ["level", "residual"], [second, third]);
  assert.match(csv, /"level","0.75","m","MLLW","p"/);
  assert.match(csv, /"residual","0.5","m","","p".*level-source \| prediction-source/);
  assert.doesNotMatch(csv, /17:40/);
});

test("coastal workbench accepts a matching MCP source and fixed station identifier formats", () => {
  const manifest = {
    schemaVersion: 1,
    id: "coast",
    version: "1.0.0",
    title: "Coast",
    views: [
      {
        id: "ocean",
        title: "Ocean",
        blocks: [
          { kind: "coastal-observatory", title: "Coast", server: "ocean", tool: "observations" },
        ],
      },
    ],
  };
  assert.deepEqual(parseWorkbenchManifest(manifest), manifest);
  assert.equal(validStation("tide", "8443970"), true);
  assert.equal(validStation("tide", "8443970/"), false);
  assert.equal(validStation("buoy", "44013"), true);
  assert.equal(validStation("buoy", "../44013"), false);
});

test("oceanographic instruments derive tidal phase, flood clearance, compass bearing and sea state accurately", () => {
  const now = first + 36 * 60_000;
  const readings: CoastalReadings = {
    station: "8443970",
    network: "tide",
    start: first,
    now,
    fetchedAt: now,
    cached: false,
    feeds: {
      level: {
        state: "ok",
        url: "level-source",
        points: [
          { time: first, value: 2.1, quality: "p" },
          { time: now, value: 2.55, quality: "p" },
        ],
      },
      prediction: {
        state: "ok",
        url: "prediction-source",
        points: [
          { time: first, value: 1.9 },
          { time: now, value: 2.3 },
        ],
      },
    },
    tides: [
      { time: now + 90 * 60_000, value: 3.12, kind: "H" },
      { time: now + 450 * 60_000, value: 0.18, kind: "L" },
    ],
    threshold: { minor: 2.8, url: "threshold-source" },
  };
  const phase = tidePhaseSummary(readings);
  assert(phase);
  assert.equal(phase.phase, "flood");
  assert(phase.ratePerHour !== null && phase.ratePerHour > 0.7 && phase.ratePerHour < 0.8);
  assert.equal(phase.nextEvent?.kind, "H");
  assert.equal(phase.floodState, "watch");
  assert(Math.abs((phase.floodClearance ?? 0) - 0.25) < 1e-6);

  assert.equal(cardinalDirection(50).code, "NE");
  assert.equal(cardinalDirection(358).code, "N");
  assert.equal(beaufortScale(5.0).force, 3);
  assert.equal(douglasWaveScale(0.4).code, 2);

  const quick = coastalQuickDraft(
    readings,
    { id: "8443970", name: "Boston", region: "MA", lat: 42.354, lon: -71.05 },
    ["level", "prediction"],
    [first, now],
    "flood",
  );
  assert.match(quick, /轻度淹水阈值/);
  assert.match(quick, /Boston/);
});
