import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate as flushed } from "node:timers/promises";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TurnFileArchive } from "../src/components/TurnFileArchive";
import { TurnFileLink } from "../src/components/TurnFileLink";
import { createTurnFiles, type TurnFile } from "../src/turn-files";
import type { UiItem } from "../src/types";

// Node renders the conversation without Vite's static asset loader.
const logo = registerHooks({
  load(url, context, next) {
    return url.endsWith("/assets/codex.svg")
      ? { format: "module", source: 'export default "codex.svg"', shortCircuit: true }
      : next(url, context);
  },
});
const { Conversation } = await import("../src/components/Conversation");
logo.deregister();

const noop = () => {};
const sha256 = "ab12".repeat(16);
const token = "B".repeat(40) + "_-A";
const workspace = "/projects/one";
const basePath = "/local";
const threadId = "thread";
const props: ComponentProps<typeof Conversation> = {
  projectOnly: true,
  items: [],
  threadId,
  running: false,
  scrollRequest: 0,
  workspace,
  workspaceToken: "test",
  sessionDirectory: "/sessions/thread",
  inheritedDirectories: ["/sessions/earlier"],
  basePath,
  hasEarlier: false,
  loadingEarlier: false,
  loadEarlier: noop,
  openFile: noop,
  answer: async () => {},
  implementPlan: async () => false,
  revisePlan: noop,
};
const conversation = (items: UiItem[], projectOnly = true) =>
  renderToStaticMarkup(createElement(Conversation, { ...props, items, projectOnly }));
const link = (file: TurnFile, alt?: string) =>
  renderToStaticMarkup(
    createElement(TurnFileLink, { file, path: "report.png", waiting: false, preview: noop, alt }),
  );

test("project Markdown and generated images never expose the latest workspace file, even without a turn", () => {
  const items: UiItem[] = [
    {
      type: "assistant_message",
      id: "reply",
      turnId: "turn-a",
      streaming: false,
      text: "[file](out/a.json) ![photo](/work/details/a.png) [chart](file:///projects/one/chart.jpg)",
    },
    { type: "generated_image", id: "image", turnId: "turn-b", src: "out/b.png", alt: "result" },
    {
      type: "assistant_message",
      id: "old",
      streaming: false,
      text: "[old](/work/out/a.json) ![old image](out/b.png)",
    },
  ];
  const html = conversation(items);
  for (const path of ["out/a.json", "details/a.png", "chart.jpg", "out/b.png"])
    assert.ok(html.includes(`data-path="${path}" data-status="pending"`));
  assert.equal(html.match(/未保留该回合版本/g)?.length, 2);
  assert.doesNotMatch(html, /scope=workspace|api\/files|\?file=|<img |<a /);
  const standalone = conversation(items, false);
  assert.match(standalone, /\?file=out%2Fa.json&amp;scope=workspace/);
  assert.match(standalone, /api\/files\/raw\?path=out%2Fb.png&amp;scope=workspace/);
  assert.doesNotMatch(standalone, /turn-file/);
});

test("session links, earlier session attachments and image previews retain their scope", () => {
  const html = conversation([
    {
      type: "assistant_message",
      id: "a",
      turnId: "ta",
      streaming: false,
      text: "[own](/sessions/thread/a.pdf) [old](/sessions/earlier/b.txt) ![image](/sessions/thread/p.png)",
    },
    {
      type: "user_message",
      id: "u",
      text: "",
      attachmentThreadId: "earlier",
      attachments: [{ id: "att", kind: "image", name: "img.jpg" }],
    },
  ]);
  assert.match(html, /\?file=a.pdf&amp;scope=thread&amp;session=thread/);
  assert.match(html, /api\/files\/download\?path=b.txt&amp;scope=thread&amp;threadId=earlier/);
  assert.match(html, /api\/files\/raw\?path=p.png&amp;scope=thread&amp;threadId=thread/);
  assert.match(html, /\/local\/attachments\/earlier\/u\/att\?inline=1/);
  assert.doesNotMatch(html, /turn-file/);
});

