import RFB from "@novnc/novnc";
import { connectHost } from "./host.js";
import "./styles.css";

const byId = (id) => document.getElementById(id);
const desktop = byId("desktop");
const file = byId("file");
const download = byId("download");
const confirmation = byId("confirmation");
let rfb;
let connecting = false;
let online = false;
let draft = false;
let agent = false;
let busy = false;
let current;
let approval;

function message(text, error = false) {
  byId("notice").textContent = text;
  byId("notice").dataset.error = String(error);
}

function controls() {
  byId("open").disabled = !online || busy || !!approval;
  byId("save").disabled = !online || busy || !!approval;
  byId("ask").disabled = !online || !agent || !draft || busy || !!approval;
  byId("deny").disabled = busy;
  byId("approve").disabled = busy;
  byId("agent-status").textContent = agent ? "Agent 工具已连接" : "Agent 工具连接中";
}

const runtime = (operation, args, upload) =>
  host.request({ kind: "blender", operation, arguments: args, file: upload });

function displayScene(state) {
  byId("engine").textContent = `Blender ${state.version}`;
  const target = state.selected.length ? state.selected.join("、") : "未选中对象";
  byId("selection").textContent =
    `${state.scene} · ${state.objectCount} 个对象 · ${target}${state.dirty ? " · 未保存" : ""}`;
}

function syncScene() {
  if (!online || busy || approval) return;
  void runtime("status")
    .then(displayScene)
    .catch(() => {});
}

function updateConnection(connected, error) {
  online = connected;
  document.body.dataset.connected = String(online);
  byId("connect-card").hidden = connected;
  byId("connect-status").textContent = error || "正在启动原版 Blender…";
  byId("reconnect").hidden = connected || !error;
  host.send({ kind: "tools-ready", available: connected });
  if (!connected) {
    agent = false;
    if (current) finish(false, "Blender 桌面已断开，执行结果未确认。");
  }
  controls();
}

async function connectDesktop() {
  if (connecting || online) return;
  connecting = true;
  updateConnection(false);
  try {
    const { view } = await runtime("start");
    desktop.replaceChildren();
    const client = new RFB(desktop, view, { shared: true });
    rfb = client;
    client.scaleViewport = true;
    client.background = "#17191c";
    client.qualityLevel = 7;
    client.compressionLevel = 4;
    client.addEventListener("connect", () => {
      if (rfb !== client) return;
      connecting = false;
      updateConnection(true);
      syncScene();
    });
    client.addEventListener("disconnect", () => {
      if (rfb !== client) return;
      rfb = undefined;
      connecting = false;
      updateConnection(false, "Blender 桌面已断开。");
    });
  } catch (error) {
    connecting = false;
    updateConnection(false, error.message);
  }
}

function finish(ok, value) {
  const call = current;
  current = undefined;
  approval = undefined;
  confirmation.hidden = true;
  controls();
  if (call) host.send({ kind: "tool-result", id: call.id, reply: { ok, value } });
}

function requestApproval({ title, target, parameters, action, expiresAt, button }) {
  approval = { action, expiresAt };
  byId("confirm-title").textContent = title;
  byId("confirm-target").textContent = target;
  const pre = byId("confirm-arguments");
  pre.hidden = !parameters || !Object.keys(parameters).length;
  pre.textContent = pre.hidden
    ? ""
    : Object.entries(parameters)
        .map(([name, value]) => `${name}  ${JSON.stringify(value)}`)
        .join("\n");
  byId("approve").textContent = button;
  confirmation.hidden = false;
  controls();
}

async function save(expectedRevision) {
  const saved = await runtime("save", expectedRevision ? { expectedRevision } : {});
  download.href = saved.download;
  download.hidden = false;
  message("已保存 .blend。");
  return { outcome: "saved", filename: saved.filename };
}

