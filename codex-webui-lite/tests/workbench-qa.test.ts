import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findBrowserBinary, runWorkbenchQa } from "../skills/codex-workbench-sidebar/scripts/qa.ts";

let browserAvailable = false;
try {
  await findBrowserBinary();
  browserAvailable = true;
} catch {
  browserAvailable = false;
}

test(
  "live browser QA passes strictly on water-level-qc with screenshots, click feedback, draft capture, and read-tool probe",
  { skip: !browserAvailable },
  async (t) => {
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-qa-pass-"));
    t.after(() => fs.rm(outDir, { recursive: true, force: true }));

    const report = await runWorkbenchQa(path.resolve("workbenches/water-level-qc"), {
      outDir,
      strict: true,
    });
    assert.equal(report.status, "pass", JSON.stringify({ failures: report.hardFailures, warnings: report.warnings }));
    assert.equal(report.handshake.ready, true);
    assert.equal(report.handshake.toolsReady, true);
    assert.deepEqual(report.hardFailures, []);
    assert.deepEqual(report.warnings, []);
    assert.ok(report.interactions.clicksWithVisualChange >= 3);
    assert.ok(report.interactions.draftsCaptured.length >= 1);
    assert.equal(report.readToolProbes.length, 1);
    assert.equal(report.readToolProbes[0].ok, true);
    for (const [key, value] of Object.entries(report.screenshots)) {
      if (key === "tabs" && Array.isArray(value)) {
        for (const tabShot of value) {
          const stat = await fs.stat(tabShot.path);
          assert.ok(stat.size > 5_000, `Expected non-empty tab PNG screenshot at ${tabShot.path}`);
        }
        continue;
      }
      if (typeof value === "string") {
        const stat = await fs.stat(value);
        assert.ok(stat.size > 5_000, `Expected non-empty PNG screenshot at ${value}`);
      }
    }
  },
);

test(
  "live browser QA passes strictly across all 5 tabs of production ocean-workbench@1.0.0",
  { skip: !browserAvailable },
  async (t) => {
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-qa-ocean-"));
    t.after(() => fs.rm(outDir, { recursive: true, force: true }));

    const report = await runWorkbenchQa(path.resolve("workbenches/ocean-workbench"), {
      outDir,
      strict: true,
    });
    assert.equal(report.status, "pass", JSON.stringify({ failures: report.hardFailures, warnings: report.warnings }));
    assert.equal(report.handshake.ready, true);
    assert.equal(report.handshake.toolsReady, true);
    assert.equal(report.handshake.declaredTools, 6);
    assert.equal(report.handshake.declaredReadTools, 2);
    assert.deepEqual(report.hardFailures, []);
    assert.deepEqual(report.warnings, []);
    assert.equal(report.tabs.length, 5);
    for (const tab of report.tabs) {
      assert.deepEqual(tab.warnings, [], `Unexpected warnings on tab ${tab.label}`);
      assert.deepEqual(tab.metrics.svgTextClipped, [], `Clipped SVG text on tab ${tab.label}`);
      assert.deepEqual(tab.metrics.svgTextOverlaps, [], `Overlapping SVG text on tab ${tab.label}`);
      assert.deepEqual(tab.metrics.tinyControls, [], `Tiny controls on tab ${tab.label}`);
      assert.deepEqual(tab.metrics.clippedControls, [], `Clipped controls on tab ${tab.label}`);
    }
    assert.ok(report.interactions.clicksWithVisualChange >= 3);
    assert.ok(report.interactions.draftsCaptured.length >= 1);
    assert.equal(report.readToolProbes.length, 2);
    assert.ok(report.readToolProbes.every((probe) => probe.ok));
    assert.equal(report.screenshots.tabs.length, 5);
    for (const tabShot of report.screenshots.tabs) {
      const stat = await fs.stat(tabShot.path);
      assert.ok(stat.size > 5_000, `Expected non-empty PNG screenshot for tab ${tabShot.label}`);
    }
  },
);

test(
  "live browser QA detects uncaught runtime errors, horizontal overflow, and developer jargon in a broken package",
  { skip: !browserAvailable },
  async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wb-qa-broken-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const pkg = path.join(root, "broken-app");
    const outDir = path.join(root, "qa-out");
    await fs.mkdir(path.join(pkg, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(pkg, "plugin.json"),
      JSON.stringify({
        format: "domain-workbench.v1",
        id: "broken-qa-fixture",
        version: "0.1.0",
        title: "Broken Fixture",
        entry: "dist/index.html",
        hostBridgeVersion: 1,
        permissions: ["draft:insert"],
      }),
    );
    await fs.writeFile(
      path.join(pkg, "dist", "index.html"),
      `<!doctype html><html><body style="margin:0;background:#fff"><main id="workbench" style="width:900px">Value is NaN and [object Object]</main><script src="./crash.js"></script></body></html>`,
    );
    await fs.writeFile(
      path.join(pkg, "dist", "crash.js"),
      `const nonce = location.hash.slice(1);
window.parent.postMessage({ kind: "workbench:ready", nonce, version: 1 }, "*");
setTimeout(() => { throw new Error("intentional-qa-crash"); }, 30);
`,
    );

    const report = await runWorkbenchQa(pkg, { outDir });
    assert.equal(report.status, "fail");
    assert.ok(report.hardFailures.some((item) => item.includes("intentional-qa-crash")));
    assert.ok(report.warnings.some((item) => item.includes("Horizontal overflow")));
    assert.ok(report.warnings.some((item) => item.includes("NaN")));
  },
);
