"use strict";
const { Simulation, xy, name: cellName, FIXED, TRAY, WIDTH, ROWS } = Embodied;
const sim = new Simulation();
const $ = id => document.getElementById(id);
const verbs = { move: "移动", pick: "抓取", place: "放置" };
let frame = 0, timer = null, previewTimer = null, focus = sim.id("BOX-B");
let selectedReceipt = 0, previousPlan = null, showPrevious = false;
let placing = false, cursor = sim.blocker, gesture = null;
let notice = "可以先预演，再确认当前计划。";
let surfaceEvents;
const cells = new Map();

function getContext() {
    const snapshot = sim.context(focus, frame);
    snapshot.runMode = timer === null ? "手动" : "连续执行";
    return snapshot;
}

function stopPreview() {
    clearInterval(previewTimer);
    previewTimer = null;
}
function stopRun() {
    clearInterval(timer);
    timer = null;
}
function stopPlayback() {
    stopPreview();
    stopRun();
}
function choose(box) {
    placing = false;
    if (sim.selectTarget(box)) {
        stopPlayback();
        frame = 0;
        previousPlan = null;
        showPrevious = false;
        notice = "已选择 " + box + " 箱，请重新规划前往托盘的路线。";
    }
    focus = sim.id("BOX-" + box);
    cursor = sim.boxes[box];
    render();
}
function nextBlockCell() { return sim.blocker === "D5" ? "B7" : "D5"; }
function placeBlock(cell) {
    if (!sim.moveBlocker(cell)) {
        notice = cell === sim.blocker ? "挡块仍在 " + cell + "。" : cell + " 无法放置，请选择一个空格。";
        render();
        return;
    }
    stopPlayback();
    placing = false;
    frame = 0;
    cursor = cell;
    focus = sim.id("SCENE");
    const collision = sim.plan?.actions.findIndex((a, i) => i >= sim.plan.cursor && a.kind === "move" && a.to === cell);
    notice = "挡块已移到 " + cell + "。" + (collision >= 0 ? "旧路线第 " + (collision + 1) + " 步经过此格。" : "") + "请重新规划。";
    render();
}
function enterPlacement() {
    if (sim.phase === "已送达") return;
    stopPreview();
    if (timer !== null) { stopRun(); sim.pause(); }
    placing = true;
    cursor = sim.blocker;
    focus = sim.id("SCENE");
    notice = "选择挡块的新位置。可按方向键移动，按回车放置。";
    render();
}
function cancelPlacement() {
    placing = false;
    cursor = sim.blocker;
    notice = "已取消放置，障碍位置保持在 " + sim.blocker + "。";
    render();
}
function selectCell(cell) {
    cursor = cell;
    if (placing) {
        if (cell === sim.blocker) cancelPlacement();
        else placeBlock(cell);
        return;
    }
    if (cell === sim.blocker && sim.phase !== "已送达") { enterPlacement(); return; }
    const box = ["A", "B"].find(box => sim.boxes[box] === cell);
    if (box) { choose(box); return; }
    focus = sim.id("SCENE");
    notice = describeCell(cell) + "。";
    render();
}
function describeCell(cell) {
    const items = [];
    if (cell === sim.position) items.push("搬运车");
    if (cell === TRAY) items.push("交付托盘");
    if (cell === sim.blocker) items.push("活动挡块");
    if (FIXED.includes(cell)) items.push("固定障碍");
    for (const box of ["A", "B"])
        if (cell === sim.boxes[box]) items.push("样品箱 " + box);
    return cell + " · " + (items.join("、") || "空格");
}