async function onCall(job) {
  if (!online || busy || current || approval) {
    host.send({
      kind: "tool-result",
      id: job.id,
      reply: { ok: false, value: "Blender 正在处理另一项操作或尚未连接。" },
    });
    return;
  }
  current = job;
  try {
    if (Date.now() >= job.expiresAt) throw new Error("请求已超时。");
    if (job.tool === "blender_inspect_scene" || job.tool === "blender_list_commands") {
      const reading = job.tool === "blender_inspect_scene";
      const value = await runtime(reading ? "inspect" : "catalog", job.args);
      if (current !== job) return;
      if (reading) displayScene(value);
      finish(true, value);
      return;
    }
    if (job.tool === "blender_run_command") {
      const apply = async () => {
        const result = await runtime("apply", job.args);
        displayScene(result);
        message("已执行 Blender 命令。");
        return result;
      };
      if (job.approvalRequired === false) return await run(apply);
      const plan = await runtime("preview", job.args);
      if (current !== job) return;
      requestApproval({
        title: plan.label,
        target: `${plan.scene} · ${plan.selected.length ? plan.selected.join("、") : "当前场景"} · ${plan.mode}`,
        parameters: plan.arguments,
        expiresAt: job.expiresAt,
        button: "确认执行",
        action: apply,
      });
      return;
    }
    if (job.tool === "blender_save_project") {
      const saveProject = () => save(job.args.expectedRevision);
      if (job.approvalRequired === false) return await run(saveProject);
      const state = await runtime("status");
      if (current !== job) return;
      if (job.args.expectedRevision !== state.revision) throw new Error("场景已变化，请重新读取。");
      requestApproval({
        title: "保存 Blender 项目",
        target: `${state.scene} · project.blend`,
        expiresAt: job.expiresAt,
        button: "确认保存",
        action: saveProject,
      });
      return;
    }
    throw new Error("未注册的 Blender 工具。");
  } catch (error) {
    if (current === job) finish(false, error.message);
    message(error.message, true);
  }
}

const host = connectHost({
  connected: () => void connectDesktop(),
  context(data) {
    document.documentElement.dataset.theme = data.theme === "light" ? "light" : "dark";
    draft = data.draftAvailable === true;
    controls();
  },
  "tool-connection"(data) {
    agent = data.connected === true;
    controls();
  },
  "tool-call": onCall,
  "tool-cancel"(data) {
    if (current?.id !== data.id) return;
    current = undefined;
    approval = undefined;
    confirmation.hidden = true;
    message("此次工具请求已结束。");
    controls();
  },
});

async function run(action) {
  if (busy) return;
  busy = true;
  controls();
  const call = current;
  try {
    const result = await action();
    if (current !== call) return;
    finish(true, result);
  } catch (error) {
    if (current !== call) return;
    finish(false, error.message);
    message(error.message, true);
  } finally {
    busy = false;
    controls();
    syncScene();
  }
}

byId("reconnect").addEventListener("click", connectDesktop);
byId("open").addEventListener("click", () => file.click());
file.addEventListener("change", async () => {
  const selected = file.files[0];
  file.value = "";
  if (!selected) return;
  let state;
  try {
    state = await runtime("status");
  } catch (error) {
    return message(error.message, true);
  }
  if (busy || approval || current) return;
  const open = async () => {
    message(`正在打开 ${selected.name}…`);
    displayScene(await runtime("upload", { expectedRevision: state.revision }, selected));
    download.hidden = true;
    message(`已打开 ${selected.name}。`);
  };
  if (state.dirty) {
    requestApproval({
      title: "打开另一个 Blender 文件",
      target: `当前场景有未保存的修改，打开 ${selected.name} 将替换当前场景。`,
      button: "打开文件",
      action: open,
    });
  } else void run(open);
});
byId("save").addEventListener("click", () => void run(() => save()));
byId("ask").addEventListener("click", () => {
  void host
    .request({
      kind: "draft",
      text: "请读取右侧 Blender 当前选中的对象，告诉我其位置、材质和修改器。",
    })
    .catch((error) => message(error.message, true));
});
byId("deny").addEventListener("click", () => {
  finish(false, "用户取消了此次操作。");
  message("已取消。");
});
byId("approve").addEventListener("click", () => {
  const task = approval;
  if (!task) return;
  void run(async () => {
    if (task.expiresAt && Date.now() >= task.expiresAt) throw new Error("请求已超时。");
    return task.action();
  });
});
setInterval(syncScene, 3000);