test("history uses the original message ID and shows unverifiable uploads without linking them", () => {
  const html = conversation([
    {
      type: "user_message",
      id: "app-item",
      text: "orders",
      attachments: [
        { id: "id-1", name: "orders.csv", kind: "text", messageId: "first" },
        { id: "id-2", name: "photo.jpg", kind: "image", unavailable: true, data: "unverified" },
      ],
    },
    {
      type: "assistant_message",
      id: "result",
      turnId: "turn",
      streaming: false,
      text: "[file](./one/result.csv)",
    },
  ]);
  assert.match(html, /\/local\/attachments\/thread\/first\/id-1/);
  assert.match(html, /无法核实发送时的原件/);
  assert.match(html, /photo.jpg/);
  assert.doesNotMatch(html, /app-item\/id-1|id-2|unverified|<img /);
  assert.match(html, /data-path="one\/result.csv"/);
});

test("metadata is shared, downloads and automatic previews are pinned, and one deletion updates every link", async (t) => {
  const requests: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return Response.json(
      init.method === "POST" ? { status: "removed" } : { status: "saved", sha256, size: 15 },
    );
  });
  const store = createTurnFiles(basePath, "t & 1");
  const file = store("a+b", "表 #/report.png");
  const duplicate = store("a+b", "表 #/report.png");
  assert.equal(file, duplicate);
  for (const invalid of [
    store(undefined, "x"),
    store("", "x"),
    createTurnFiles("", "")("a", "x"),
  ]) {
    invalid.subscribe(noop)();
    await invalid.refresh();
    assert.equal(invalid.snapshot().status, "unavailable");
  }
  assert.equal(requests.length, 0);
  const changes: string[] = [];
  const off = file.subscribe(noop);
  const unwatch = duplicate.subscribe(() => changes.push(duplicate.snapshot().status));
  await flushed();
  const query = "threadId=t+%26+1&turnId=a%2Bb&path=%E8%A1%A8+%23%2Freport.png";
  const api = "/local/api/turn-files";
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, api + "?" + query);
  assert.equal(requests[0].init.cache, "no-store");
  const html = link(file, "image").replaceAll("&amp;", "&");
  assert.ok(html.includes(`src="${api}/raw?${query}&sha256=${sha256}"`));
  assert.ok(html.includes(`href="${api}/download?${query}&sha256=${sha256}" download`));
  assert.match(html, /本轮文件快照.*下载原始快照.*删除快照/);
  assert.doesNotMatch(link(file), /<img /);
  await file.remove("c".repeat(64));
  assert.equal(requests.length, 1);
  await Promise.all([file.remove(sha256), duplicate.remove(sha256)]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, `${api}/remove?${query}&sha256=${sha256}`);
  assert.equal(requests[1].init.method, "POST");
  assert.deepEqual(requests[1].init.headers, { "Content-Type": "application/json" });
  assert.equal(requests[1].init.body, "{}");
  assert.deepEqual(changes, ["saved", "removing", "removed"]);
  assert.match(link(duplicate), /本轮快照已删除/);
  assert.doesNotMatch(link(duplicate, "image"), /href=|<img |turn-file-remove/);
  off();
  unwatch();
});

test("late metadata cannot replace a different turn or session, and unusable metadata exposes no file", async (t) => {
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const query = new URL(url, "http://localhost").searchParams;
    if (query.get("threadId") === "other") return Response.json({ status: "removed" });
    const status = query.get("turnId");
    return status === "first" ? delayed : Response.json({ status, sha256: "bad" });
  });
  const store = createTurnFiles("", threadId);
  const first = store("first", "same");
  const unchanged = store("unchanged", "same");
  const unavailable = store("unavailable", "same");
  const malformed = store("saved", "same");
  const other = createTurnFiles("", "other")("first", "same");
  const all = [first, unchanged, unavailable, malformed, other];
  const stops = all.map((file) => file.subscribe(noop));
  await flushed();
  finish(Response.json({ status: "saved", sha256 }));
  await flushed();
  assert.deepEqual(
    all.map((file) => file.snapshot().status),
    ["saved", "unchanged", "unavailable", "error", "removed"],
  );
  assert.match(link(unchanged), /本轮未观察到内容变化/);
  for (const file of all.slice(1))
    assert.doesNotMatch(link(file, "image"), /href=|<img |turn-file-remove/);
  stops.forEach((stop) => stop());
});

