import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkbenchTools } from "../server/workbench/tools.js";

test("native workbench calls stay with the turn's browser and stop with that turn", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-tools-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const key = "example@1.0.0";
  const manifest = {
    format: "domain-workbench.v1",
    id: "example",
    version: "1.0.0",
    entry: "dist/index.html",
    title: "Example",
    hostBridgeVersion: 1,
    permissions: ["agent-tools:expose"],
    tools: [
      {
        name: "edit_object",
        description: "Edit an object",
        access: "confirm",
        inputSchema: { type: "object" },
      },
    ],
  };
  const install = async (
    plugin: typeof manifest & { followsSessionApproval?: true; replacesVersions?: string[] },
  ) => {
    const installed = path.join(root, `${plugin.id}@${plugin.version}.bundle`);
    await fs.mkdir(path.join(installed, "dist"), { recursive: true });
    await fs.writeFile(path.join(installed, "dist", "index.html"), "<main></main>");
    await fs.writeFile(path.join(installed, "plugin.json"), JSON.stringify(plugin));
  };
  await install(manifest);
  const tools = new WorkbenchTools(root);
  const sender = await tools.bind(key);
  const spectator = await tools.bind(key);
  const threadId = randomUUID();
  await tools.createThread(sender, async () => ({ thread: { id: threadId } }));
  await tools.validate(spectator, threadId);
  await assert.rejects(tools.validate(sender, randomUUID()), /另一个会话/);
  await tools.begin(sender, threadId, { plan: true, fullAccess: true });
  assert.equal((await tools.call(threadId, "edit_object", {})).ok, false);

  await tools.begin(sender, threadId, { plan: false, fullAccess: true });
  const pending = tools.call(threadId, "edit_object", { handle: "A" });
  const outcome = await tools.poll(sender, "", new AbortController().signal);
  assert.ok(outcome.job);
  assert.equal(outcome.job.approvalRequired, true);
  assert.equal(
    (await tools.poll(spectator, outcome.job.id, new AbortController().signal)).job,
    null,
  );
  tools.reply(spectator, outcome.job.id, { ok: true, value: "wrong tab" });
  assert.equal((await tools.call(threadId, "edit_object", {})).ok, false);
  tools.reply(sender, outcome.job.id, { ok: true, value: { handle: "A" } });
  assert.deepEqual(await pending, { ok: true, value: { handle: "A" } });

  const next = tools.call(threadId, "edit_object", { handle: "B" });
  tools.end(threadId);
  assert.deepEqual(await next, { ok: false, value: "当前 Codex 请求已结束。" });
  assert.equal((await tools.call(threadId, "edit_object", {})).ok, false);

  await install({
    ...manifest,
    version: "1.0.1",
    followsSessionApproval: true,
    replacesVersions: ["1.0.0"],
  });
  const upgraded = await tools.bind("example@1.0.1");
  for (const fullAccess of [false, true]) {
    await tools.begin(upgraded, threadId, { plan: false, fullAccess });
    const applied = tools.call(threadId, "edit_object", { handle: "C" });
    const { job } = await tools.poll(upgraded, "", new AbortController().signal);
    assert.ok(job);
    assert.equal(job.approvalRequired, !fullAccess);
    tools.reply(upgraded, job.id, { ok: true, value: "executed" });
    assert.deepEqual(await applied, { ok: true, value: "executed" });
    tools.end(threadId);
  }
  await install({
    ...manifest,
    version: "1.0.2",
    followsSessionApproval: true,
    replacesVersions: ["1.0.0"],
    tools: manifest.tools.map((tool) => ({
      ...tool,
      inputSchema: { type: "object", required: ["handle"] },
    })),
  });
  const incompatible = await tools.bind("example@1.0.2");
  await assert.rejects(tools.validate(incompatible, threadId), /没有注册当前工作台的工具/);
});
