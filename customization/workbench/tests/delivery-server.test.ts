import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { deliveryConfig } from "../server/delivery.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const delivery = {
  sha256: "9".repeat(64),
  harnessVersion: "0.178.0",
  components: ["example"],
  model: "locked-test",
};
const evaluation = {
  version: 2,
  reuse: "trial",
  replacement: "split",
  passed: 4,
  failed: 2,
  unverified: 3,
  missing: 0,
  ready: 3,
  reviewed: 1,
  hold: 2,
  open: 3,
  repeats: 6,
  original: 0,
};
const detailed = {
  ...evaluation,
  original: 5,
  originalReuse: "use",
  repeatFailed: 2,
  repeatUnverified: 3,
  repeatMissing: 1,
  originalFailed: 3,
  originalUnverified: 0,
  originalMissing: 2,
};

// A real child process, but no Codex, provider, or personal files are needed.
const fake = `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";
const cwd = "/work";
const legacy = {id:"legacy", cwd: process.cwd(), preview:'Old textAttached file "orders.json": data'};
const home = process.env.CODEX_HOME;
if (process.argv.slice(2).join(" ") !== "app-server --stdio" ||
    Object.keys(process.env).some(key => /^(CODEX_WEB_|HG_WORKBENCH_)/.test(key)))
  process.exit(1);
const send = message => console.log(JSON.stringify(message));
for await (const line of readline.createInterface({ input: process.stdin })) {
  fs.appendFileSync(home + "/rpc", line + "\\n");
  const { id, method, params } = JSON.parse(line);
  if (!method || method === "initialized") continue;
  const reply = result => send({ id, result });
  if (method === "initialize") {
    if (process.env.FAIL === "startup") process.exit(2);
    reply({ userAgent: "test", codexHome: process.env.FAIL === "home" ? "/" : "/codex-home" });
  } else if (method === "thread/list") {
    if (process.env.FAIL === "crash") process.exit(3);
    if (process.env.FAIL === "exit") process.exit(0);
    if (process.env.FAIL === "pipe") { fs.closeSync(1); continue; }
    reply({ data: [{id:"saved",cwd}, legacy, {id:"foreign",cwd:home}] });
    send({ method:"item/agentMessage/delta", params:{threadId:"foreign",delta:"secret"} });
  } else if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
    const id = method === "thread/start" ? "new" : method === "thread/fork" ? "branch" : params.threadId;
    reply({ thread: { id, cwd }, model: params.model });
  } else if (method === "turn/start") {
    send({ id: 123, method:"item/commandExecution/requestApproval",params:{threadId:params.threadId} });
    fs.writeFileSync("report.txt","finished");
    fs.mkdirSync("报告", {recursive:true});
    fs.writeFileSync("报告/report.txt",Buffer.from([0,255,1]));
    reply({ turn:{id:"turn",status:"completed",items:[
      {type:"agentMessage",text:"[report](/work/report.txt)"},
      {type:"agentMessage",text:"[copy](/work/报告/report.txt) [missing](missing.txt)"}
    ]} });
  } else if (method === "thread/read") reply({ thread: params.threadId === "legacy" ? legacy : { id: params.threadId, cwd } });
  else if (method === "thread/items/list") reply({data:[]});
  else send({ id, error:{code:-32601,message:"unknown method"} });
}
`;

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "delivery-server-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, "project");
  const home = path.join(dir, "isolated");
  const bin = path.join(dir, "fake.mjs");
  const prefix = "/" + randomBytes(32).toString("base64url");
  await fs.mkdir(project);
  await fs.mkdir(path.join(home, "web-ui"), { recursive: true });
  await fs.writeFile(path.join(home, "web-ui/settings.json"), '{"permission":"full"}');
  await fs.writeFile(bin, fake, { mode: 0o700 });
  const env = {
    HOME: dir,
    TMPDIR: dir,
    CODEX_HOME: home,
    CODEX_WEB_PORT: "0",
    CODEX_WEB_BASE_PATH: prefix + "/",
    CODEX_WEB_DEFAULT_WORKSPACE: project,
    HG_WORKBENCH_CODEX_BIN: bin,
    HG_WORKBENCH_DELIVERY: JSON.stringify({ ...delivery, private: "omit" }),
  };
  return { dir, project, home, prefix, bin, env };
}

