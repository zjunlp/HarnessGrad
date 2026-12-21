import init from "./vendor/editor.js";
import { connectHost } from "./host.mjs";
import { boundedResult, commandArgs, resolveCommand, searchCommands } from "./commands.mjs";
import {
  applyCircleEdit,
  applyPlan,
  describeOperation,
  drawPreview,
  objectHandle,
  parsePlan,
  prepareCircleEdit,
  sameDrawing,
} from "./model.mjs";

const byId = (id) => document.getElementById(id);
const editorArea = byId("editor-area");
const editorCanvas = byId("cadcraft_canvas");
const fileInput = byId("drawing-file");
const planPanel = byId("plan-panel");
const preview = byId("plan-preview");
let editor;
let drawing;
let context = {};
let busy = false;
let previewed;
let agentConnected = false;
let nativeTheme;
let compactLayout;
let dropInProgress = false;

function notice(text, error = false) {
  byId("status").textContent = text;
  byId("status").dataset.error = String(error);
}

function refreshControls() {
  const present = Boolean(editor && drawing && !busy);
  byId("open-drawing").disabled = !editor || busy;
  for (const id of ["fit-drawing", "save-drawing"]) byId(id).disabled = !present;
  for (const id of ["review-drawing", "draft-plan"]) {
    byId(id).disabled = !present || !context.draftAvailable || !agentConnected;
  }
  byId("apply-plan").disabled = busy || !previewed;
  byId("dismiss-plan").disabled = busy;
  editorArea.inert = busy;
}

function report(error) {
  notice(error instanceof Error ? error.message : String(error), true);
}

async function complete(operation) {
  if (busy) return;
  busy = true;
  refreshControls();
  try {
    await operation();
  } catch (error) {
    report(error);
  } finally {
    busy = false;
    refreshControls();
  }
}

async function inspect() {
  drawing = await editor.docInspect().catch(() => null);
  byId("drawing-title").textContent = drawing?.title || "CADCraft";
  if (drawing) {
    const count = drawing.selection?.length || 0;
    byId("drawing-meta").textContent = [
      drawing.space,
      `${drawing.entityCount} 个对象`,
      count ? `选中 ${count} 项` : null,
      drawing.dirty ? "有未保存更改" : null,
    ]
      .filter(Boolean)
      .join(" · ");
  } else {
    byId("drawing-meta").textContent = "打开一张图纸，或使用编辑器新建。";
  }
  refreshControls();
  return drawing;
}

async function currentDrawing() {
  const ui = await editor.uiInspect();
  if (ui.session?.running) throw new Error("请先结束 CADCraft 中当前执行的绘图命令。");
  const doc = ui.session?.documents?.find((item) => item.active);
  if (!doc) throw new Error("请先打开或新建一张图纸。");
  const detail = await editor.docInspect();
  return { ...doc, space: detail.space, layer: detail.currentLayer };
}

async function inspectForAgent(args) {
  const target = await currentDrawing();
  const detail = await editor.docInspect();
  const units = (await editor.execute("getvar", { name: "INSUNITS" })).value;
  const limit = args.limit ?? 12;
  const selection = args.handle === undefined ? (args.scope ?? "selection") : "handle";
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20 ||
    !["selection", "drawing", "handle"].includes(selection)
  )
    throw new Error("读取范围或对象数量无效。");
  const entities =
    selection === "handle"
      ? ((await editor.execute("properties", { handle: objectHandle(args.handle) })).objects ?? [])
      : ((await editor.execute("entities", { selected: selection === "selection", limit }))
          .entities ?? []);
  const summarized = JSON.stringify(entities).length > 24_000;
  return {
    title: detail.title,
    revision: target.revision,
    space: detail.space,
    layer: detail.currentLayer,
    insunits: units,
    entityCount: detail.entityCount,
    counts: detail.counts,
    extents: detail.extents,
    selectedCount: detail.selection?.length ?? 0,
    scope: selection,
    returnedCount: entities.length,
    summarized,
    entities: summarized
      ? entities.map(({ handle, layer, type }) => ({ handle, layer, type }))
      : entities,
  };
}

const commandCatalog = () => editor.request("engine.commands", {});

