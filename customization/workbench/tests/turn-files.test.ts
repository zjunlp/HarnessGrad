import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("delivery turn files only retain verified changes linked in a completed response", async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "turn-files-"));
  const project = path.join(root, "project");
  const home = path.join(root, "codex");
  await fs.mkdir(home);
  await fs.mkdir(project);
  const env = process.env;
  const archive = "1".repeat(64);
  process.env = {
    PATH: env.PATH,
    HOME: root,
    TMPDIR: root,
    CODEX_HOME: home,
    CODEX_WEB_BASE_PATH: "/" + crypto.randomBytes(32).toString("base64url"),
    CODEX_WEB_DEFAULT_WORKSPACE: project,
    HG_WORKBENCH_CODEX_BIN: process.execPath,
    CODEX_WEB_UPLOAD_MAX_FILE_MB: "1",
    HG_WORKBENCH_DELIVERY: JSON.stringify({
      sha256: archive,
      harnessVersion: "0.178.0",
      model: "offline",
      components: [],
    }),
  };
  t.after(async () => {
    process.env = env;
    await fs.rm(root, { force: true, recursive: true });
  });
  const { AttachmentStore } = await import("../server/attachments.js");
  const { WorkspaceFs } = await import("../server/filesystem.js");
  const { TurnFiles, linkedFiles } = await import("../server/turn-files.js");
  const store = new AttachmentStore();
  await store.init();
  for (const thread of ["a", "b", "c"]) {
    store.bindThread(thread, project);
    await store.directoryFor(thread);
  }
  const history = new TurnFiles(store, archive);
  const recordDir = (thread: string) => path.join(store.rootPath, thread, ".turn-files-" + archive);
  const file = path.join(project, "result.json");
  const message = { type: "agentMessage", text: "[answer](/work/result.json)" };
  const start = async (turn: string, thread = "a") => {
    const capture = await history.begin(thread);
    await history.baseline(capture, () => false);
    history.started(thread, turn);
    history.observe(thread, turn, message);
    return capture;
  };
  const finish = async (turn: string, success = true, thread = "a") => {
    history.finish(thread, turn, success);
    await history.settled();
  };
  const state = async (turn: string, thread = "a", name = "result.json") =>
    (await history.read(thread, turn, name)).status;
  await t.test(
    "normalizes Markdown destinations, skips code, hidden names and escape paths",
    () => {
      const text = [
        "[file](sub/item.txt#L1) ![picture](file:///work/a%20b.png)",
        "[ref][out] [absolute](" + project + "/local.txt)",
        "[folder](./" + path.basename(project) + "/local.txt)",
        "[private](.agents/x) [parent](../x) [outside](/tmp/host) [link](https://example.com)",
        "[forbidden](/work/AGENTS.md) [encoded](%2E%2E/outside)",
        "`[ignored](secret.txt)`",
        "",
        "[out]: /work/result.json",
        "[unused]: unmentioned.txt",
      ].join("\n");
      assert.deepEqual(
        linkedFiles(text, project),
        new Set([
          "sub/item.txt",
          "a b.png",
          "local.txt",
          path.basename(project) + "/local.txt",
          "result.json",
        ]),
      );
    },
  );
  await t.test(
    "staged inputs and existing project files, even rewritten byte-for-byte, are not new deliveries",
    async () => {
      await fs.writeFile(file, "old");
      const capture = await history.begin("a");
      await fs.writeFile(path.join(project, "orders.csv"), "user upload");
      await history.baseline(capture, () => false);
      history.started("a", "static");
      history.observe("a", "static", { ...message, text: message.text + " [input](orders.csv)" });
      await fs.writeFile(file, "old");
      assert.equal(await state("static"), "pending");
      await finish("static");
      assert.equal(await state("static"), "unchanged");
      assert.equal(await state("static", "a", "orders.csv"), "unchanged");
      assert.equal(await state("pre-upgrade"), "unavailable");
    },
  );
  await t.test(
    "history survives replacement, queued staging, restarts, and failed or interrupted rewrites",
    async () => {
      await start("first");
      await fs.writeFile(file, "v1");
      await fs.writeFile(path.join(project, "not-linked.bin"), "unrelated");
      history.observe("a", "first", {
        type: "commandExecution",
        text: "[private](not-linked.bin)",
      });
      history.finish("a", "first", true);
      // Simulate the next queued turn with no delay before its staged writes.
      const next = await history.begin("a");
      await fs.writeFile(file, "v2");
      await history.baseline(next, () => false);
      history.accepted(next, { id: "second", status: "completed", items: [message] });
      await history.settled();
      await start("stopped");
      await fs.writeFile(file, "partial");
      await finish("stopped", false);
      const reopened = new TurnFiles(store, archive);
      assert.deepEqual(await reopened.read("a", "first", "result.json"), {
        status: "saved",
        size: 2,
        stream: undefined,
        sha256: crypto.createHash("sha256").update("v1").digest("hex"),
      });
      assert.equal(await state("first", "a", "not-linked.bin"), "unavailable");
      assert.equal(await state("second"), "unchanged");
      assert.deepEqual(await history.read("a", "stopped", "result.json"), {
        status: "unavailable",
        reason: "failed",
      });
      assert.equal(await fs.readFile(file, "utf8"), "partial");
      assert.equal(await state("first", "b"), "unavailable");
      assert.equal(
        (await new TurnFiles(store, "2".repeat(64)).read("a", "first", "result.json")).status,
        "unavailable",
      );
      const scope = new WorkspaceFs(await store.directoryFor("a"), true, true);
      await scope.init();
      assert.deepEqual(await scope.list(""), []);
      for (const entry of await fs.readdir(recordDir("a"))) {
        assert.match(entry, /^[a-f0-9]{64}$/);
        assert.equal((await fs.stat(path.join(recordDir("a"), entry))).mode & 0o777, 0o600);
      }
    },
  );
  await t.test(
    "overlapping jobs and panel edits invalidate provenance, including ongoing uploads",
    async () => {
      await start("overlap1");
      await start("overlap2", "b");
      await fs.writeFile(file, "unknown author");
      await finish("overlap2", true, "b");
      await finish("overlap1");
      assert.equal(await state("overlap1"), "unavailable");
      assert.deepEqual(await history.read("b", "overlap2", "result.json"), {
        status: "unavailable",
        reason: "concurrent",
      });
      await start("editing");
      await history.edit(() => fs.writeFile(file, "new upload"));
      await finish("editing");
      assert.equal(await state("editing"), "unavailable");
      await history.edit(async () => {
        await start("uploading");
        await fs.writeFile(file, "stream");
      });
      await finish("uploading");
      assert.equal(await state("uploading"), "unavailable");
      await start("stale");
      history.finish("a", "older", true);
      history.observe("a", "older", message);
      await fs.writeFile(file, "new owner");
      await finish("stale");
      assert.equal(await state("stale"), "saved");
      assert.equal(await state("older"), "unavailable");
    },
  );
  await t.test("ignores links, private paths and detached sessions", async () => {
    const outside = path.join(root, "foreign.txt");
    await fs.writeFile(outside, "private");
    await start("unsafe");
    await fs.symlink(outside, path.join(project, "symlink.txt"));
    await fs.symlink(root, path.join(project, "nested"));
    await fs.link(outside, path.join(project, "hard.txt"));
    const forbidden = [
      "symlink.txt",
      "hard.txt",
      "nested/foreign.txt",
      "../foreign.txt",
      ".env",
      "auth.json",
      "AGENTS.md",
    ];
    history.observe("a", "unsafe", {
      ...message,
      text: forbidden.map((v) => "[bad](" + v + ")").join(" "),
    });
    await finish("unsafe");
    for (const name of forbidden) assert.equal(await state("unsafe", "a", name), "unavailable");
    assert.equal(await state("unsafe", "../a"), "unavailable");
    assert.equal(await state("unsafe", "detached"), "unavailable");
  });
  await t.test(
    "blocked private storage reports an unavailable copy and never redirects a write",
    async () => {
      await fs.symlink(root, recordDir("c"));
      await start("storage", "c");
      await fs.writeFile(file, "not redirected");
      await finish("storage", true, "c");
      assert.deepEqual(await history.read("c", "storage", "result.json"), {
        status: "unavailable",
        reason: "storage",
      });
      await fs.unlink(recordDir("c"));
    },
  );
  await t.test(
    "streams more than ten linked files and a file larger than the upload batch limit",
    async () => {
      await start("many", "c");
      const names = Array.from({ length: 12 }, (_, i) => i + ".dat");
      const block = Buffer.alloc(1024 * 1024, 37);
      const hash = crypto.createHash("sha256");
      const huge = path.join(project, names[0]);
      for (let i = 0; i < 26; i++) {
        await fs.appendFile(huge, block);
        hash.update(block);
      }
      for (const name of names.slice(1)) await fs.writeFile(path.join(project, name), "");
      history.observe("c", "many", {
        ...message,
        text: names.map((name) => "[data](" + name + ")").join(" "),
      });
      history.finish("c", "many", true);
      const sealing = history.sealing("c", "many");
      assert.ok(sealing);
      assert.equal(history.sealing("a", "many"), undefined);
      assert.equal(history.sealing("c", "other"), undefined);
      await sealing;
      assert.equal(history.sealing("c", "many"), undefined);
      for (const name of names.slice(1)) assert.equal(await state("many", "c", name), "saved");
      const saved = await history.read("c", "many", names[0], hash.digest("hex"));
      assert.equal(saved.status, "saved");
      assert.ok(saved.stream);
      assert.equal(saved.size, 26 * 1024 * 1024);
      await fs.unlink(huge);
      const received = crypto.createHash("sha256");
      for await (const chunk of saved.stream) received.update(chunk);
      assert.equal(received.digest("hex"), saved.sha256);
      await history.removeThread("c");
    },
  );
  await t.test("corruption and copied receipts cannot be mistaken for another file", async () => {
    await start("binary", "b");
    await fs.writeFile(file, Buffer.from([0, 255, 17]));
    await finish("binary", true, "b");
    const dir = recordDir("b");
    const name = crypto
      .createHash("sha256")
      .update(JSON.stringify([archive, "b", "binary", "result.json"]))
      .digest("hex");
    const location = path.join(dir, name);
    assert.equal(await state("binary", "b"), "saved");
    const raw = await fs.readFile(location);
    await fs.writeFile(location, raw.subarray(0, raw.length - 1));
    assert.equal(await state("binary", "b"), "unavailable");
    const swapped = Buffer.from(raw);
    swapped[0] = 0;
    await fs.writeFile(location, swapped);
    assert.equal(await state("binary", "b"), "unavailable");
    await fs.unlink(location);
    await fs.symlink(file, location);
    assert.equal(await state("binary", "b"), "unavailable");
  });
  await t.test(
    "deletion verifies digest, preserves live files and leaves unrelated sessions alone",
    async () => {
      const saved = await history.read("a", "first", "result.json");
      assert.equal(saved.status, "saved");
      await assert.rejects(history.remove("a", "first", "result.json", "0".repeat(64)));
      await history.remove("a", "first", "result.json", saved.sha256);
      assert.equal(await state("first"), "unavailable");
      assert.equal(await state("stale"), "saved");
      await history.removeThread("a");
      assert.equal(await state("stale"), "unavailable");
      assert.deepEqual(await fs.readFile(file), Buffer.from([0, 255, 17]));
      assert.equal((await fs.readdir(recordDir("b"))).length, 2);
    },
  );
});