function step() {
    stopPreview();
    if (!sim.step()) {
        stopRun();
        notice = "请重新检查场景并确认计划。";
    } else {
        const entry = sim.receipts.at(-1);
        frame = sim.plan.cursor;
        focus = entry.id;
        selectedReceipt = entry.step;
        notice = sim.phase === "已送达" ? sim.target + " 箱已在 D9 完成交付。" : verbs[entry.kind] + "完成，搬运车位于 " + entry.to + "。";
        if (sim.phase === "已送达") stopRun();
    }
    render();
}
function selectFrame(next) {
    if (!sim.plan || timer !== null) return;
    stopPreview();
    frame = Math.min(sim.plan.actions.length, Math.max(0, next));
    focus = sim.plan.id;
    render();
}
function selectReceipt(stepNumber) {
    const entry = sim.receipts.find(r => r.step === stepNumber);
    if (!entry) return false;
    stopPreview();
    if (timer !== null) { stopRun(); sim.pause(); }
    selectedReceipt = entry.step;
    focus = entry.id;
    cursor = entry.to;
    render();
    return true;
}
function focusEvidence(id, snapshot) {
    const current = getContext();
    if (!current.evidence.some(entry => entry.id === id)) return false;
    if (snapshot && snapshot.episode !== current.episode) return false;
    if (snapshot?.plan?.id === id && (!current.plan || snapshot.plan.target !== current.plan.target ||
        JSON.stringify(snapshot.plan.actions) !== JSON.stringify(current.plan.actions))) return false;
    if (snapshot && id.includes(":STEP-")) {
        const then = snapshot.receipts.find(row => row.id === id);
        const now = current.receipts.find(row => row.id === id);
        if (!then || !now || ["kind","from","to","planId","sceneVersion","target","carrying"].some(key => then[key] !== now[key])) return false;
    }
    const receipt = sim.receipts.find(r => r.id === id);
    if (receipt) {
        selectReceipt(receipt.step);
        $("log").scrollIntoView({block:"center"});
    } else {
        focus = id;
        const box = ["A", "B"].find(box => id === sim.id("BOX-" + box));
        if (box) cursor = sim.boxes[box];
        if (id === sim.id("SCENE")) cursor = sim.blocker;
        render();
        $(id === sim.plan?.id ? "timeline" : "work").scrollIntoView({block:"center"});
    }
    return true;
}

function part(kind, value) {
    const node = document.createElement("span");
    node.className = "map-object " + kind;
    node.setAttribute("aria-hidden", "true");
    if (value) node.textContent = value;
    return node;
}
function initializeMap() {
    for (let y = 0; y < ROWS.length; y++) for (let x = 0; x < WIDTH; x++) {
        const cell = cellName(x, y);
        const button = document.createElement("button");
        button.type = "button";
        button.className = "map-cell";
        button.dataset.cell = cell;
        $("map-cells").append(button);
        cells.set(cell, button);
    }
}
function renderMap() {
    const received = focus.includes(":STEP-") && sim.receipts.find(r => r.id === focus);
    $("map-cells").classList.toggle("placing", placing);
    for (const [cell, el] of cells) {
        const parts = [];
        const movable = cell === sim.blocker;
        const box = ["A", "B"].find(box => sim.boxes[box] === cell);
        const cart = cell === sim.position;
        if (cell === TRAY) parts.push(part("tray-object"));
        if (FIXED.includes(cell)) parts.push(part("fixed-object"));
        if (movable) parts.push(part("barrier-object"));
        if (box) parts.push(part("crate-object" + (box === sim.target ? " target" : ""), box));
        if (cart) parts.push(part("cart-object" + (box ? " loaded" : "")));
        if ((received && received.to === cell) ||
            (box && focus === sim.id("BOX-" + box)) ||
            (!placing && focus === sim.id("SCENE") && cursor === cell)) parts.push(part("receipt-marker"));
        if (placing && cell === cursor && sim.canPlaceBlocker(cell)) parts.push(part("barrier-ghost"));
        const description = describeCell(cell);
        el.setAttribute("aria-label", description);
        el.title = description;
        el.tabIndex = cell === cursor ? 0 : -1;
        el.classList.toggle("available", placing && sim.canPlaceBlocker(cell));
        el.classList.toggle("at-cursor", placing && cell === cursor);
        el.classList.toggle("movable", movable && sim.phase !== "已送达");
        el.classList.toggle("has-object", Boolean(box || movable || cart || cell === TRAY || FIXED.includes(cell)));
        // Preserve the native focused button and avoid rebuilding unchanged scene geometry.
        const stamp = parts.map(p => p.className + p.textContent).join("|");
        if (el.dataset.stamp !== stamp) { el.replaceChildren(...parts); el.dataset.stamp = stamp; }
    }
    $("map-hint").textContent = placing ? "点选空格放置挡块，Esc 取消。方向键可移动光标。" : "点选样品箱切换目标。拖动挡块，或点一下再选空格。";
    paintRoute();
}
function paintRoute() {
    const canvas = $("board"), w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
    const c = canvas.getContext("2d");
    if (!c) return;
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    const sx = w / WIDTH, sy = h / ROWS.length;
    const point = cell => {
        const [x, y] = xy(cell);
        return [(x + .5) * sx, (y + .5) * sy];
    };
    function line(cells, colour, width, dash) {
        if (cells.length < 2) return;
        c.beginPath();
        cells.map(point).forEach(([x,y], index) => index ? c.lineTo(x,y) : c.moveTo(x,y));
        c.lineJoin = "round"; c.lineCap = "round"; c.lineWidth = width; c.strokeStyle = colour;
        c.setLineDash(dash); c.stroke(); c.setLineDash([]);
    }
    const planCells = p => [p.start, ...p.actions.filter(a => a.kind === "move").map(a => a.to)];
    if (showPrevious && previousPlan) line(planCells(previousPlan), "#d7d7f7", 3, [2, 7]);
    if (sim.plan) line(planCells(sim.plan), sim.fresh() ? "#f4c480" : "#a3a8ab", 3, [7, 6]);
    if (sim.receipts.length) line([sim.receipts[0].from, ...sim.receipts.filter(a => a.kind === "move").map(a => a.to)], "#8ce5bc", 4, []);
    const a = sim.plan?.actions[frame - 1];
    if (a) {
        const [x, y] = point(a.to);
        const r = Math.min(sx,sy) * .4;
        c.strokeStyle = "#ffe4a9"; c.lineWidth = 2; c.beginPath(); c.arc(x, y, r, 0, 2*Math.PI); c.stroke();
        c.fillStyle = "#ffe4a9"; c.beginPath(); c.arc(x+r, y, 3, 0, 2*Math.PI); c.fill();
    }
}