test("pending metadata has bounded retries, stops when hidden and supports manual refresh", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(++requests <= 3 ? { status: "pending" } : { status: "saved", sha256 }),
  );
  const file = createTurnFiles("", threadId)("ta", "report.png");
  const hide = file.subscribe(noop);
  await flushed();
  hide();
  t.mock.timers.tick(5000);
  await flushed();
  assert.equal(requests, 1);
  const stop = file.subscribe(noop);
  for (let i = 0; i < 5; i++) {
    await flushed();
    t.mock.timers.tick(5000);
  }
  assert.equal(requests, 3);
  assert.match(link(file), /turn-file-refresh/);
  await file.refresh();
  assert.equal(file.snapshot().status, "saved");
  stop();
});

test("unconfirmed deletion requires fresh metadata before offering any file action", async (t) => {
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    methods.push(init.method || "GET");
    if (init.method === "POST") return Response.json({ error: "not removed" });
    return Response.json({ status: "saved", sha256 });
  });
  const file = createTurnFiles("", threadId)("ta", "same");
  const stop = file.subscribe(noop);
  await flushed();
  await file.remove(sha256);
  assert.equal(file.snapshot().status, "error");
  assert.doesNotMatch(link(file, "image"), /href=|<img |turn-file-remove|已删除/);
  await file.refresh();
  assert.equal(file.snapshot().status, "saved");
  assert.deepEqual(methods, ["GET", "POST", "GET"]);
  stop();
});

test("unavailable snapshots explain known reasons without exposing arbitrary backend text or actions", async (t) => {
  for (const [reason, message] of [
    ["storage", "快照保存失败，请检查存储空间"],
    ["concurrent", "并行作答或编辑，无法确定本轮版本"],
    ["failed", "本轮任务未完成，未保存快照"],
    ["unreadable", "文件已变化或无法作为普通文件读取"],
    ["corrupt", "本轮快照已损坏"],
    ["removed", "本轮快照已删除"],
    [undefined, "未保留该回合版本"],
    ["private-diagnostic", "未保留该回合版本"],
    ["__proto__", "未保留该回合版本"],
  ] as const) {
    const mock = t.mock.method(globalThis, "fetch", async () =>
      Response.json({ status: "unavailable", reason, sha256 }),
    );
    const file = createTurnFiles("", threadId)("ta", "report.png");
    await file.refresh();
    const html = link(file, "image");
    assert.ok(html.includes(message));
    assert.doesNotMatch(html, /private-diagnostic|href=|<img |turn-file-remove|turn-file-refresh/);
    mock.mock.restore();
  }
});

test("each finished turn groups distinct project links across replies, including collapsed progress", () => {
  const reply = (
    turnId: string,
    id: string,
    text: string,
  ): Extract<UiItem, { type: "assistant_message" }> => ({
    type: "assistant_message",
    turnId,
    id,
    text,
    streaming: false,
  });
  const turnId = "first";
  const items: UiItem[] = [
    {
      type: "user_message",
      turnId,
      id: "ask",
      text: "[input](input.csv)",
      attachments: [{ id: "upload", name: "original.csv", kind: "text" }],
    },
    {
      ...reply(turnId, "progress", "![draft](/work/a/report.png) [table][ref]\n\n[ref]: data.csv"),
      phase: "commentary",
    },
    {
      type: "command",
      turnId,
      id: "tool",
      command: "[x](tool.json)",
      output: "[z](other.json)",
      status: "done",
    },
    reply(turnId, "mid", "[same](./a/report.png#p) [other](file:///projects/one/b/report.png)"),
    reply(
      turnId,
      "end",
      [
        "Final reply. [same](/work/b/report.png) [web](https://example.org)",
        "[session](/sessions/thread/upload.pdf) [prior](/sessions/earlier/name.txt)",
        "[outside](/tmp/out.txt) [bad](../escape.txt) `[code](code.txt)` not-a-link.csv",
        "",
        "[unused]: extra.pdf",
      ].join("\n"),
    ),
    reply("second", "another", "[other](other.txt) [same](./other.txt)"),
  ];
  const html = conversation(items);
  assert.equal(html.match(/class="turn-file-archive"/g)?.length, 1);
  assert.match(html, /Final reply.*turn-file-archive.*3 个待核验/s);
  assert.doesNotMatch(html, /data-path="data.csv"|下载本轮 ZIP/);
  assert.doesNotMatch(conversation(items, false), /turn-file-archive/);
  const active = renderToStaticMarkup(
    createElement(Conversation, { ...props, items, running: true, activeTurnId: turnId }),
  );
  assert.doesNotMatch(active, /turn-file-archive/);
  const paged = renderToStaticMarkup(
    createElement(Conversation, { ...props, items: items.slice(1), hasEarlier: true }),
  );
  assert.match(paged, /仅统计本轮已加载回复/);
});

