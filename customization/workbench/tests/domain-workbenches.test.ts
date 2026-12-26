import test from "node:test";
import assert from "node:assert/strict";
import {
  filterObservations,
  observationsCsv,
  readObservations,
  selectionPrompt,
} from "../src/workbench/observations/model";
import {
  documentFormat,
  documentPrompt,
  documentVersion,
  matchingAnchors,
} from "../src/workbench/documents/model";
import { parseWorkbenchManifest } from "../server/workbench/manifest";

test("installs two declarative domain components without executable manifest fields", () => {
  const manifest = {
    schemaVersion: 1,
    id: "coastal-review",
    version: "1.0.0",
    title: "Coastal review",
    views: [
      {
        id: "workspace",
        title: "Workspace",
        blocks: [
          {
            kind: "station-observations",
            title: "Observations",
            server: "ocean",
            tool: "observations",
          },
          { kind: "document-review", title: "Evidence" },
        ],
      },
    ],
  };
  assert.deepEqual(parseWorkbenchManifest(manifest), manifest);
  const invalid = structuredClone(manifest);
  invalid.views[0].blocks[1] = { kind: "document-review", title: "Evidence", server: "unsafe" };
  assert.throws(() => parseWorkbenchManifest(invalid), /unsupported field/);
});

test("normalizes observation dates, numeric strings, data gaps and station coordinates", () => {
  const result = readObservations({
    stations: [{ stationId: "A", latitude: "42.3", longitude: -71 }],
    datum: "MLLW",
    observations: [
      { stationId: "A", observedAt: "2026-12-04T01:00:00Z", waterLevelM: "1.08" },
      { stationId: "A", observedAt: "2026-12-04T02:00:00+01:00", waterLevelM: "1.20" },
      { stationId: "A", observedAt: "2026-12-04T02:00:00Z", waterLevelM: "" },
      { stationId: "B", observedAt: "2026-12-04T01:00:00Z", waterLevelM: -1 },
      { stationId: "B", observedAt: "2026-12-04 01:00", waterLevelM: 0 },
    ],
  });
  assert(result);
  assert.equal(result.stations[0].latitude, 42.3);
  assert.equal(result.stations[1].latitude, null);
  assert.equal(result.records.length, 3);
  const [start, end] = [result.records[0].time, result.records[2].time];
  const selected = filterObservations(result.records, ["A"], [start, end]);
  assert.deepEqual(
    selected.map((row) => row.waterLevelM),
    [1.2, null],
  );
  assert.equal(selected[1].quality, "Missing");
  const prompt = selectionPrompt(
    {
      type: "command",
      id: "tool-1",
      status: "done",
      command: "ocean · observations",
      output: "",
      workbenchResult: { server: "ocean", tool: "observations", data: {} },
    },
    ["A"],
    [start, end],
    selected,
  );
  assert.match(prompt, /result tool-1/);
  assert.match(prompt, /\| MLLW \|/);
  assert.doesNotMatch(prompt, /\| B \|/);
  assert.match(
    observationsCsv([{ ...selected[0], stationId: "=1+1", waterLevelM: -2 }], "Source", "tool-1"),
    /"'=1\+1","2026-12-04T01:00:00.000Z",-2/,
  );
});

test("matches repeated evidence in order and carries version plus source locator into a prompt", async () => {
  assert.equal(documentFormat("sample.PDF"), "pdf");
  assert.equal(documentFormat("sample.docx"), undefined);
  const matches = matchingAnchors("Check coverage and log Coverage.", "coverage", { page: 2 }, 5);
  assert.deepEqual(
    matches.map(({ match, offset }) => ({ match, offset })),
    [
      { match: "coverage", offset: 6 },
      { match: "Coverage", offset: 23 },
    ],
  );
  const version = await documentVersion(new TextEncoder().encode("abc"));
  assert.equal(version, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const prompt = documentPrompt(
    {
      id: "doc-1",
      name: "sample.pdf",
      format: "pdf",
      session: { path: "sample.pdf", agentPath: "/session/sample.pdf" },
    },
    version,
    matches[0],
  );
  assert.match(prompt, /"filePath": "\/session\/sample.pdf"/);
  assert.match(prompt, /"page": 2/);
  assert(prompt.includes(version));
});