function planStages(p) {
    const stages = [{step: 0, label: "出发", detail: p.start}];
    const pick = p.actions.findIndex(a => a.kind === "pick");
    if (pick >= 0) stages.push({step: pick + 1, label: "抓取", detail: p.actions[pick].to});
    const travel = p.actions.findIndex((a,i) => i > pick && a.kind === "move");
    if (travel >= 0) stages.push({step: travel + 1, label: "运送", detail: p.actions[travel].to});
    stages.push({step:p.actions.length, label:"交付", detail:TRAY});
    return stages;
}
function renderTimeline(p) {
    const action = p?.actions[frame - 1];
    let description = p ? "起点 · " + p.start : "等待规划";
    if (action) description = verbs[action.kind] + " · " + action.from + (action.from !== action.to ? " → " + action.to : "");
    timeline.update({total:p?.actions.length || 0, frame, stages:p ? planStages(p) : [], locked:timer !== null,
        playing:previewTimer !== null, description:(p && !sim.fresh() ? "历史计划　" : "") + description});
}
function renderReceipts() {
    const receipts = sim.receipts.slice(-40), list = $("receipt-list");
    const stamp = receipts.length ? receipts.at(-1).id : "none";
    if (list.dataset.stamp !== stamp) {
        list.dataset.stamp = stamp;
        const known = new Set(receipts.map(entry => String(entry.step)));
        Array.from(list.children).forEach(el => { if (!known.has(el.dataset.step)) el.remove(); });
        for (const entry of receipts) {
            if (list.querySelector('[data-step="' + entry.step + '"]')) continue;
            const button = document.createElement("button");
            button.type = "button"; button.dataset.step = entry.step;
            const n = document.createElement("small"); n.textContent = String(entry.step).padStart(2,"0");
            button.append(n, document.createTextNode(verbs[entry.kind] + " " + entry.to));
            list.append(button);
        }
    }
    list.hidden = !receipts.length;
    for (const btn of list.children) btn.setAttribute("aria-pressed", Number(btn.dataset.step) === selectedReceipt);
    const r = receipts.find(r => r.step === selectedReceipt);
    $("receipt-summary").textContent = sim.receipts.length + " 个已执行动作";
    $("receipt-line").textContent = r ? r.id + "　·　" + verbs[r.kind] + " " + r.from + " → " + r.to + "　·　载物 " + (r.carrying || "空") + "　·　" + r.planId + " / v" + r.sceneVersion : "执行后的每一步会出现在这里，可点选查看来源计划和载物状态。";
}
function render() {
    const p = sim.plan, fresh = sim.fresh(), executable = fresh && ["已确认","暂停"].includes(sim.phase);
    $("scene-code").textContent = "TABLETOP / EP " + String(sim.episode).padStart(2, "0");
    $("scene-version").textContent = "场景 v" + sim.sceneVersion;
    $("phase").textContent = timer !== null ? "连续执行中" : sim.phase;
    $("phase").classList.toggle("stale", !!p && !fresh);
    for (const b of ["A","B"]) {
        const button = $("box-" + b);
        button.querySelector("small").textContent = sim.boxes[b] + (b === sim.target ? " · 当前目标" : "");
        button.setAttribute("aria-pressed", b === sim.target);
        button.disabled = Boolean(sim.carrying) || sim.phase === "已送达";
    }
    $("block-cell").textContent = "当前 " + sim.blocker;
    $("move-block").textContent = "移至 " + nextBlockCell();
    $("move-block").disabled = !sim.canPlaceBlocker(nextBlockCell());
    $("plan-count").textContent = p?.actions.length ?? "—";
    $("actual-count").textContent = sim.receipts.length;
    const delta = p && previousPlan ? p.actions.length - previousPlan.actions.length : 0;
    $("delta").textContent = p && previousPlan ? "上次 " + previousPlan.actions.length + " 步 · " + (delta > 0 ? "+" : "") + delta : "动作 / 方案";
    $("load").textContent = sim.carrying ? "载有 " + sim.carrying + " 箱" : (sim.phase === "已送达" ? "已交付 " + sim.target + " 箱" : "当前空载");
    $("previous-route").hidden = !previousPlan;
    $("previous-route").setAttribute("aria-pressed", showPrevious);
    $("route-key").hidden = !showPrevious;
    $("plan").disabled = sim.phase === "已送达" || timer !== null;
    $("plan").classList.toggle("primary", !fresh);
    $("confirm").disabled = !fresh || sim.phase !== "待确认";
    $("step").disabled = !executable || timer !== null;
    $("run").disabled = !executable;
    $("run").textContent = timer === null ? "连续执行" : "暂停执行";
    $("message").textContent = notice;
    renderTimeline(p); renderMap(); renderReceipts();
    surfaceEvents?.refresh();
}