test("delivery startup rejects invalid metadata, host and paths without falling back", async (t) => {
  const { dir, home, project, env } = await fixture(t);
  await fs.symlink(project, path.join(dir, "link"));
  const saved = process.env;
  t.after(() => {
    process.env = saved;
  });
  process.env = {};
  assert.equal(deliveryConfig(), undefined);
  process.env = env;
  assert.deepEqual(deliveryConfig()?.delivery, delivery);
  process.env.HG_WORKBENCH_DELIVERY = JSON.stringify({
    ...delivery,
    runRef: "1a2b3c4",
    private: "omit",
  });
  assert.deepEqual(deliveryConfig()?.delivery, { ...delivery, runRef: "1a2b3c4" });
  for (const bad of [
    { HG_WORKBENCH_DELIVERY: "" },
    { HG_WORKBENCH_DELIVERY: JSON.stringify({ ...delivery, runRef: "private title" }) },
    { HG_WORKBENCH_DELIVERY: JSON.stringify({ ...delivery, sha256: "short" }) },
    { HG_WORKBENCH_DELIVERY: JSON.stringify({ ...delivery, model: "" }) },
    { HG_WORKBENCH_DELIVERY: JSON.stringify({ ...delivery, components: [42] }) },
    { CODEX_WEB_HOST: "0.0.0.0" },
    { CODEX_WEB_BASE_PATH: "/" },
    { CODEX_WEB_DEFAULT_WORKSPACE: "project" },
    { CODEX_WEB_DEFAULT_WORKSPACE: path.join(dir, "missing") },
    { CODEX_WEB_DEFAULT_WORKSPACE: path.join(dir, "link") },
    { CODEX_WEB_DEFAULT_WORKSPACE: home },
    { CODEX_HOME: dir },
    { CODEX_HOME: "" },
    { HG_WORKBENCH_CODEX_BIN: "codex" },
    { HG_WORKBENCH_CODEX_BIN: path.join(home, "web-ui/settings.json") },
  ]) {
    process.env = { ...env, ...bad };
    assert.throws(() => deliveryConfig(), Object.keys(bad)[0]);
  }
});

test("delivery validates the entire optional evaluation before exposing its public fields", async (t) => {
  const { env } = await fixture(t);
  const saved = process.env;
  t.after(() => {
    process.env = saved;
  });
  function parse(value: unknown) {
    process.env = {
      ...env,
      HG_WORKBENCH_DELIVERY: JSON.stringify({ ...delivery, evaluation: value }),
    };
    return deliveryConfig()?.delivery;
  }
  for (const valid of [
    evaluation,
    detailed,
    { ...detailed, historical: "changed" },
    { ...evaluation, historical: "unknown" },
    { ...evaluation, original: 1, originalReuse: "trial", originalMissing: 1 },
    { ...evaluation, original: 2, originalReuse: "avoid", repeatFailed: 1 },
    { ...evaluation, reviewedPairs: 1 },
    { ...evaluation, ready: 4, reviewed: 3, open: 0, reuse: "undecided", replacement: "undecided" },
  ])
    assert.deepEqual(parse({ ...valid, notes: "hidden", evidence: ["private"] }), {
      ...delivery,
      evaluation: valid,
    });
  for (const invalid of [
    null,
    true,
    "trial",
    [],
    {},
    ...Object.keys(evaluation).map((key) => ({ ...evaluation, [key]: undefined })),
  ])
    assert.throws(() => parse(invalid), /Invalid HG_WORKBENCH_DELIVERY/);
  for (const key of [
    "version",
    "passed",
    "failed",
    "unverified",
    "missing",
    "ready",
    "reviewed",
    "hold",
    "open",
    "repeats",
    "original",
    "reviewedPairs",
    "repeatFailed",
    "repeatUnverified",
    "repeatMissing",
    "originalFailed",
    "originalUnverified",
    "originalMissing",
  ])
    for (const value of [null, false, "1", -1, 0.5, Number.MAX_SAFE_INTEGER + 1])
      assert.throws(() => parse({ ...evaluation, [key]: value }), /Invalid HG_WORKBENCH_DELIVERY/);
  for (const invalid of [
    { version: 0 },
    { reviewedPairs: 0 },
    { replacement: "undecided", reviewedPairs: 1 },
    { reviewed: 4, open: 0 },
    { ready: 5, open: 1 },
    { hold: 3 },
    { open: 2 },
    { passed: Number.MAX_SAFE_INTEGER, ready: Number.MAX_SAFE_INTEGER, open: 3 },
    { reuse: "adopt" },
    { reuse: ["use"] },
    { replacement: "avoid" },
    { replacement: "__proto__" },
    { originalReuse: "undecided" },
    { originalReuse: ["trial"] },
    { originalReuse: null },
    { repeatFailed: 4, repeatUnverified: 2, repeatMissing: 1 },
    { originalMissing: 1 },
    { original: 2, originalFailed: 1, originalUnverified: 2 },
    { repeats: Number.MAX_SAFE_INTEGER, repeatFailed: Number.MAX_SAFE_INTEGER, repeatMissing: 1 },
  ])
    assert.throws(() => parse({ ...evaluation, ...invalid }), /Invalid HG_WORKBENCH_DELIVERY/);
});