async function prepareNativePlan(command, args) {
  const selected = (await editor.docInspect()).selection ?? [];
  const handle =
    args.handles === undefined
      ? args.handle
      : Array.isArray(args.handles) && args.handles.length === 1
        ? args.handles[0]
        : undefined;
  const circleFields = ["handle", "handles", "center", "radius"];
  let circleEdit;
  if (
    command.id === "properties.set" &&
    typeof handle === "string" &&
    (args.radius !== undefined || args.center !== undefined) &&
    Object.keys(args).every((key) => circleFields.includes(key))
  ) {
    const item = (await editor.execute("properties", { handle: objectHandle(handle) }))
      .objects?.[0];
    if (item?.type === "Circle") circleEdit = await prepareCircleEdit(editor, { ...args, handle });
  }
  return {
    summary: command.label + " · " + command.id,
    operations: circleEdit ? [{ kind: "circle", ...circleEdit.after }] : [],
    command,
    args,
    selected,
    circleEdit,
  };
}

async function deliverDraft(text) {
  if (!(await host.insertDraft(text)))
    throw new Error("当前对话无法接收草稿，请在 Codex 会话中重试。");
}

async function openDrawing(file) {
  if (!file || !editor || busy) return;
  await complete(async () => {
    if (!/\.dxf$/i.test(file.name))
      throw new Error("CADCraft 网页版支持 DXF。DWG 转为 DXF 后可打开。");
    if (!file.size || file.size > 20 * 1024 * 1024)
      throw new Error("工作台支持 20 MiB 以内的图纸。");
    notice(`正在打开 ${file.name}…`);
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
      reader.onerror = () => reject(new Error("读取本地图纸失败。"));
      reader.readAsDataURL(file);
    });
    const result = await editor.execute("open", { name: file.name, data });
    settlePlan(false, "已打开另一张图纸，原修改请求已取消。");
    await editor.execute("zoom", { mode: "extents" }).catch(() => {});
    await inspect();
    const warnings = Array.isArray(result.warnings) ? result.warnings.length : 0;
    notice(`已打开 ${file.name}${warnings ? `，有 ${warnings} 条读取提示` : ""}。`);
  });
}

function clearPlan() {
  previewed = undefined;
  planPanel.hidden = true;
  refreshControls();
}

function settlePlan(ok, value) {
  const job = previewed?.job;
  clearPlan();
  if (job) host.toolResult(job.id, ok, value);
}

function showPlan(plan, target, job) {
  previewed = { plan, target, job };
  byId("plan-summary").textContent = plan.summary;
  const edit = plan.circleEdit;
  byId("plan-title").textContent = edit
    ? "待确认的圆属性修改"
    : plan.command
      ? "待确认的 CAD 命令"
      : "待确认的绘图方案";
  byId("apply-plan").textContent = plan.command ? "确认修改" : "追加到图纸";
  preview.setAttribute("aria-label", edit ? "原圆和修改后的圆" : "方案拟新增几何的预览");
  preview.hidden = !plan.operations.length;
  preview.parentElement.classList.toggle("plan-command", preview.hidden);
  byId("plan-target").textContent = edit
    ? `对象 ${edit.before.handle} · ${target.title} · 图层 ${edit.before.layer}`
    : plan.command
      ? `${target.title} · ${target.space} · ${plan.selected.length} 个选中对象`
      : `追加 ${plan.operations.length} 项 · ${target.title} · 图层 ${target.layer}`;
  const details = edit
    ? [
        `修改前（虚线） ${describeOperation({ kind: "circle", ...edit.before })}`,
        `修改后（实线） ${describeOperation({ kind: "circle", ...edit.after })}`,
      ]
    : plan.command
      ? Object.entries(plan.args).map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
      : plan.operations.map(describeOperation);
  byId("plan-operations").replaceChildren(
    ...details.map((description) => {
      const line = document.createElement("li");
      line.textContent = description;
      return line;
    }),
  );
  planPanel.hidden = false;
  drawPreview(preview, plan);
  refreshControls();
  notice(
    plan.command ? "请核对命令参数和目标图纸。" : "Agent 请求修改图纸，请核对新增几何再确认。",
  );
}

async function handlePlan(plan, target, job) {
  if (job.approvalRequired !== false) return showPlan(plan, target, job);
  if (busy) throw new Error("CADCraft 正在处理其他操作，请稍后重试。");
  previewed = { plan, target, job };
  await complete(applyCurrentPlan);
}