const map = $("map-cells");
function eventCell(event) {
    const rect = map.getBoundingClientRect();
    const x = Math.floor((event.clientX - rect.left) * WIDTH / rect.width);
    const y = Math.floor((event.clientY - rect.top) * ROWS.length / rect.height);
    return x >= 0 && x < WIDTH && y >= 0 && y < ROWS.length ? cellName(x,y) : null;
}
map.addEventListener("pointerdown", event => {
    const cell = event.target.closest("[data-cell]")?.dataset.cell;
    if (event.button !== 0 || !event.isPrimary || cell !== sim.blocker || placing || sim.phase === "已送达") return;
    gesture = {id:event.pointerId, x:event.clientX, y:event.clientY, dragging:false};
    event.target.closest("[data-cell]").setPointerCapture(event.pointerId);
});
map.addEventListener("pointermove", event => {
    if (!gesture || gesture.id !== event.pointerId) return;
    if (!gesture.dragging && Math.hypot(event.clientX-gesture.x,event.clientY-gesture.y) > 5) {
        gesture.dragging = true;
        enterPlacement();
    }
    if (gesture.dragging) {
        const cell = eventCell(event);
        if (cell && cursor !== cell) { cursor = cell; renderMap(); }
    }
});
let ignoredClick = null;
map.addEventListener("pointerup", event => {
    if (!gesture || gesture.id !== event.pointerId) return;
    const dragged = gesture.dragging;
    gesture = null;
    if (!dragged) return;
    // Browsers synthesize a click on the capture target after pointerup.
    ignoredClick = sim.blocker;
    setTimeout(() => { ignoredClick = null; }, 0);
    const cell = eventCell(event);
    if (cell && sim.canPlaceBlocker(cell)) placeBlock(cell);
    else cancelPlacement();
    cells.get(cursor)?.focus({preventScroll:true});
});
map.addEventListener("pointercancel", () => {
    if (gesture?.dragging) cancelPlacement();
    gesture = null;
});
map.addEventListener("click", event => {
    const cell = event.target.closest("[data-cell]")?.dataset.cell;
    if (!cell || cell === ignoredClick) return;
    selectCell(cell);
});
map.addEventListener("keydown", event => {
    const cell = event.target.closest("[data-cell]")?.dataset.cell;
    if (!cell) return;
    if (event.key === "Escape" && placing) {
        event.preventDefault(); cancelPlacement(); cells.get(cursor).focus(); return;
    }
    const offsets = {ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
    const offset = offsets[event.key];
    if (!offset) return;
    event.preventDefault();
    const [x,y] = xy(cell);
    cursor = cellName(Math.max(0,Math.min(WIDTH-1,x+offset[0])), Math.max(0,Math.min(ROWS.length-1,y+offset[1])));
    renderMap(); cells.get(cursor).focus({preventScroll:true});
});
for (const box of ["A","B"]) $("box-" + box).addEventListener("click", () => choose(box));
$("move-block").addEventListener("click", () => placeBlock(nextBlockCell()));
$("previous-route").addEventListener("click", () => { showPrevious = !showPrevious; render(); });
function replan() {
    stopPlayback();
    placing = false;
    const old = sim.plan;
    sim.planRoute();
    previousPlan = sim.plan && old && old.target === sim.target && old.start === sim.position &&
        old.startCarrying === sim.carrying && old.sceneVersion !== sim.sceneVersion ? old : null;
    showPrevious = false; frame = 0;
    focus = sim.plan?.id || sim.id("SCENE");
    notice = sim.plan ? "已按场景 v" + sim.sceneVersion + " 规划 " + sim.plan.actions.length + " 个动作。" : sim.phase;
    render();
}
$("plan").addEventListener("click", replan);
function confirmPlan() {
    if (!sim.confirm()) return "当前计划尚不能确认。请先检查场景并重新规划。";
    stopPreview(); placing = false; focus = sim.plan.id;
    notice = "计划已确认，可以单步或连续执行。"; render();
    return notice;
}
$("confirm").addEventListener("click", confirmPlan);
$("step").addEventListener("click", step);
$("run").addEventListener("click", () => {
    if (timer !== null) { stopRun(); sim.pause(); notice = "执行已暂停，可以核对回执。"; }
    else if (sim.fresh() && ["已确认","暂停"].includes(sim.phase)) {
        placing = false; stopPreview(); timer = setInterval(step, 550); notice = "正在执行，可随时暂停。";
    }
    render();
});
function togglePreview() {
    if (previewTimer !== null) stopPreview();
    else if (sim.plan && timer === null) {
        if (frame >= sim.plan.actions.length) frame = 0;
        focus = sim.plan.id;
        previewTimer = setInterval(() => {
            frame++;
            if (frame >= sim.plan.actions.length) stopPreview();
            render();
        }, 500);
    }
    render();
}
const timeline = SpatialTimeline.mount($("timeline"), {onSeek:selectFrame, onTogglePlay:togglePreview, idPrefix:""});
$("receipt-list").addEventListener("click", event => {
    const btn = event.target.closest("button[data-step]");
    if (btn) selectReceipt(Number(btn.dataset.step));
});
$("reset").addEventListener("click", () => {
    stopPlayback(); sim.reset(); frame = 0; selectedReceipt = 0; previousPlan = null; showPrevious = false;
    placing = false; gesture = null; focus = sim.id("BOX-B"); cursor = sim.blocker;
    notice = "已开启新一轮仿真，目标为 B 箱。"; render();
});
initializeMap();
if (new URLSearchParams(location.search).get("blocker") === "D5") {
    placeBlock("D5");
    replan();
}
surfaceEvents = DomainSurfaces.register({
    domain:"embodied", getContext, focusEvidence,
    commands:[
        {name:"block", description:"挪动活动挡块，例如 /block D5", run(cell) {
            if (!/^[A-F][1-9]$/i.test(cell)) return "用法 /block D5。";
            placeBlock(cell.toUpperCase()); return notice;
        }},
        {name:"replan", description:"根据当前场景重新规划路线", run() { replan(); return notice; }},
        {name:"frame", description:"预演指定步骤，例如 /frame 3", run(input) {
            if (!sim.plan) return "当前没有可预演的计划。";
            if (timer !== null) return "连续执行中，请先暂停再预演。";
            const next = Number(input);
            if (!/^\d+$/.test(input) || next > sim.plan.actions.length) return "请输入 0 至 " + sim.plan.actions.length + " 的预演帧。";
            selectFrame(next);
            return "预演第 " + next + " 步，位置 " + getContext().preview.projectedCell + "。已执行 " + sim.receipts.length + " 步。";
        }},
        {name:"confirm", description:"确认当前仿真路线，允许执行", run:confirmPlan},
        {name:"step", description:"执行已确认仿真计划的下一步", run() {
            if (timer !== null) return "正在连续执行，请先暂停再单步执行。";
            step(); return notice;
        }}
    ]
});
render();
if (typeof ResizeObserver !== "undefined") new ResizeObserver(paintRoute).observe($("board").parentElement);
else window.addEventListener("resize",paintRoute);