async function launch(t: TestContext, fail = "", assessment?: object) {
  const fixtureInfo = await fixture(t);
  if (assessment)
    fixtureInfo.env.HG_WORKBENCH_DELIVERY = JSON.stringify({ ...delivery, evaluation: assessment });
  const child = fork(path.join(root, "server/index.ts"), [], {
    cwd: root,
    execArgv: ["--import", "tsx"],
    env: { ...fixtureInfo.env, FAIL: fail },
    silent: true,
  });
  const closed = once(child, "exit");
  let logs = "";
  for (const stream of [child.stdout!, child.stderr!])
    stream.on("data", (chunk) => (logs += chunk));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    assert.ok(!logs.includes(fixtureInfo.prefix), "the private path appeared in logs");
  });
  const [event] = await once(child, "message", { signal: AbortSignal.timeout(10000) });
  return { ...fixtureInfo, event, child, closed };
}

test("bootstrap shares only the version counts and recommendations with the browser", async (t) => {
  const publicFields = { ...detailed, reviewedPairs: 2 };
  const { event, prefix } = await launch(t, "", { ...publicFields, notes: "private-review" });
  assert.equal(event.type, "ready");
  const response = await fetch(`http://127.0.0.1:${event.port}${prefix}/api/bootstrap`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.meta.delivery, { ...delivery, evaluation: publicFields });
  assert.doesNotMatch(JSON.stringify(data), /private-review/);
});

for (const failure of ["home", "startup"]) {
  test("delivery fails before ready on app-server " + failure + " failure", async (t) => {
    const { event, closed } = await launch(t, failure);
    assert.equal(event.type, "error");
    assert.deepEqual(await closed, [1, null]);
  });
}

for (const failure of ["crash", "exit", "pipe"]) {
  test("delivery retires its URL after app-server " + failure, { timeout: 15000 }, async (t) => {
    const { event, closed, prefix } = await launch(t, failure);
    assert.equal(event.type, "ready");
    const url = "http://127.0.0.1:" + event.port + prefix;
    // Keep an event stream open while the next RPC triggers loss of the child.
    const stream = await fetch(url + "/api/events/stream");
    assert.equal(stream.status, 200);
    await fetch(url + "/api/bootstrap").catch(() => {});
    assert.deepEqual(await closed, [1, null]);
    await stream.body?.cancel().catch(() => {});
  });
}

test("SIGTERM closes the workbench without reporting a Codex failure", async (t) => {
  const { child, event, closed } = await launch(t);
  assert.equal(event.type, "ready");
  child.kill("SIGTERM");
  assert.deepEqual(await closed, [0, null]);
});