async function onToolCall(job) {
  try {
    if (!editor || busy || previewed) throw new Error("CADCraft 正在处理其他操作，请稍后重试。");
    if (Date.now() >= job.expiresAt) throw new Error("这次请求已超时。");
    if (job.tool === "cadcraft_inspect_drawing") {
      const result = await inspectForAgent(job.args);
      host.toolResult(job.id, true, result);
      notice("已将当前图纸的读取结果返回 Agent。");
      return;
    }
    if (job.tool === "cadcraft_list_commands") {
      host.toolResult(job.id, true, searchCommands(await commandCatalog(), job.args));
      return;
    }
    if (job.tool === "cadcraft_query") {
      const command = resolveCommand(await commandCatalog(), job.args.command, "read");
      const result = await editor.execute(command.id, commandArgs(job.args.arguments));
      host.toolResult(job.id, true, boundedResult(result));
      return;
    }
    if (job.tool === "cadcraft_run_command") {
      const command = resolveCommand(await commandCatalog(), job.args.command, "confirm");
      const target = await currentDrawing();
      if (job.args.expectedRevision !== target.revision)
        throw new Error("图纸已变化，请重新读取图纸后提出修改。");
      await handlePlan(
        await prepareNativePlan(command, commandArgs(job.args.arguments)),
        target,
        job,
      );
      return;
    }
    if (job.tool === "cadcraft_add_geometry") {
      const target = await currentDrawing();
      if (target.space !== "Model") throw new Error("请切换到 Model 模型空间再确认绘图。");
      if (job.args.expectedRevision !== undefined && job.args.expectedRevision !== target.revision)
        throw new Error("图纸已变化，请重新读取图纸后提出修改。");
      await handlePlan(parsePlan(job.args), target, job);
      return;
    }
    throw new Error("未识别的 CAD 工具。");
  } catch (error) {
    host.toolResult(job.id, false, error instanceof Error ? error.message : String(error));
    report(error);
  }
}

const host = connectHost({
  onContext(message) {
    context = message;
    document.documentElement.dataset.theme = message.theme === "light" ? "light" : "dark";
    updateNativeChrome();
    if (previewed) drawPreview(preview, previewed.plan);
    refreshControls();
  },
  onToolCall,
  onToolCancel(id) {
    if (previewed?.job.id !== id) return;
    clearPlan();
    notice("修改请求已结束。");
  },
  onToolConnection(connected) {
    agentConnected = connected;
    byId("agent-connection").textContent = connected ? "Agent 工具已连接" : "Agent 工具已断开";
    refreshControls();
  },
});

function updateNativeChrome() {
  if (!editor) return;
  const theme = document.documentElement.dataset.theme;
  const compact = window.innerWidth < 880;
  const changes = {};
  if (theme !== nativeTheme) {
    nativeTheme = theme;
    changes.theme = theme;
  }
  if (compact !== compactLayout) {
    compactLayout = compact;
    changes.showToolsets = !compact;
    changes.showPalettes = !compact;
  }
  if (Object.keys(changes).length) void editor.request("ui.set", changes).catch(() => {});
}

byId("open-drawing").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  const file = fileInput.files[0];
  fileInput.value = "";
  void openDrawing(file);
});
editorArea.addEventListener(
  "dragover",
  (event) => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  },
  true,
);
editorArea.addEventListener(
  "drop",
  (event) => {
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (dropInProgress) return;
    dropInProgress = true;
    void openDrawing(event.dataTransfer.files[0]).finally(() => {
      dropInProgress = false;
    });
  },
  true,
);