test("a turn with only collapsed replies has one archive, drafts and different turns cannot supply links", () => {
  const first = {
    type: "assistant_message" as const,
    id: "progress",
    turnId: "a",
    phase: "commentary" as const,
    text: "[x](x.txt)",
    streaming: false,
  };
  const second = { ...first, id: "result", text: "[y](y.txt)" };
  assert.match(conversation([first, second]), /activity-group.*turn-file-archive.*2 个待核验/s);
  assert.doesNotMatch(conversation([first, { ...second, turnId: "b" }]), /turn-file-archive/);
  assert.doesNotMatch(
    conversation([first, second, { ...second, id: "draft", streaming: true }]),
    /turn-file-archive/,
  );
});

test("archive requests include only verified snapshots, keep subdirectories and reflect removals", async (t) => {
  const paths = new Set([
    "a/稿件.pdf",
    "b/稿件.pdf",
    "removed",
    "unchanged",
    "unavailable",
    "malformed",
  ]);
  const posts: RequestInit[] = [];
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/remove?")) return Response.json({ status: "removed" });
    if (init.method === "POST") {
      assert.equal(url, basePath + "/api/turn-files/archive");
      posts.push(init);
      return Response.json({ token });
    }
    reads++;
    const path = new URL(url, "http://localhost").searchParams.get("path")!;
    if (path.endsWith(".pdf")) return Response.json({ status: "saved", sha256, size: 3 });
    return Response.json(
      path === "malformed" ? { status: "saved", sha256: "wrong" } : { status: path, sha256 },
    );
  });
  const turnId = "verified";
  const turnFiles = createTurnFiles(basePath, threadId);
  const group = turnFiles.archive(turnId, paths);
  const render = () =>
    renderToStaticMarkup(
      createElement(TurnFileArchive, { turnFiles, turnId, paths, partial: false }),
    );
  const first = turnFiles(turnId, "a/稿件.pdf");
  const stop = group.subscribe(noop);
  const unwatch = first.subscribe(noop);
  const signal = new AbortController().signal;
  const before = group.snapshot();
  assert.equal(await group.download(before, signal), 409);
  await flushed();
  assert.equal(reads, paths.size);
  assert.match(render(), /下载本轮 ZIP（2 个文件）.*4 个未纳入/);
  const current = group.snapshot();
  assert.equal(current, group.snapshot());
  assert.equal(await group.download(before, signal), 409);
  assert.equal(posts.length, 0);
  const result = await group.download(current, signal);
  assert.equal(result, `${basePath}/api/turn-files/archive/${token}`);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].cache, "no-store");
  assert.equal(posts[0].mode, "same-origin");
  assert.equal(posts[0].redirect, "error");
  assert.equal(posts[0].signal, signal);
  assert.deepEqual(posts[0].headers, { "Content-Type": "application/json" });
  assert.deepEqual(JSON.parse(String(posts[0].body)), {
    threadId,
    turnId,
    files: [
      { path: "a/稿件.pdf", sha256 },
      { path: "b/稿件.pdf", sha256 },
    ],
  });
  await first.remove(sha256);
  assert.doesNotMatch(render(), /下载本轮 ZIP/);
  assert.match(render(), /1 个可用.*5 个未纳入/);
  assert.equal(await group.download(group.snapshot(), signal), 409);
  assert.equal(posts.length, 1);
  unwatch();
  stop();
});

test("an archive failure never falls back to project files and a conflict rechecks linked snapshots", async (t) => {
  let status = 200;
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    if (url.endsWith("/archive")) return Response.json({ error: "private diagnostic" }, { status });
    return Response.json(
      status === 409 && url.endsWith("path=a")
        ? { status: "removed" }
        : { status: "saved", sha256 },
    );
  });
  const store = createTurnFiles("", threadId);
  const archive = store.archive("turn", new Set(["a", "b"]));
  const stop = archive.subscribe(noop);
  await flushed();
  for (status of [200, 413, 422, 429, 409]) {
    assert.equal(
      await archive.download(archive.snapshot(), new AbortController().signal),
      status === 200 ? 0 : status,
    );
  }
  await flushed();
  assert.equal(store("turn", "a").snapshot().status, "removed");
  assert.equal(store("turn", "b").snapshot().status, "saved");
  assert.ok(urls.every((url) => url.startsWith("/api/turn-files")));
  stop();
});

