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
  const installed = path.join(root, `${key}.bundle`);
  await fs.mkdir(path.join(installed, "dist"), { recursive: true });
  await fs.writeFile(path.join(installed, "dist", "index.html"), "<main></main>");
  await fs.writeFile(
    path.join(installed, "plugin.json"),
    JSON.stringify({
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
    }),
  );
  const tools = new WorkbenchTools(root);
  const sender = await tools.bind(key);
  const spectator = await tools.bind(key);
  const threadId = randomUUID();
  await tools.createThread(sender, async () => ({ thread: { id: threadId } }));
  await tools.validate(spectator, threadId);
  await assert.rejects(tools.validate(sender, randomUUID()), /另一个会话/);
  await tools.begin(sender, threadId, true);
  assert.equal((await tools.call(threadId, "edit_object", {})).ok, false);

  await tools.begin(sender, threadId, false);
  const pending = tools.call(threadId, "edit_object", { handle: "A" });
  const outcome = await tools.poll(sender, "", new AbortController().signal);
  assert.ok(outcome.job);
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
});