test("locked delivery isolates HTTP, session and RPC access", { timeout: 20000 }, async (t) => {
  const { event, child, closed, prefix, home, project } = await launch(t);
  assert.equal(event.type, "ready");
  assert.ok(event.port > 0);
  const origin = "http://127.0.0.1:" + event.port;
  const url = origin + prefix;
  const post = (data: object, headers: Record<string, string> = {}) =>
    fetch(url + "/api/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(data),
    });
  const action = async (type: string, fields: object = {}) => {
    const response = await post({ type, ...fields }, { Origin: origin });
    assert.equal(response.status, 200);
    return (await response.json()).messages[0];
  };
  const rpc = async () =>
    (await fs.readFile(path.join(home, "rpc"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

  const response = await fetch(url + "/api/bootstrap");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const csp = response.headers.get("content-security-policy") || "";
  assert.match(csp, /frame-ancestors 'none'/);
  const theme = (await fs.readFile(path.join(root, "index.html"), "utf8")).match(
    /<script>([\s\S]*?)<\/script>/,
  );
  assert.ok(theme);
  assert.ok(csp.includes("sha256-" + createHash("sha256").update(theme[1]).digest("base64")));
  const { ready, meta, models, threads, settings } = await response.json();
  assert.equal(ready, true);
  assert.deepEqual(meta.delivery, delivery);
  assert.deepEqual(
    models.map((m: any) => m.model),
    [delivery.model],
  );
  assert.equal(meta.workspace, project);
  assert.equal(meta.workspaceBase, project);
  assert.equal(meta.workspaceStart, project);
  assert.equal(settings.permission, "ask");
  assert.deepEqual(
    threads.map((v: any) => v.id),
    ["saved", "legacy"],
  );
  assert.doesNotMatch(await (await fetch(url + "/api/events")).text(), /secret|foreign/);

  await t.test(
    "untrusted hosts, origins, launch parameters and side routes are blocked",
    async () => {
      assert.equal((await fetch(origin + "/api/bootstrap")).status, 404);
      const [wrongHost] = await once(
        http.get(url + "/api/bootstrap", { headers: { Host: "untrusted.test" } }),
        "response",
      );
      assert.equal(wrongHost.statusCode, 403);
      wrongHost.resume();
      assert.equal((await post({})).status, 403);
      assert.equal((await post({}, { Origin: "https://untrusted.test" })).status, 403);
      assert.equal((await post({}, { Origin: origin, "Sec-Fetch-Site": "same-site" })).status, 403);
      for (const endpoint of [
        "/?demo=plan",
        "/workbench-frame/foo",
        "/api/workbench/coastal/stations",
        "/api/generated-images/raw",
      ])
        assert.equal((await fetch(url + endpoint)).status, 404);
      assert.deepEqual((await (await fetch(url + "/api/workbench/plugins")).json()).plugins, []);
    },
  );

  await t.test("only the launcher can start, stop or restart the runtime", async () => {
    const pid = (await (await fetch(url + "/api/runtime")).json()).pid;
    assert.ok(pid);
    for (const type of ["runtime.start", "runtime.stop", "runtime.restart"])
      assert.equal((await action(type)).type, "error");
    const runtime = await (await fetch(url + "/api/runtime")).json();
    assert.equal(runtime.status, "ready");
    assert.equal(runtime.pid, pid);
  });

  await t.test("no workspace switch or forged thread ID reaches Codex", async () => {
    assert.ok((await action("workspace.list", { path: "/" })).error);
    for (const type of ["workspace.resolve", "workspace.select", "settings.update"])
      assert.equal((await action(type, { permission: "full", path: "/" })).type, "error");
    assert.equal((await action("workspace.reset")).workspace, project);
    for (const type of [
      "thread.resume",
      "thread.history",
      "thread.fork",
      "thread.delete",
      "turn.status",
      "thread.archive",
    ])
      assert.equal((await action(type, { threadId: "foreign", turnId: "turn" })).type, "error");
    const log = await rpc();
    assert.ok(!log.some((v) => v.params?.threadId === "foreign"));
    assert.deepEqual(log.find((v) => v.method === "thread/list").params.cwd, ["/work", project]);
    assert.deepEqual(
      log.slice(0, 2).map((v) => v.method),
      ["initialize", "initialized"],
    );
  });

  await t.test(
    "old host-path threads remain readable without resuming or modifying them",
    async () => {
      const fields = { threadId: "legacy", turnId: "old", text: "unsent", name: "mutated" };
      assert.equal(threads[1].deliveryReadOnly, true);
      assert.equal(threads[1].preview, "Old text");
      const active = await action("thread.resume", fields);
      assert.equal(active.thread.deliveryReadOnly, true);
      for (const type of [
        "turn.send",
        "thread.fork",
        "thread.archive",
        "thread.delete",
        "fs.create",
      ]) {
        const failure = await action(type, fields);
        assert.match(failure.error || failure.message, /仅供查看/);
      }
      assert.equal((await action("fs.list", fields)).type, "fs.entries");
      const log = await rpc();
      for (const entry of log.filter((v) => v.params?.threadId === fields.threadId))
        assert.ok(["thread/read", "thread/items/list", "thread/turns/list"].includes(entry.method));
    },
  );

  await t.test("project files work and local machine downloads stay closed", async () => {
    const scope = { workspaceToken: meta.workspaceToken };
    assert.equal((await action("fs.create", { ...scope, name: "note.txt" })).file.path, "note.txt");
    assert.ok((await action("fs.create", { ...scope, name: "AGENTS.md" })).error);
    assert.ok((await action("fs.list", { threadId: "foreign", scope: "thread" })).error);
    const upload = await fetch(url + "/api/files/upload", {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/octet-stream",
        "X-Codex-Upload": new URLSearchParams({ ...scope, name: ".env" }).toString(),
      },
      body: "secret",
    });
    assert.equal(upload.status, 400);
    assert.equal((await action("thread.resume", { threadId: "saved" })).type, "thread.active");
    for (const path of ["raw", "download"]) {
      const local = new URLSearchParams({ scope: "local", threadId: "saved", path: home + "/rpc" });
      assert.equal((await fetch(url + "/api/files/" + path + "?" + local)).status, 404);
      assert.equal(
        (await fetch(url + "/api/files/" + path + "?path=note.txt&threadId=saved")).status,
        200,
      );
    }
  });

  await t.test("browser selections cannot change the fixed model or sandbox", async () => {
    const fields = { model: "untrusted", effort: "max", permission: "full", cwd: home };
    const active = await action("thread.create", {
      workspaceToken: meta.workspaceToken,
      ...fields,
    });
    assert.equal(active.thread.id, "new");
    const threadId = active.thread.id;
    assert.equal(
      (await action("thread.fork", { threadId, turnId: "turn", ...fields })).type,
      "thread.active",
    );
    assert.equal(
      (await action("turn.send", { threadId, text: "test", ...fields })).type,
      "turn.queued",
    );
    for (let tries = 0; tries < 100 && !(await rpc()).some((v) => v.id === 123); tries++)
      await delay(20);
    const log = await rpc();
    assert.equal(log.find((v) => v.id === 123).result.decision, "decline");
    for (const method of ["thread/start", "thread/resume", "thread/fork", "turn/start"]) {
      const params = log.find((v) => v.method === method).params;
      assert.equal(params.model, delivery.model);
      assert.equal(params.approvalPolicy, "never");
      if (method === "turn/start") {
        assert.equal(params.collaborationMode.settings.model, delivery.model);
        assert.equal(params.effort, null);
        assert.deepEqual(params.sandboxPolicy, {
          type: "workspaceWrite",
          writableRoots: ["/work"],
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        });
      } else {
        assert.equal(params.cwd, "/work");
        assert.deepEqual(params.runtimeWorkspaceRoots, ["/work"]);
        assert.equal(params.sandbox, "workspace-write");
      }
    }
  });
  await t.test(
    "historical downloads bind the thread, turn, path and digest and never fall back to a live file",
    async () => {
      const base = url + "/api/turn-files";
      const query = new URLSearchParams({ threadId: "new", turnId: "turn", path: "report.txt" });
      const checksum = createHash("sha256").update("finished").digest("hex");
      const info = async () => (await fetch(base + "?" + query)).json();
      for (let i = 0; i < 100 && (await info()).status !== "saved"; i++) await delay(20);
      assert.deepEqual(await info(), { status: "saved", size: 8, sha256: checksum });
      await fs.writeFile(path.join(project, "report.txt"), "partial");
      const download = async (q: URLSearchParams) => fetch(base + "/download?" + q);
      assert.equal((await download(query)).status, 404);
      query.set("sha256", checksum);
      const original = await download(query);
      assert.equal(original.headers.get("cache-control"), "private, no-store");
      assert.equal(await original.text(), "finished");
      const endpoint = base + "/archive";
      const first = { path: "report.txt", sha256: checksum };
      const second = {
        path: "报告/report.txt",
        sha256: createHash("sha256")
          .update(Buffer.from([0, 255, 1]))
          .digest("hex"),
      };
      const request = { threadId: "new", turnId: "turn", files: [first, second, first] };
      const post = (body: unknown = request, source = origin, type = "application/json") =>
        fetch(endpoint, {
          method: "POST",
          headers: { Origin: source, "Content-Type": type },
          body: JSON.stringify(body),
        });
      await fs.rm(path.join(project, "报告/report.txt"));
      await fs.writeFile(path.join(project, "missing.txt"), "finished");
      assert.equal((await fetch(endpoint)).status, 405);
      assert.equal((await post(request, "http://other.invalid")).status, 403);
      assert.equal((await post(request, origin, "text/plain")).status, 415);
      // The manifest uses the ordinary action parser and its existing body
      // limit. A long, syntactically invalid list still reaches validation.
      assert.equal((await post("x".repeat(1024 * 1024))).status, 400);
      const prepare = async () => {
        const response = await post();
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const { token } = await response.json();
        assert.match(token, /^[A-Za-z0-9_-]{43}$/);
        return endpoint + "/" + token;
      };
      const unused = await prepare();
      const ready = await prepare();
      assert.notEqual(ready, unused);
      assert.equal((await fetch(unused)).status, 404);
      assert.equal((await fetch(ready + "?threadId=saved")).status, 404);
      assert.equal(
        (await fetch(ready, { headers: { Origin: "http://other.invalid" } })).status,
        403,
      );
      const bundle = await fetch(ready);
      assert.equal(bundle.status, 200);
      assert.equal(bundle.headers.get("content-type"), "application/zip");
      assert.equal(bundle.headers.get("cache-control"), "private, no-store");
      assert.match(bundle.headers.get("content-disposition")!, /^attachment; .*turn-turn\.zip$/);
      const bytes = Buffer.from(await bundle.arrayBuffer());
      assert.equal(bytes.length, Number(bundle.headers.get("content-length")));
      const members: string[] = [];
      const files = unzipSync(bytes, {
        filter: (entry) => {
          members.push(entry.name);
          return true;
        },
      });
      assert.deepEqual(members, ["report.txt", "报告/report.txt"]);
      assert.equal(Buffer.from(files["report.txt"]).toString(), "finished");
      assert.deepEqual([...files["报告/report.txt"]], [0, 255, 1]);
      assert.equal((await fetch(ready)).status, 404);
      for (const forged of [
        { threadId: "saved" },
        { turnId: "wrong" },
        { files: [first, { ...second, sha256: checksum }] },
        { files: [first, { ...first, path: "missing.txt" }] },
        { files: [first, second, { ...first, sha256: second.sha256 }] },
      ]) {
        const rejected = await post({ ...request, ...forged });
        assert.equal(rejected.status, 409);
        assert.equal(rejected.headers.has("content-disposition"), false);
        assert.deepEqual(await rejected.json(), { error: "Archive unavailable" });
      }
      for (const [key, value] of Object.entries({
        threadId: "saved",
        turnId: "wrong",
        path: "../report.txt",
        sha256: "0".repeat(64),
      })) {
        const forged = new URLSearchParams(query);
        forged.set(key, value);
        assert.equal((await download(forged)).status, 404);
      }
      const stale = await prepare();
      const remove = base + "/remove?" + query;
      assert.equal((await fetch(remove)).status, 403);
      assert.equal((await fetch(remove, { method: "POST" })).status, 403);
      const response = await fetch(remove, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.deepEqual(await response.json(), { status: "removed" });
      const unavailable = await fetch(stale);
      assert.equal(unavailable.status, 404);
      assert.equal(unavailable.headers.has("content-disposition"), false);
      assert.doesNotMatch(await unavailable.text(), /report\.txt/);
      assert.equal((await post()).status, 409);
      assert.equal((await download(query)).status, 404);
      assert.equal(await fs.readFile(path.join(project, "report.txt"), "utf8"), "partial");
    },
  );
  child.disconnect();
  assert.deepEqual(await closed, [0, null]);
});
