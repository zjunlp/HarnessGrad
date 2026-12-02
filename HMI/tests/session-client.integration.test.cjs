// Optional test dependency: make jsdom available to Node (e.g. via NODE_PATH).
// HTTP requests use the normal Python handler with an in-memory wire. The
// native CLIs are deterministic protocol fixtures; domain MCP runs as a process.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const test = require("node:test");

let JSDOM;
try {
  require.resolve("jsdom");
  ({ JSDOM } = require("jsdom"));
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND" || !error.message.includes("Cannot find module 'jsdom'")) throw error;
}
const source = fs.readFileSync(path.join(__dirname, "../prototype/session-client.js"), "utf8");

function startBackend(provider) {
  const child = spawn("python3", ["-I", "-B", path.join(__dirname, "session_client_wire.py"), provider], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let serial = 0;
  const ready = new Promise((resolve, reject) => pending.set(0, { resolve, reject }));
  function fail(error) {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }
  child.on("error", fail);
  child.stdin.on("error", fail);
  const closed = new Promise(resolve => child.once("close", (code, signal) => {
    fail(new Error("Session fixture closed (" + (signal || code) + ")"));
    resolve();
  }));
  lines.on("line", line => {
    const message = JSON.parse(line);
    const id = message.id ?? 0;
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (message.code >= 400) {
      request.reject(Object.assign(new Error(message.data.error), { status: message.code }));
    } else request.resolve(message.context ?? message.data);
  });
  return {
    ready,
    transport(route, method = "GET", body) {
      const id = ++serial;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, method, path: route, body }) + "\n");
      });
    },
    async close() {
      child.stdin.end();
      await closed;
      lines.close();
    },
  };
}

async function until(check, label) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail("Timed out waiting for " + label);
    await delay(20);
  }
}

for (const provider of ["codex", "claude"]) {
  test(provider + " sessions preserve native thread and MCP from the browser", {
    skip: JSDOM ? false : "Optional jsdom is unavailable",
    timeout: 45_000,
  }, async t => {
    const fixture = startBackend(provider);
    t.after(() => fixture.close());
    const context = await fixture.ready;
    const dom = new JSDOM("<main></main><aside></aside>", {
      url: "http://127.0.0.1:8765/index.html",
      runScripts: "outside-only",
    });
    t.after(() => dom.window.close());
    const w = dom.window;
    Object.assign(w, { TextDecoder, TextEncoder, structuredClone });
    w.eval(source);
    const doc = w.document;
    const find = selector => doc.querySelector(selector);
    const client = w.SessionClient.mount({
      panel: find("main"), history: find("aside"), domain: "ocean",
      getContext: () => context, transport: fixture.transport,
    });
    await client.ready;
    const last = () => Array.from(doc.querySelectorAll(".sc-turn")).at(-1);
    function send(text) {
      const input = find("textarea");
      input.value = text;
      input.dispatchEvent(new w.Event("input"));
      find(".sc-send").click();
    }
    async function settled(count) {
      await until(() => doc.querySelectorAll(".sc-turn").length === count && !client.getState().activeTurn, "turn " + count);
    }

    assert.equal(client.getState().runtime.provider, provider);
    const [sessionId, repeated] = await Promise.all([client.ensureSessionId(), client.ensureSessionId()]);
    assert.ok(sessionId);
    assert.equal(sessionId, repeated);
    send("first");
    await settled(1);
    assert.match(last().querySelector(".sc-markdown").textContent, /首次答复/);
    // The native fixture checks the MCP response contains evidence A@10:SA.
    assert.match(last().querySelector(".sc-tools").textContent, /ocean_sample/);
    send("second");
    await settled(2);
    assert.equal(client.getState().id, sessionId);
    assert.match(last().querySelector(".sc-markdown").textContent, /续聊 first/);
    const restored = await fixture.transport("/api/sessions/" + sessionId);
    assert.deepEqual(restored.turns.map(turn => turn.request), ["first", "second"]);
    assert.deepEqual(restored.turns[0].context, context);

    send("question");
    await until(() => last().querySelector(".sc-question-option"), "native input card");
    last().querySelector(".sc-question-option input").click();
    last().querySelector(".sc-answer").click();
    await settled(3);
    assert.match(last().querySelector(".sc-markdown").textContent, /A/);
    assert.match(last().querySelector(".sc-plan li").textContent, /分析 A/);
    assert.match(last().querySelector(".sc-tool-output pre").textContent, /result/);
    if (provider === "codex") assert.match(last().querySelector(".sc-tool-diff pre").textContent, /observed/);

    send("approve");
    await until(() => last().querySelector(".sc-allow"), "native approval");
    last().querySelector(".sc-allow").click();
    await settled(4);
    assert.equal(last().dataset.status, "completed");
    assert.match(last().querySelector(".sc-markdown").textContent, /accept|allow/);

    send("wait");
    await until(() => doc.querySelectorAll(".sc-turn").length === 5 && !find(".sc-stop").hidden, "running turn");
    find(".sc-stop").click();
    await settled(5);
    assert.equal(last().dataset.status, "cancelled");

    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOM0OJnYGBgYmBgYGBgAAAHPwCVj5pbJgAAAABJRU5ErkJggg==", "base64");
    const firstImage = new w.File([png], "剖面.png", { type: "image/png" });
    const secondImage = new w.File([png], "对照.png", { type: "image/png" });
    const pasted = new w.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasted, "clipboardData", { value: { files: [firstImage, secondImage] } });
    find("textarea").dispatchEvent(pasted);
    await until(() => doc.querySelectorAll(".sc-attachments img").length === 2, "pasted screenshots");
    send("compare images");
    await settled(6);
    assert.match(last().querySelector(".sc-markdown").textContent, /收到 2 张原生图片/);
    const snapshot = await fixture.transport("/api/sessions/" + sessionId);
    const received = snapshot.turns[5].attachments;
    assert.equal(received[0].name, "剖面.png");
    assert.equal(received[1].media_type, "image/png");
    assert.ok(!JSON.stringify(snapshot).includes(png.toString("base64")));
    for (const attachment of received) {
      const archived = await fixture.transport(attachment.url);
      assert.deepEqual(Buffer.from(archived.base64, "base64"), png);
    }
  });
}
