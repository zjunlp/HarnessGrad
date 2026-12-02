// Run with a local jsdom installation on NODE_PATH.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const test = require("node:test");
const {setTimeout: delay} = require("node:timers/promises");
let JSDOM;
try { ({JSDOM} = require("jsdom")); } catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }
const source = fs.readFileSync(path.join(__dirname, "../prototype/terminal-panel.js"), "utf8");
const key = "a".repeat(43);

async function until(check) {
  const end = Date.now() + 2000;
  while (!check()) { assert(Date.now() < end, "timed out waiting for terminal"); await delay(5); }
}

test("user terminal authenticates, starts explicitly, preserves scrollback, quotes only on request", {skip:!JSDOM}, async t => {
  const dom = new JSDOM("<main></main>", {url:"http://127.0.0.1:8000/?session=a#terminal="+key,runScripts:"outside-only"});
  const w = dom.window;
  t.after(() => w.close());
  let received = "", inserted = "", active = false, submittedId;
  const calls = [];
  w.fetch = async (route, options) => {
    if (route === "/api/runtime") return {json:async()=>({terminal:true})};
    const action = route.split("/").pop();
    const data = JSON.parse(options.body);
    calls.push(action);
    assert.equal(data.session, "a");
    assert.equal(options.headers["X-Harness-Terminal"], action === "connect" ? key : "scoped");
    let result = {id:"shell",running:active};
    if (action === "connect") result = {token:"scoped",shell:null};
    if (action === "open") { active = true; received = "$ "; result.running = true; }
    if (action === "input") {
      assert.equal(data.text,"pwd");
      assert.match(data.request_id, /^[0-9a-f-]{36}$/); submittedId = data.request_id;
      received += "pwd\r\n/work\r\n$ ";
    }
    if (action === "read") {
      await delay(15);
      if (options.signal?.aborted) throw new Error("aborted");
      result = {id:"shell",running:active,offset:received.length,text:received.slice(data.offset),truncated:false};
    }
    if (action === "exit") { active=false; result.running=false; }
    return {ok:true,status:200,json:async()=>result};
  };
  w.eval(source);
  assert.equal(w.location.hash, "");
  assert.equal(w.location.search, "?session=a");
  const main = w.document.querySelector("main");
  const view = w.TerminalPanel.mount({panel:main,getSessionId:()=>"a",insertText:text=>{inserted=text;}});
  t.after(() => view.dispose());
  const button = label => [...main.querySelectorAll("button")].find(b=>b.textContent===label);
  view.open();
  await until(()=>calls.includes("connect") && !button("启动 Bash").hidden);
  assert(!calls.includes("open"));
  button("启动 Bash").click();
  await until(()=>main.querySelector(".ht-output").textContent==="$ ");
  main.querySelector(".ht-input").value = "pwd";
  main.querySelector(".ht-form").dispatchEvent(new w.Event("submit",{bubbles:true,cancelable:true}));
  await until(()=>main.querySelector(".ht-output").textContent.includes("/work\n"));
  assert(submittedId);
  assert.equal(inserted,"");
  button("引用输出到对话").click();
  assert(inserted.includes("/work"));
  view.hide();
  const count = calls.length; await delay(50); assert.equal(calls.length,count);
  view.open(); button("中断").click();
  await until(()=>calls.includes("interrupt") && !button("结束终端").disabled);
  button("结束终端").click();
  await until(()=>calls.includes("exit") && main.querySelector(".ht-state").textContent==="已退出");
});