byId("fit-drawing").addEventListener("click", () =>
  complete(async () => {
    await editor.execute("zoom", { mode: "extents" });
  }),
);
byId("save-drawing").addEventListener("click", () =>
  complete(async () => {
    const name = `${(drawing.title || "Drawing")
      .replace(/\.(dxf|dwg)$/i, "")
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
      .slice(0, 120)}.dxf`;
    const result = await editor.execute("document.bytes", { format: "dxf" });
    if (typeof result.data !== "string") throw new Error("CADCraft 未返回 DXF 数据。");
    const bytes = Uint8Array.from(atob(result.data), (character) => character.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/dxf" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notice(`已导出 ${name}。`);
  }),
);
byId("review-drawing").addEventListener("click", () =>
  complete(async () => {
    await deliverDraft(
      "请读取右侧 CAD 图纸，优先审查我当前选中的对象。按图层和对象 handle 引用结果。",
    );
    notice("已在对话里填入审图请求，发送后 Agent 会读取当前图纸。");
  }),
);
byId("draft-plan").addEventListener("click", () =>
  complete(async () => {
    await deliverDraft("请在右侧当前图纸中绘制：[填写几何、坐标与尺寸]。");
    notice("请在对话里填写尺寸并发送。修改会在这里等你确认。");
  }),
);
byId("dismiss-plan").addEventListener("click", () => {
  settlePlan(false, "用户拒绝此次修改，图纸未更改。");
  notice("已拒绝此次修改。");
});
async function applyCurrentPlan() {
  if (!previewed) return;
  const { plan, target, job } = previewed;
  const beforeWrite = () => {
    if (previewed?.job.id !== job.id || Date.now() >= job.expiresAt)
      throw new Error("此次修改请求已结束，请重新发送。");
  };
  try {
    if (plan.circleEdit) {
      const edit = await applyCircleEdit(
        editor,
        plan.circleEdit,
        target,
        currentDrawing,
        beforeWrite,
      );
      const updated = await inspect();
      settlePlan(true, {
        status: "updated",
        ...edit,
        drawing: target.title,
        entityCount: updated?.entityCount,
      });
      notice(`已修改圆 ${edit.after.handle}，可撤销。`);
    } else if (plan.command) {
      if (!sameDrawing(target, await currentDrawing()))
        throw new Error("图纸、空间或图层已变化，请重新提出修改。");
      const selected = (await editor.docInspect()).selection ?? [];
      if (JSON.stringify(selected) !== JSON.stringify(plan.selected))
        throw new Error("对象选择已变化，请重新确认目标。");
      beforeWrite();
      const result = await editor.execute(plan.command.id, plan.args);
      const updated = await inspect();
      const latest = await currentDrawing().catch(() => null);
      settlePlan(true, {
        command: plan.command.id,
        result: boundedResult(result),
        drawing: updated?.title,
        entityCount: updated?.entityCount,
        revisionBefore: target.revision,
        revisionAfter: latest?.revision,
      });
      notice(`已执行 ${plan.command.label}，结果已返回 Agent。`);
    } else {
      const handles = [];
      const applied = await applyPlan(
        editor,
        plan,
        target,
        currentDrawing,
        beforeWrite,
        (result) => {
          if (result?.handle) handles.push(result.handle);
          if (Array.isArray(result?.handles)) handles.push(...result.handles);
        },
      );
      const updated = await inspect();
      await editor.execute("zoom", { mode: "extents" }).catch(() => {});
      settlePlan(true, {
        status: "applied",
        applied,
        drawing: target.title,
        layer: target.layer,
        handles: [...new Set(handles)],
        entityCount: updated?.entityCount,
      });
      notice(`已追加 ${applied} 项几何。整个方案可作为一次撤销。`);
    }
  } catch (error) {
    settlePlan(false, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

byId("apply-plan").addEventListener("click", () => complete(applyCurrentPlan));

window.addEventListener("resize", () => {
  updateNativeChrome();
  if (previewed) drawPreview(preview, previewed.plan);
});
window.addEventListener("keydown", (event) => {
  if (
    event.key === "Escape" &&
    !event.defaultPrevented &&
    event.target instanceof HTMLElement &&
    !editorArea.contains(event.target)
  )
    host.close();
});
window.addEventListener("beforeunload", (event) => {
  if (drawing?.dirty) event.preventDefault();
});

async function startup() {
  try {
    const response = await fetch(new URL("./vendor/editor.wasm.gz", import.meta.url));
    if (!response.ok || !response.body)
      throw new Error("CADCraft 工作台资源不可用，重新加载插件后再试。");
    const wasm = new Response(response.body.pipeThrough(new DecompressionStream("gzip")), {
      headers: { "Content-Type": "application/wasm" },
    });
    await init({ module_or_path: wasm });
    for (let attempt = 0; attempt < 300 && !window.cadcraft; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    editor = window.cadcraft;
    if (!editor) throw new Error("CADCraft 初始化失败。请检查当前浏览器的图形支持。");
    byId("cadcraft_loading")?.remove();
    updateNativeChrome();
    const tick = async () => {
      if (!busy && !document.hidden && editorCanvas.clientWidth) await inspect();
      setTimeout(tick, 1200);
    };
    await tick();
    host.ready();
  } catch (error) {
    const loading = byId("cadcraft_loading");
    if (loading) loading.textContent = "CADCraft 加载失败，请重新打开工作台。";
    report(error);
  }
}
void startup();
