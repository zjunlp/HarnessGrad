import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { unzipSync } from "fflate";
import { archiveChunks, archiveTickets, turnArchive } from "../server/turn-archive.js";

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const file = (path: string, sha256 = digest("")) => ({ path, sha256 });
const request = (files: unknown[]) => ({ threadId: "a", turnId: "1", files });
const connected = new AbortController().signal;

test("rejects unsafe or conflicting names before issuing a download", async () => {
  const history = {
    async read() {
      return { status: "saved" as const, size: 0, sha256: digest(""), stream: undefined };
    },
  };
  for (const files of [
    [],
    [file("same"), file("same")],
    [file("ok"), { path: "missing-digest" }],
    [file("ok"), file("bad", "0".repeat(63))],
    [file("ok"), { ...file("forged"), turnId: "other" }],
  ])
    assert.equal(await turnArchive(history, request(files), connected), 400);

  for (const name of [
    "/absolute",
    "../parent",
    "folder/../x",
    "folder//x",
    "folder\\x",
    "C:/x",
    "folder/.private",
    "folder/AGENTS.md",
    "folder/auth.json",
    "NUL.txt",
    "COM¹.txt",
    "con .log",
    "name.",
    "name ",
    "bad\u0000name",
    "x／y",
    "a?b",
    "x".repeat(256),
  ])
    assert.equal(
      await turnArchive(history, request([file("ok"), file(name)]), connected),
      422,
      name,
    );
  for (const [one, two] of [
    ["A.txt", "a.txt"],
    ["Å.txt", "A\u030A.txt"],
    ["x/Ｆile", "x/file"],
    ["x", "X/nested"],
    ["x/nested", "X"],
    ["x/name", "X/different"],
  ])
    assert.equal(await turnArchive(history, request([file(one), file(two)]), connected), 422);
});

test("uses only ZIP32 size and count bounds, including headers and both UTF-8 names", async () => {
  const sha = digest("");
  const many = Array.from({ length: 0xffff }, (_, i) => file(String(i), sha));
  let size = 0;
  const history = {
    async read(_thread: string, _turn: string, name: string) {
      return {
        status: "saved" as const,
        size: name === "乙" ? size : 0,
        sha256: sha,
        stream: undefined,
      };
    },
  };
  assert.equal(await turnArchive(history, request(many), connected), 413);
  const result = await turnArchive(history, request(many.slice(0, 513)), connected);
  assert.ok(typeof result === "object");
  assert.equal(result.files.length, 513);
  const two = request([file("x"), file("乙")]);
  size = 0xffffffff - 22 - 2 * (30 + 16 + 46) - 2 * (1 + 3) - 1;
  const largest = await turnArchive(history, two, connected);
  assert.ok(typeof largest === "object");
  assert.equal(largest.size, 0xfffffffe);
  size++;
  assert.equal(await turnArchive(history, two, connected), 413);
});

test("only the latest unexpired ticket can be used once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tickets = archiveTickets();
  const first = { threadId: "a", turnId: "turn", files: [], size: 100 };
  const older = tickets.issue(first, 100);
  const second = { ...first, threadId: "b" };
  const current = tickets.issue(second, 100);
  assert.equal(tickets.take(older), undefined);
  assert.equal(tickets.take(current), second);
  assert.equal(tickets.take(current), undefined);
  const expired = tickets.issue(first, 100);
  t.mock.timers.tick(101);
  assert.equal(tickets.take(expired), undefined);
});

test("streams empty and multi-chunk entries and stops on changed bytes or disconnect", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "turn-archive-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const empty = path.join(root, "empty");
  const data = path.join(root, "data");
  const expected = Buffer.alloc(150000, 234);
  await fs.writeFile(empty, "");
  await fs.writeFile(data, expected);
  const files = [file("empty"), file("a/file", digest(expected)), file("b/file", digest(expected))];
  let size = expected.length;
  const opened: ReturnType<typeof createReadStream>[] = [];
  const history = {
    async read(thread: string, turn: string, name: string, sha256?: string) {
      const entry = files.find((item) => item.path === name)!;
      assert.deepEqual([thread, turn], ["a", "1"]);
      if (sha256) assert.equal(sha256, entry.sha256);
      const binary = entry.path !== "empty";
      const stream = sha256 ? createReadStream(binary ? data : empty) : undefined;
      if (stream) opened.push(stream);
      return {
        status: "saved" as const,
        sha256: entry.sha256,
        size: !binary ? 0 : name === "a/file" ? expected.length : size,
        stream,
      };
    },
  };
  const input = request(files);
  const result = await turnArchive(history, input, connected);
  assert.ok(typeof result === "object");
  assert.equal(opened.length, 0);
  const stream = () => Array.fromAsync(archiveChunks(history, result, connected));
  const output = Buffer.concat(await stream());
  assert.equal(output.length, result.size);
  const members = unzipSync(output);
  assert.deepEqual(
    Object.keys(members),
    files.map((entry) => entry.path),
  );
  for (const { path, sha256 } of files) assert.equal(digest(Buffer.from(members[path])), sha256);
  assert.ok(opened.every((reader) => reader.destroyed));
  opened.length = 0;
  const client = new AbortController();
  const interrupted = archiveChunks(history, result, client.signal);
  while (opened.length < 2) await interrupted.next();
  client.abort();
  await assert.rejects(Array.fromAsync(interrupted), /abort/i);
  assert.equal(opened.length, 2);
  assert.ok(opened.every((reader) => reader.destroyed));
  await assert.rejects(turnArchive(history, input, client.signal), /abort/i);
  assert.deepEqual(Buffer.concat(await stream()), output);
  size = expected.length - 1;
  await assert.rejects(stream(), /unavailable/);
  size = expected.length;
  await fs.writeFile(data, Buffer.alloc(size + 1, 234));
  await assert.rejects(stream(), /unavailable/);
  await fs.writeFile(data, Buffer.alloc(size, 235));
  await assert.rejects(stream(), /unavailable/);
});