test("deletion or leaving a thread while preparing a download discards its late ticket", async (t) => {
  let finish!: (response: Response) => void;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/archive"))
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return Response.json(
      url.includes("/remove?") ? { status: "removed" } : { status: "saved", sha256 },
    );
  });
  const store = createTurnFiles("", threadId);
  const archive = store.archive("turn", new Set(["a", "b"]));
  const stop = archive.subscribe(noop);
  await flushed();
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const result = archive.download(archive.snapshot(), controller.signal);
    if (cancel) controller.abort();
    else await store("turn", "a").remove(sha256);
    finish(Response.json({ token }));
    assert.equal(await result, cancel ? 0 : 409);
  }
  stop();
});

test("the archive URL is built locally from a strictly validated JSON ticket", async (t) => {
  let ticket: Response;
  t.mock.method(globalThis, "fetch", async (url: string) =>
    url.endsWith("/archive") ? ticket : Response.json({ status: "saved", sha256 }),
  );
  const store = createTurnFiles("", threadId);
  const archive = store.archive("turn", new Set(["a", "b"]));
  const stop = archive.subscribe(noop);
  await flushed();
  const request = () => archive.download(archive.snapshot(), new AbortController().signal);
  for (const invalid of [
    null,
    123,
    [token],
    token.slice(1),
    token + "=",
    token + "\n",
    token.slice(1) + "/",
    token.slice(1) + "?",
    "https://example.org/turn.zip",
    "../current",
  ]) {
    ticket = Response.json({ token: invalid });
    assert.equal(await request(), 0);
  }
  ticket = new Response("invalid", { headers: { "Content-Type": "application/json" } });
  assert.equal(await request(), 0);
  ticket = new Response(JSON.stringify({ token }), {
    headers: { "Content-Type": "application/zip" },
  });
  assert.equal(await request(), 0);
  ticket = Response.json(
    { token, url: "https://example.org/turn.zip" },
    {
      headers: { "Content-Type": "application/json; charset=utf-8" },
    },
  );
  assert.equal(await request(), `/api/turn-files/archive/${token}`);
  stop();
});

test("large turns send all verified paths and leave file data to the browser", async (t) => {
  const paths = new Set(Array.from({ length: 513 }, (_, i) => `sub/${i}.txt`));
  let posts = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts++;
      assert.deepEqual(
        JSON.parse(String(init.body)).files,
        Array.from(paths, (path) => ({ path, sha256 })),
      );
      return Response.json({ token });
    }
    return Response.json({
      status: "saved",
      sha256,
      size: url.endsWith("sub%2F0.txt") ? 33 * 1024 * 1024 : 1,
    });
  });
  const store = createTurnFiles(basePath, threadId);
  const archive = store.archive("turn", paths);
  const stop = archive.subscribe(noop);
  await flushed();
  assert.equal(
    await archive.download(archive.snapshot(), new AbortController().signal),
    `${basePath}/api/turn-files/archive/${token}`,
  );
  assert.equal(posts, 1);
  stop();
});

test("a newly verified file invalidates a ticket for the previous subset", async (t) => {
  let finish!: (response: Response) => void;
  let late = true;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/archive"))
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    if (late && url.endsWith("path=late")) return new Response(null, { status: 503 });
    return Response.json({ status: "saved", sha256 });
  });
  const store = createTurnFiles("", threadId);
  const archive = store.archive("turn", new Set(["a", "b", "late"]));
  const stop = archive.subscribe(noop);
  await flushed();
  const request = archive.download(archive.snapshot(), new AbortController().signal);
  late = false;
  await store("turn", "late").refresh();
  finish(Response.json({ token }));
  assert.equal(await request, 409);
  stop();
});

