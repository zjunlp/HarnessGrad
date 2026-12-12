import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { adapt } from "../server/codex/event-adapter";
import { installWorkbench, readWorkbenchCatalog } from "../server/workbench/catalog";
import { parseWorkbenchManifest } from "../server/workbench/manifest";
import { latestWorkbenchPlugins } from "../src/workbench/useWorkbench";
import { matchingResults } from "../src/workbench/result";

const stationWorkbench = {
  format: "domain-workbench.v1" as const,
  id: "stations",
  version: "1.0.0",
  title: "Stations",
  entry: "dist/index.html",
  hostBridgeVersion: 1 as const,
  permissions: ["agent-results:subscribe", "draft:insert"] as const,
  results: [{ server: "ocean", tool: "observations" }],
};

async function writeBundleSource(directory: string, manifest: object, html = "<main>Stations</main>") {
  await fs.mkdir(path.join(directory, "dist"), { recursive: true });
  await fs.writeFile(path.join(directory, "plugin.json"), JSON.stringify(manifest));
  await fs.writeFile(path.join(directory, "dist", "index.html"), html);
}

test("workbench manifest accepts domain-workbench.v1 packages and rejects legacy declarative JSON", () => {
  assert.deepEqual(parseWorkbenchManifest(stationWorkbench), stationWorkbench);
  assert.throws(() => parseWorkbenchManifest({ ...stationWorkbench, id: "../stations" }), /id:/);
  assert.throws(
    () =>
      parseWorkbenchManifest({
        ...stationWorkbench,
        permissions: ["draft:insert", "draft:insert"],
      }),
    /duplicate identifiers/,
  );
  assert.throws(
    () => parseWorkbenchManifest({ ...stationWorkbench, script: "alert('unsafe')" }),
    /unsupported field/,
  );
  assert.throws(
    () =>
      parseWorkbenchManifest({
        schemaVersion: 1,
        id: "legacy",
        version: "1.0.0",
        title: "Legacy",
        views: [{ id: "main", title: "Main", blocks: [{ kind: "text", text: "Legacy" }] }],
      }),
    /manifest\.format/,
  );
});

test("the Blender desktop capability belongs to the Blender workbench", () => {
  const manifest = {
    format: "domain-workbench.v1",
    id: "blender",
    version: "1.0.0",
    title: "Blender",
    entry: "dist/index.html",
    hostBridgeVersion: 1,
    permissions: ["runtime:blender"],
  };
  assert.deepEqual(parseWorkbenchManifest(manifest), manifest);
  assert.throws(
    () => parseWorkbenchManifest({ ...manifest, id: "unrelated-workbench" }),
    /Blender runtime requires the Blender workbench/,
  );
});

test("installed versions coexist and conflicts do not change the default", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-workbench-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const registry = path.join(root, "registry");
  assert.deepEqual(await readWorkbenchCatalog(registry), {
    plugins: [],
    defaultPlugin: null,
    invalidCount: 0,
  });
  const source = path.join(root, "stations-pkg");
  await writeBundleSource(source, stationWorkbench);
  await Promise.all([
    installWorkbench(source, registry, true),
    installWorkbench(source, registry, false),
  ]);
  assert.deepEqual(await readWorkbenchCatalog(registry), {
    plugins: [stationWorkbench],
    defaultPlugin: "stations@1.0.0",
    invalidCount: 0,
  });
  await writeBundleSource(source, { ...stationWorkbench, title: "Conflicting title" });
  await assert.rejects(installWorkbench(source, registry, true), /different content/);
  const next = { ...stationWorkbench, version: "1.1.0" };
  await writeBundleSource(source, next);
  await installWorkbench(source, registry, true);
  const broken = path.join(registry, "broken@1.0.0.bundle");
  await fs.mkdir(broken, { recursive: true });
  await fs.writeFile(path.join(broken, "plugin.json"), "{broken");
  assert.deepEqual(await readWorkbenchCatalog(registry), {
    plugins: [stationWorkbench, next],
    defaultPlugin: "stations@1.1.0",
    invalidCount: 1,
  });
});

test("workbench picker offers one latest version per plugin", () => {
  const versions = ["1.10.0-beta.2", "1.2.0", "1.10.0", "1.10.0-beta.10"];
  const plugins = versions.map((version) =>
    parseWorkbenchManifest({ ...stationWorkbench, version }),
  );
  const second = parseWorkbenchManifest({ ...stationWorkbench, id: "other" });
  assert.deepEqual(latestWorkbenchPlugins([...plugins, second]), [plugins[2], second]);
  assert.deepEqual(latestWorkbenchPlugins([plugins[0], plugins[3]]), [plugins[3]]);
});

test("tool events expose bounded structured results for successful completed MCP calls", () => {
  const structuredContent = { observations: [{ stationId: "S-1" }] };
  const item = {
    type: "mcpToolCall",
    id: "call-1",
    server: "ocean",
    tool: "observations",
    status: "completed",
    result: { structuredContent, _meta: { opaque: true } },
  };
  const mapped = (override: Record<string, unknown> = {}, method = "item/completed") => {
    const entry = adapt({ method, params: { threadId: "t1", item: { ...item, ...override } } })
      ?.items?.[0];
    assert.equal(entry?.type, "command");
    return entry.type === "command" ? entry.workbenchResult : undefined;
  };
  assert.deepEqual(mapped(), { server: "ocean", tool: "observations", data: structuredContent });
  assert.equal(mapped({}, "item/started"), null);
  assert.equal(mapped({ status: "failed" }), null);
  assert.equal(mapped({ error: { message: "failed" } }), null);
  assert.equal(mapped({ result: { structuredContent: { value: "界".repeat(6_000) } } }), null);
  assert.equal(mapped({ result: { content: [{ type: "text", text: "{}" }] } }), null);
});

test("matchingResults supports exact tool bindings and per-server wildcard subscriptions", () => {
  const items = [
    {
      type: "command" as const,
      id: "call-1",
      command: "coops · stations",
      output: "",
      status: "done" as const,
      workbenchResult: { server: "coops", tool: "stations", data: { count: 1 } },
    },
    {
      type: "command" as const,
      id: "call-2",
      command: "coops · levels",
      output: "",
      status: "done" as const,
      workbenchResult: { server: "coops", tool: "levels", data: { count: 2 } },
    },
    {
      type: "command" as const,
      id: "call-3",
      command: "coops · stations",
      output: "",
      status: "done" as const,
      workbenchResult: { server: "coops", tool: "stations", data: { count: 3 } },
    },
    {
      type: "command" as const,
      id: "call-4",
      command: "other · status",
      output: "",
      status: "done" as const,
      workbenchResult: { server: "other", tool: "status", data: { ok: true } },
    },
  ];
  assert.deepEqual(matchingResults(items, [{ server: "coops", tool: "*" }]), [
    { id: "call-3", server: "coops", tool: "stations", data: { count: 3 } },
    { id: "call-2", server: "coops", tool: "levels", data: { count: 2 } },
  ]);
  assert.deepEqual(matchingResults(items, [{ server: "coops", tool: "levels" }]), [
    { id: "call-2", server: "coops", tool: "levels", data: { count: 2 } },
  ]);
});
