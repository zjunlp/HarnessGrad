import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("delivery files are confined to the project and its bound sessions", async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "delivery-files-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  const home = path.join(root, "codex");
  await fs.mkdir(home);
  await fs.mkdir(project);
  const env = process.env;
  process.env = {
    PATH: env.PATH,
    TMPDIR: root,
    HOME: root,
    CODEX_HOME: home,
    CODEX_WEB_HOST: "127.0.0.1",
    CODEX_WEB_BASE_PATH: "/" + crypto.randomBytes(32).toString("base64url") + "/",
    CODEX_WEB_DEFAULT_WORKSPACE: project,
    HG_WORKBENCH_CODEX_BIN: process.execPath,
    HG_WORKBENCH_DELIVERY: JSON.stringify({
      sha256: "a".repeat(64),
      harnessVersion: "0.178.0",
      model: "offline-fixture",
      components: ["example"],
    }),
  };
  t.after(() => {
    process.env = env;
  });
  const { WorkspaceFs } = await import("../server/filesystem.js");
  const { AttachmentStore } = await import("../server/attachments.js");
  const files = new WorkspaceFs(project, true);
  await files.init();
  const docs = path.join(project, "docs");
  await fs.mkdir(docs);
  const outside = path.join(root, "private.txt");
  await fs.writeFile(outside, "private");

  await t.test("only the exact workspace can be selected", async () => {
    assert.equal(files.basePath, project);
    assert.equal(files.browseStart, project);
    assert.equal((await files.scoped(project)).path, project);
    await assert.rejects(files.scoped(root));
    await assert.rejects(files.scoped(docs));
    await assert.rejects(files.resolveWorkspace(project));
    await assert.rejects(files.listWorkspaces(project, true));
    await assert.rejects(new WorkspaceFs(root, true, true).init());
  });

  await t.test("ordinary files support create, edit, preview, download and upload", async () => {
    await files.create("docs", "draft.txt");
    await files.write("docs/draft.txt", "hello");
    assert.equal((await files.read("docs/draft.txt")).content, "hello");
    assert.equal((await files.download("docs/draft.txt")).path, path.join(docs, "draft.txt"));
    await files.delete("docs/draft.txt");
    await files.uploadStream("docs", "input.txt", [Buffer.from("input")]);
    assert.equal(await fs.readFile(path.join(docs, "input.txt"), "utf8"), "input");
  });

  await t.test("hidden files, linked files and instructions stay protected", async () => {
    await fs.mkdir(path.join(project, ".agents", "skills"), { recursive: true });
    await fs.mkdir(path.join(project, ".codex"));
    await fs.writeFile(path.join(project, ".agents", "skills", "SKILL.md"), "skill");
    await fs.writeFile(path.join(project, ".codex", "config.toml"), "config");
    await fs.writeFile(path.join(project, "AGENTS.md"), "instructions");
    await fs.writeFile(path.join(project, ".env"), "private");
    await fs.symlink(outside, path.join(project, "link.txt"));
    await fs.symlink(docs, path.join(project, "alias"));
    await fs.symlink(path.join(project, ".agents"), path.join(project, "skills"));
    await fs.link(outside, path.join(project, "hard.txt"));
    assert.deepEqual(
      (await files.list()).map(({ name }) => name),
      ["docs"],
    );
    assert.deepEqual(
      (await files.search(".")).entries.map(({ path }) => path),
      ["docs/input.txt"],
    );
    for (const file of [
      "AGENTS.md",
      ".env",
      ".agents/skills/SKILL.md",
      ".codex/config.toml",
      "skills/skills/SKILL.md",
      "link.txt",
      "alias/input.txt",
      "hard.txt",
      "docs/../docs/input.txt",
      "../private.txt",
      outside,
      "docs\\input.txt",
    ]) {
      await assert.rejects(files.read(file), file);
      await assert.rejects(files.write(file, "changed"), file);
      await assert.rejects(files.download(file), file);
      await assert.rejects(files.delete(file), file);
    }
    for (const dir of ["alias", "skills", ".agents", ".codex", ".."]) {
      await assert.rejects(files.list(dir));
      await assert.rejects(files.create(dir, "extra.md"));
      await assert.rejects(files.upload(dir, "extra.md", ""));
    }
    for (const name of [".env", "AGENTS.md", "agents.override.md", "../new.txt"]) {
      await assert.rejects(files.create("docs", name));
      await assert.rejects(files.upload("docs", name, ""));
    }
    assert.equal(await fs.readFile(path.join(project, "AGENTS.md"), "utf8"), "instructions");
    assert.equal(await fs.readFile(outside, "utf8"), "private");
  });

  await t.test("a download cannot follow a directory swapped after resolution", async () => {
    const { openDeliveryFile } = await import("../server/delivery.js");
    const directory = path.join(project, "download");
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "private.txt"), "public");
    const download = await files.download("download/private.txt");
    const opened = await openDeliveryFile(download.path);
    try {
      await fs.rename(directory, path.join(project, "renamed"));
      await fs.symlink(root, directory);
      await assert.rejects(openDeliveryFile(download.path), /changed/);
      assert.equal(await opened.readFile("utf8"), "public");
    } finally {
      await opened.close();
    }
  });

  await t.test("replacing a directory during upload cannot redirect cleanup", async () => {
    const staging = path.join(project, "staging");
    await fs.mkdir(staging);
    let replacement = "";
    async function* body() {
      yield Buffer.from("upload");
      const [temporary] = await fs.readdir(staging);
      await fs.rename(staging, path.join(root, "moved"));
      await fs.symlink(root, staging);
      replacement = path.join(root, temporary);
      await fs.writeFile(replacement, "private");
    }
    await assert.rejects(files.uploadStream("staging", "result.txt", body()), /changed/);
    assert.equal(await fs.readFile(replacement, "utf8"), "private");
    await assert.rejects(fs.stat(path.join(root, "result.txt")), { code: "ENOENT" });
  });

  await t.test("project copies keep their bytes and never overwrite existing work", async () => {
    const { stageProjectInputs } = await import("../server/project-inputs.js");
    const bytes = Buffer.from([0, 255, 1, 10]);
    const input = { name: "收据.bin", bytes };
    const stage = (name: string) => stageProjectInputs(project, [{ name, bytes }]);
    const file = path.join(project, input.name);
    assert.deepEqual(await stage(input.name), [input.name]);
    const original = await fs.stat(file);
    assert.equal(original.mode & 0o777, 0o600);
    await stage(input.name);
    assert.equal((await fs.stat(file)).ino, original.ino);
    await fs.symlink(outside, path.join(project, "linked-input"));
    await fs.link(file, path.join(project, "duplicate-input"));
    await assert.rejects(stage(input.name));
    await fs.unlink(path.join(project, "duplicate-input"));
    for (const name of [
      "linked-input",
      "docs",
      "../other",
      ".agents",
      ".codex",
      "AGENTS.md",
      "credentials.json",
      "auth.json",
      "sitecustomize.py",
      "config.toml",
      "history.sqlite",
    ])
      await assert.rejects(stage(name));
    const fresh = { name: "fresh.txt", bytes };
    await assert.rejects(stageProjectInputs(project, [fresh, { ...fresh, name: "FRESH.txt" }]));
    await assert.rejects(
      stageProjectInputs(project, [fresh, { ...input, bytes: Buffer.from("different") }]),
    );
    assert.equal(await fs.stat(path.join(project, fresh.name)).catch(() => null), null);
    assert.deepEqual(await fs.readFile(file), bytes);
    assert.equal(await fs.readFile(outside, "utf8"), "private");
  });

  await t.test("attachment downloads require a bound session and safe manifest", async () => {
    const store = new AttachmentStore();
    await store.init();
    store.registerThread("old");
    await assert.rejects(store.directoryFor("old"));
    assert.throws(() => store.bindThread("old", root));
    store.bindThread("new", project);
    const dir = await store.directoryFor("new");
    const session = new WorkspaceFs(dir, true, true);
    await session.init();
    const input = { id: "id", name: "hello.txt", kind: "text", data: "hello" };
    for (const name of [".env", "../other", "AGENTS.md", " .env"])
      await assert.rejects(store.save("new", "msg", "prompt", [{ ...input, name }]));
    await store.save("new", "msg", "prompt", [input]);
    const download = () => store.resolveDownload("new", "msg", "id");
    assert.deepEqual((await download())?.bytes, Buffer.from("hello"));
    assert.deepEqual(
      (await session.list()).map(({ name }) => name),
      ["hello.txt"],
    );
    await assert.rejects(session.read(".codex-web-msg.json"));
    const manifest = path.join(dir, ".codex-web-msg.json");
    const record = JSON.parse(await fs.readFile(manifest, "utf8"));
    const other = path.join(store.rootPath, "old");
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, "other.txt"), "private");
    await fs.writeFile(path.join(dir, ".hidden"), "private");
    await fs.symlink(path.join(dir, "hello.txt"), path.join(dir, "alias.txt"));
    await fs.link(outside, path.join(dir, "hard.txt"));
    for (const relativePath of [
      "old/other.txt",
      "new/../old/other.txt",
      "new/.hidden",
      "new/alias.txt",
      "new/hard.txt",
    ]) {
      record.attachments[0].relativePath = relativePath;
      await fs.writeFile(manifest, JSON.stringify(record));
      assert.equal(await download(), null, relativePath);
    }
    record.attachments[0].relativePath = "new/hello.txt";
    await fs.writeFile(manifest, JSON.stringify(record));
    const unbound = new AttachmentStore();
    await unbound.init();
    assert.equal(await unbound.resolveDownload("new", "msg", "id"), null);
    await fs.rename(dir, path.join(root, "previous"));
    await fs.symlink(path.join(root, "previous"), dir);
    await assert.rejects(store.directoryFor("new"));
    await assert.rejects(session.list());
    assert.equal(await download(), null);
  });

  await t.test(
    "delivery messages keep the sent bytes independently of session edits and filename reuse",
    async () => {
      const reopen = async () => {
        const store = new AttachmentStore();
        await store.init();
        store.bindThread("orders", project);
        return store;
      };
      const store = await reopen();
      const input = { id: "same", name: "orders.csv", kind: "text", data: "day-1" };
      await store.save("orders", "first", "Monday", [input]);
      await store.setTurnId("orders", "first", "turn-1");
      const dir = await store.directoryFor("orders");
      const session = new WorkspaceFs(dir, true, true);
      await session.init();
      const download = async (source: InstanceType<typeof AttachmentStore>, message: string) =>
        (await source.resolveDownload("orders", message, "same"))?.bytes?.toString();
      const original = (await store.resolveDownload("orders", "first", "same"))!.path;
      assert.notEqual(original, path.join(dir, "orders.csv"));
      await assert.rejects(session.read(path.basename(original)));
      await session.write("orders.csv", "day-9");
      assert.equal(await download(store, "first"), "day-1");
      await session.delete("orders.csv");
      assert.equal(await download(store, "first"), "day-1");
      await store.save("orders", "second", "Tuesday", [{ ...input, data: "day-2" }]);
      assert.equal((await session.read("orders.csv")).content, "day-2");
      const again = await reopen();
      const item = await again.load("orders", "app-item", "turn-1");
      assert.equal(item?.attachments[0].messageId, "first");
      assert.equal(await download(again, "first"), "day-1");
      assert.equal(await download(again, "second"), "day-2");
      assert.equal(await download(again, "absent"), undefined);
      const files = (await fs.readdir(dir)).sort();
      await assert.rejects(again.save("orders", "first", "Retry", [{ ...input, data: "day-3" }]));
      await assert.rejects(again.save("orders", "duplicate", "Invalid", [input, input]));
      assert.deepEqual((await fs.readdir(dir)).sort(), files);
      assert.equal(await download(again, "first"), "day-1");
      again.bindThread("clone", project);
      await again.cloneMessage("orders", "clone", "first");
      const clone = await again.directoryFor("clone");
      assert.equal(await fs.readFile(path.join(clone, "orders.csv"), "utf8"), "day-1");
      await fs.writeFile(path.join(clone, "orders.csv"), "edited");
      const copy = await again.resolveDownload("clone", "first", "same");
      assert.equal(copy?.bytes?.toString(), "day-1");
      await again.removeMessage("clone", "first");
      await assert.rejects(fs.access(copy!.path));
      assert.equal(await fs.readFile(path.join(clone, "orders.csv"), "utf8"), "edited");
      await fs.unlink(original);
      assert.equal(await download(again, "first"), undefined);
      assert.equal((await again.load("orders", "first"))?.attachments[0].unavailable, true);
      assert.equal(await download(again, "second"), "day-2");
      const second = await again.resolveDownload("orders", "second", "same");
      await fs.chmod(second!.path, 0o600);
      await fs.writeFile(second!.path, "day-9");
      assert.equal(await download(again, "second"), undefined);
      assert.equal((await again.load("orders", "second"))?.attachments[0].unavailable, true);
      await assert.rejects(again.cloneMessage("orders", "clone", "second"));
      await again.removeThread("orders");
      assert.equal(
        (await fs.readdir(dir)).some((name) => name.startsWith(".codex-web-original-")),
        false,
      );
    },
  );

  await t.test("empty and binary attachments require a unique identity and verified bytes", async () => {
    const store = new AttachmentStore();
    await store.init();
    store.bindThread("binary", project);
    const attachment = { id: "bin", name: "data.bin", kind: "file", data: "" };
    const bytes = Buffer.from([0, 255, 1]);
    await store.save("binary", "first", "Files", [
      { ...attachment, data: "data:application/octet-stream;base64," + bytes.toString("base64") },
      { ...attachment, id: "empty", name: "empty.bin" },
    ]);
    const download = (id: string) => store.resolveDownload("binary", "first", id);
    assert.deepEqual((await download("bin"))?.bytes, bytes);
    assert.deepEqual((await download("empty"))?.bytes, Buffer.alloc(0));

    const manifest = path.join(await store.directoryFor("binary"), ".codex-web-first.json");
    const record = JSON.parse(await fs.readFile(manifest, "utf8"));
    const [original, empty] = record.attachments;
    for (const attachments of [
      [{ ...original, sha256: undefined }, empty],
      [original, empty, original],
    ]) {
      await fs.writeFile(manifest, JSON.stringify({ ...record, attachments }));
      assert.equal(await download("bin"), null);
      const message = await store.load("binary", "first");
      assert.equal(message?.attachments[0].unavailable, true);
      assert.deepEqual((await download("empty"))?.bytes, Buffer.alloc(0));
    }
  });
});