test("automatic retries pause ZIP downloads, then expose the available subset and manual refresh", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let checks = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.ok(!url.endsWith("/archive"));
    return Response.json(
      url.endsWith("path=late") && ++checks <= 3
        ? { status: "pending" }
        : { status: "saved", sha256 },
    );
  });
  const turnFiles = createTurnFiles("", threadId);
  const turnId = "turn";
  const paths = new Set(["a", "b", "late"]);
  const archive = turnFiles.archive(turnId, paths);
  const render = () =>
    renderToStaticMarkup(
      createElement(TurnFileArchive, { turnFiles, turnId, paths, partial: false }),
    );
  const stop = archive.subscribe(noop);
  await flushed();
  assert.match(render(), /disabled=.*1 个待核验/);
  assert.equal(await archive.download(archive.snapshot(), new AbortController().signal), 409);
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(5000);
    await flushed();
  }
  assert.equal(checks, 3);
  assert.doesNotMatch(render(), /disabled=/);
  assert.match(render(), /下载本轮 ZIP（2 个文件）.*1 个未纳入/);
  const late = turnFiles(turnId, "late");
  assert.match(link(late), /turn-file-refresh/);
  const refresh = late.refresh();
  assert.match(render(), /disabled=.*1 个待核验/);
  await refresh;
  assert.match(render(), /下载本轮 ZIP（3 个文件）/);
  assert.doesNotMatch(render(), /disabled=|未纳入|待核验/);
  stop();
});

test("one recheck refreshes only paused or failed lookups without restarting automatic retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url, "http://localhost").searchParams.get("path")!;
    reads.push(path);
    const count = reads.filter((item) => item === path).length;
    if (path === "late" && count <= 4) return Response.json({ status: "pending" });
    if (path === "retry" && count <= 2) return new Response(null, { status: 503 });
    if (["removed", "unchanged", "unavailable"].includes(path))
      return Response.json({ status: path });
    return Response.json({ status: "saved", sha256 });
  });
  const turnFiles = createTurnFiles("", threadId);
  const turnId = "turn";
  const paths = new Set(["a", "b", "late", "retry", "removed", "unchanged", "unavailable"]);
  const archive = turnFiles.archive(turnId, paths);
  const render = () =>
    renderToStaticMarkup(
      createElement(TurnFileArchive, { turnFiles, turnId, paths, partial: false }),
    );
  const stop = archive.subscribe(noop);
  await flushed();
  assert.match(render(), /1 个待核验.*重新核验（1 个）/);
  archive.recheck();
  await flushed();
  assert.deepEqual(reads.slice(paths.size), ["retry"]);
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(5000);
    await flushed();
  }
  assert.match(render(), /下载本轮 ZIP（2 个文件）.*5 个未纳入.*重新核验（2 个）/);
  const before = reads.length;
  archive.recheck();
  archive.recheck();
  assert.match(render(), /disabled=.*2 个待核验/);
  assert.doesNotMatch(render(), /重新核验/);
  await flushed();
  t.mock.timers.tick(5000);
  await flushed();
  assert.deepEqual(reads.slice(before), ["late", "retry"]);
  assert.match(render(), /下载本轮 ZIP（3 个文件）.*4 个未纳入.*重新核验（1 个）/);
  archive.recheck();
  await flushed();
  assert.deepEqual(reads.slice(before), ["late", "retry", "late"]);
  assert.match(render(), /下载本轮 ZIP（4 个文件）.*3 个未纳入/);
  assert.doesNotMatch(render(), /重新核验|待核验/);
  assert.match(link(turnFiles(turnId, "late")), /下载原始快照/);
  stop();
});

