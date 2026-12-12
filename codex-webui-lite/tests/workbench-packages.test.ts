import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  installWorkbench,
  readWorkbenchBundle,
  readWorkbenchCatalog,
} from "../server/workbench/catalog.js";
import { parseWorkbenchManifest } from "../server/workbench/manifest.js";
import { openWorkbenchBundle } from "../server/workbench/packages.js";

const plugin = {
  format: "domain-workbench.v1",
  hostBridgeVersion: 1,
  id: "test-reader",
  version: "1.0.0",
  title: "Reader",
  entry: "dist/index.html",
  permissions: ["data:read"],
  reads: ["docs.read"],
};

test("bundles copy only built assets, coexist across packages, and reject legacy JSON manifests", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-install-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "app");
  const companion = path.join(root, "companion");
  const registry = path.join(root, "registry");
  await fs.mkdir(path.join(source, "dist"), { recursive: true });
  await fs.writeFile(path.join(source, "plugin.json"), JSON.stringify(plugin));
  await fs.writeFile(path.join(source, "dist", "index.html"), "<main>Reader</main>");
  await fs.writeFile(path.join(source, "private-env"), "outside the built assets");
  await fs.mkdir(path.join(companion, "dist"), { recursive: true });
  await fs.writeFile(
    path.join(companion, "plugin.json"),
    JSON.stringify({ ...plugin, id: "companion-app", title: "Companion" }),
  );
  await fs.writeFile(path.join(companion, "dist", "index.html"), "<main>Companion</main>");
  const legacyManifest = path.join(root, "legacy.json");
  await fs.writeFile(
    legacyManifest,
    JSON.stringify({
      schemaVersion: 1,
      id: "legacy",
      version: "1.0.0",
      title: "Legacy",
      views: [{ id: "main", title: "Main", blocks: [{ kind: "text", text: "Legacy" }] }],
    }),
  );
  await assert.rejects(
    installWorkbench(legacyManifest, registry, false),
    /domain-workbench\.v1 package directory/,
  );
  await installWorkbench(companion, registry, false);
  const key = await installWorkbench(source, registry, true);
  assert.equal(key, "test-reader@1.0.0");
  assert.equal(await installWorkbench(source, registry, false), key);
  const catalog = await readWorkbenchCatalog(registry);
  assert.equal(catalog.defaultPlugin, key);
  assert.equal(catalog.plugins.length, 2);
  const installed = await readWorkbenchBundle(registry, key);
  assert.deepEqual(installed.manifest, plugin);
  assert.deepEqual((await fs.readdir(installed.root)).sort(), ["digest", "dist", "plugin.json"]);
  assert.match(
    await openWorkbenchBundle(registry, key),
    /^\/workbench-frame\/[a-f0-9]{48}\/index.html$/,
  );
  await fs.writeFile(path.join(source, "dist", "index.html"), "<main>Different</main>");
  await assert.rejects(installWorkbench(source, registry, true), /different content/);
  assert.equal(
    await fs.readFile(path.join(installed.root, "dist", "index.html"), "utf8"),
    "<main>Reader</main>",
  );
  await fs.symlink(legacyManifest, path.join(source, "dist", "unapproved.json"));
  await assert.rejects(installWorkbench(source, registry, false), /Expected regular file/);
  assert.equal((await readWorkbenchCatalog(registry)).defaultPlugin, key);
});

test("package entries and granted data and results are checked", () => {
  for (const entry of [
    "dist/../index.html",
    "dist/%2e%2e/index.html",
    "https://example.org/app",
    "dist/a.js",
  ]) {
    assert.throws(() => parseWorkbenchManifest({ ...plugin, entry }), /manifest.entry/);
  }
  assert.throws(() => parseWorkbenchManifest({ ...plugin, permissions: [] }), /missing data:read/);
  assert.throws(
    () => parseWorkbenchManifest({ ...plugin, results: [{ server: "one", tool: "two" }] }),
    /missing agent-results:subscribe/,
  );
  assert.throws(
    () => parseWorkbenchManifest({ ...plugin, hostBridgeVersion: 2 }),
    /hostBridgeVersion/,
  );
});