test("only manually selected versions are sent, even as earlier messages add same-name files", async (t) => {
  const posts: unknown[] = [];
  const check: string[] = [];
  const waiting = new Set(["incoming"]);
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/archive")) {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ token });
    }
    const path = new URL(url, "http://localhost").searchParams.get("path")!;
    check.push(path);
    if (waiting.has(path)) return Response.json({ status: "pending" });
    return Response.json({ status: "saved", sha256, size: 7 });
  });
  const store = createTurnFiles(basePath, threadId);
  const paths = ["alpha/report.txt", "乙/report.txt", "log.txt"];
  const selection = new Map(paths.slice(0, 2).map((path) => [path, sha256]));
  const signal = new AbortController().signal;
  const first = store.archive("turn", new Set(paths));
  const stop = first.subscribe(noop);
  await flushed();
  assert.deepEqual(
    first.available(first.snapshot()).map((item) => item.path),
    paths,
  );
  for (const invalid of [
    new Map<string, string>(),
    new Map([...selection, ["unlisted", sha256]]),
    new Map([...selection, [paths[0], "a".repeat(64)]]),
  ])
    assert.equal(await first.download(first.snapshot(), signal, invalid), 409);
  assert.equal(posts.length, 0);
  const expanded = store.archive("turn", new Set(["third/report.txt", "incoming", ...paths]));
  const stopExpanded = expanded.subscribe(noop);
  await flushed();
  assert.equal(await first.download(expanded.snapshot(), signal, selection), 409);
  assert.equal(await expanded.download(expanded.snapshot(), signal), 409);
  assert.equal(
    await expanded.download(expanded.snapshot(), signal, selection),
    basePath + "/api/turn-files/archive/" + token,
  );
  assert.deepEqual(posts, [
    { threadId, turnId: "turn", files: paths.slice(0, 2).map((path) => ({ path, sha256 })) },
  ]);
  assert.deepEqual(check, [...paths, "third/report.txt", "incoming"]);
  stop();
  stopExpanded();
});

test("one selected file uses the original pinned link and stale metadata cannot substitute another version", async (t) => {
  let sha = sha256;
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url, "http://localhost").searchParams.get("path")!;
    reads.push(path);
    return Response.json({ status: "saved", sha256: sha });
  });
  const store = createTurnFiles(basePath, threadId);
  const archive = store.archive("one", new Set(["a/report.txt", "b/report.txt"]));
  const selection = new Map([["b/report.txt", sha256]]);
  const stop = archive.subscribe(noop);
  await flushed();
  const signal = new AbortController().signal;
  assert.equal(
    await archive.download(archive.snapshot(), signal, selection),
    store("one", "b/report.txt").url("download", sha256),
  );
  sha = "f".repeat(64);
  assert.equal(await archive.download(archive.snapshot(), signal, selection), 409);
  assert.equal(await archive.download(archive.snapshot(), signal, selection), 409);
  assert.deepEqual(reads, ["a/report.txt", "b/report.txt", "b/report.txt", "b/report.txt"]);
  assert.equal(archive.available(archive.snapshot())[1].state.sha256, sha);
  stop();
});

test("a selected file removed while a ZIP is prepared invalidates the ticket, unrelated removals do not", async (t) => {
  let reply!: (result: Response) => void;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/archive"))
      return new Promise<Response>((done) => {
        reply = done;
      });
    return Response.json(
      url.includes("/remove?") ? { status: "removed" } : { status: "saved", sha256 },
    );
  });
  const store = createTurnFiles(basePath, threadId);
  const archive = store.archive("one", new Set(["a", "b", "c"]));
  const stop = archive.subscribe(noop);
  await flushed();
  const signal = new AbortController().signal;
  const selection = new Map([
    ["a", sha256],
    ["b", sha256],
  ]);
  for (const path of ["c", "b"]) {
    const result = archive.download(archive.snapshot(), signal, selection);
    await store("one", path).remove(sha256);
    reply(Response.json({ token }));
    assert.equal(await result, path === "b" ? 409 : basePath + "/api/turn-files/archive/" + token);
  }
  assert.equal(await archive.download(archive.snapshot(), signal, selection), 409);
  stop();
});

test("only the selected paths are rechecked after a stale archive request", async (t) => {
  const checked: string[] = [];
  let stale = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/archive")) return Response.json({}, { status: 409 });
    const path = new URL(url, "http://localhost").searchParams.get("path")!;
    checked.push(path);
    return Response.json(
      stale && path === "b" ? { status: "removed" } : { status: "saved", sha256 },
    );
  });
  const store = createTurnFiles(basePath, threadId);
  const archive = store.archive("one", new Set(["draft", "a", "b"]));
  const stop = archive.subscribe(noop);
  await flushed();
  stale = true;
  checked.length = 0;
  const selection = new Map([
    ["a", sha256],
    ["b", sha256],
  ]);
  assert.equal(
    await archive.download(archive.snapshot(), new AbortController().signal, selection),
    409,
  );
  await flushed();
  assert.deepEqual(checked, ["a", "b"]);
  assert.equal(store("one", "b").snapshot().status, "removed");
  assert.deepEqual(
    archive.available(archive.snapshot()).map((item) => item.path),
    ["draft", "a"],
  );
  stop();
});
