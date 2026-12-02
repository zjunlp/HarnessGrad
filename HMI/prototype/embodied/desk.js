"use strict";
const { Simulation, xy, name: cellName, FIXED, TRAY, WIDTH, ROWS } = Embodied;
const sim = new Simulation();
const $ = id => document.getElementById(id);
const verbs = { move: "移动", pick: "抓取", place: "放置" };
let frame = 0, timer = null, focus = sim.id("BOX-" + sim.target), selectedReceipt = 0;
let notice = "初始路线已生成。可拖动滑块预演，或移动挡块比较新路线。";
let agent = null, geometry = null;

function getContext() {
    const snapshot = sim.context(focus, frame);
    snapshot.runMode = timer === null ? "手动" : "连续执行";
    return snapshot;
}

function clearTimer() {
    if (timer !== null)
        clearInterval(timer);
    timer = null;
}

function stop() {
    clearTimer();
    sim.pause();
    notice = "仿真已暂停。执行位置与回执冻结，可单步继续。";
    render();
}

function step() {
    if (!sim.step()) {
        clearTimer();
        notice = "当前计划不能执行，请检查场景并重新确认。";
        render();
        return;
    }
    const last = sim.receipts.at(-1);
    frame = sim.plan.cursor;
    selectedReceipt = last.step;
    focus = last.id;
    notice = sim.phase === "已送达" ? "交付完成，执行回执已记录放置步骤。" : "已执行" + verbs[last.kind] + "，当前位于 " + last.to + "。";
    if (sim.phase === "已送达")
        clearTimer();
    render();
}

function choose(box) {
    if (!sim.selectTarget(box))
        return;
    clearTimer();
    frame = 0;
    focus = sim.id("BOX-" + box);
    notice = "目标已改为 " + box + "。请为当前目标重新生成计划。";
    render();
}

function focusEvidence(id) {
    const ctx = getContext();
    if (!ctx.evidence.some(e => e.id === id))
        return false;
    focus = id;
    const receipt = sim.receipts.find(r => r.id === id);
    if (receipt) {
        selectedReceipt = receipt.step;
        render();
        $("log").scrollIntoView({ block: "center" });
    }
    else {
        render();
        $("work").scrollIntoView({ block: "start" });
    }
    return true;
}

function paint() {
    const canvas = $("board"), w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h)
        return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = w * ratio;
    canvas.height = h * ratio;
    const c = canvas.getContext("2d");
    if (!c)
        return;
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    const sx = (w - 35) / WIDTH, sy = (h - 40) / ROWS.length, l = 25, t = 21;
    geometry = { sx, sy, l, t };
    const pos = cell => {
        const [x, y] = xy(cell);
        return [l + (x + .5) * sx, t + (y + .5) * sy];
    };
    function text(s, x, y, color, size = 12, align = "center", bold = false) {
        c.fillStyle = color;
        c.font = (bold ? "bold " : "") + size + 'px "IBM Plex Mono",monospace';
        c.textAlign = align;
        c.textBaseline = "middle";
        c.fillText(s, x, y);
    }
    function stroke(points, col, width, dash = []) {
        if (points.length < 2)
            return;
        c.beginPath();
        for (const [index, [x, y]] of points.entries())
            index ? c.lineTo(x, y) : c.moveTo(x, y);
        c.strokeStyle = col;
        c.lineWidth = width;
        c.setLineDash(dash);
        c.lineCap = "round";
        c.lineJoin = "round";
        c.stroke();
        c.setLineDash([]);
    }
    for (let y = 0; y < ROWS.length; y++)
        for (let x = 0; x < WIDTH; x++) {
            c.fillStyle = (x + y) % 2 ? "#1b2d42" : "#1c3046";
            c.fillRect(l + x * sx, t + y * sy, sx - .8, sy - .8);
            c.fillStyle = "#46586d";
            c.fillRect(l + x * sx, t + y * sy, 1.8, 1.8);
        }
    for (let x = 0; x < WIDTH; x++)
        text(String(x + 1), l + (x + .5) * sx, 10, "#adbed0", 11);
    for (let y = 0; y < ROWS.length; y++)
        text(ROWS[y], l - 13, t + (y + .5) * sy, "#adbed0", 11);
    const size = Math.min(sx, sy);
    function obstacle(cell, moving) {
        const [cx, cy] = pos(cell), bw = sx * .72, bh = sy * .63, x = cx - bw / 2, y = cy - bh / 2;
        c.fillStyle = moving ? "#705433" : "#485971";
        c.fillRect(x, y, bw, bh);
        c.save();
        c.beginPath();
        c.rect(x, y, bw, bh);
        c.clip();
        for (let n = -bh; n < bw; n += 8)
            stroke([[x + n, y + bh], [x + n + bh, y]], moving ? "#dcaa65" : "#5a6b82", 2);
        c.restore();
        c.strokeStyle = moving ? "#fac789" : "#70829a";
        c.lineWidth = 1.2;
        c.strokeRect(x, y, bw, bh);
    }
    for (const p of FIXED)
        obstacle(p, false);
    const [tx, ty] = pos(TRAY);
    c.fillStyle = "#2a534f";
    c.fillRect(tx - sx * .38, ty - sy * .39, sx * .76, sy * .78);
    c.strokeStyle = "#8ce8bb";
    c.lineWidth = 2;
    c.strokeRect(tx - sx * .38, ty - sy * .39, sx * .76, sy * .78);
    const path = sim.plan;
    if (path) {
        const ps = [path.start, ...path.actions.filter(a => a.kind === "move").map(a => a.to)].map(pos);
        stroke(ps, sim.fresh() ? "#efb964" : "#99a8b6", 2.7, [6, 6]);
    }
    if (sim.receipts.length) {
        const actual = [sim.receipts[0].from, ...sim.receipts.filter(a => a.kind === "move").map(a => a.to)];
        stroke(actual.map(pos), "#82e7c0", 3.5);
    }
    text("托盘", tx, ty - sy * .24, "#c1f5dd", 11);
    obstacle(sim.blocker, true);
    for (const b of ["A", "B"]) {
        const cell = sim.boxes[b], [x, y] = pos(cell), r = size * .27;
        if (b === sim.target) {
            c.strokeStyle = "#a8b8ff";
            c.lineWidth = 1.8;
            c.setLineDash([4, 3]);
            c.strokeRect(x - r - 4, y - r - 4, 2 * r + 8, 2 * r + 8);
            c.setLineDash([]);
        }
        c.fillStyle = "#f2b27b";
        c.fillRect(x - r, y - r, 2 * r, 2 * r);
        c.strokeStyle = "#9b593a";
        c.lineWidth = 2;
        c.strokeRect(x - r, y - r, 2 * r, 2 * r);
        text(b, x, y + 1, "#44271e", Math.max(12, r * 1.35), "center", true);
        if (focus === sim.id("BOX-" + b)) {
            stroke([[x - r - 5, y - r - 6], [x + r + 5, y - r - 6]], "#ced9ff", 2);
        }
    }
    const [rx, ry] = pos(sim.position), r = size * .19;
    const cartY = sim.carrying || Object.values(sim.boxes).includes(sim.position) ? ry + size * .23 : ry;
    c.fillStyle = "#a8e8ed";
    c.fillRect(rx - r, cartY - r * .67, 2 * r, r * 1.34);
    c.fillStyle = "#27424f";
    c.fillRect(rx - r * .50, cartY - r * .30, r * .55, r * .52);
    c.fillRect(rx + r * .18, cartY - r * .30, r * .35, r * .52);
    stroke([[rx - r, cartY - r * .83], [rx + r * .8, cartY - r * .83]], "#86d9d6", 2.5);
    stroke([[rx - r, cartY + r * .83], [rx + r * .8, cartY + r * .83]], "#86d9d6", 2.5);
    if (path && frame > 0 && frame <= path.actions.length) {
        const [x, y] = pos(path.actions[frame - 1].to);
        c.beginPath();
        c.arc(x, y, size * .34, 0, 2 * Math.PI);
        c.lineWidth = 2;
        c.setLineDash([2, 4]);
        c.strokeStyle = "#ffda95";
        c.stroke();
        c.setLineDash([]);
    }
    if (focus.includes(":STEP-")) {
        const item = sim.receipts.find(q => q.id === focus);
        if (item) {
            const [x, y] = pos(item.to);
            c.beginPath();
            c.arc(x, y, size * .39, 0, 2 * Math.PI);
            c.strokeStyle = "#e8fff6";
            c.lineWidth = 1;
            c.stroke();
        }
    }
    text("搬运车  " + sim.position, l, h - 7, "#aff0de", 11, "left");
    text("托盘  D9", l + sx * WIDTH, h - 7, "#b3c8d8", 11, "right");
    canvas.setAttribute("aria-label", "栅格场景，样品箱 A 位于 " + sim.boxes.A + "、B 位于 " + sim.boxes.B + "，搬运车在 " + sim.position + "，挡块在 " + sim.blocker + "。");
}

function render() {
    const p = sim.plan, fresh = sim.fresh(), executable = fresh && ["暂停", "已确认"].includes(sim.phase);
    $("scene-code").textContent = "EP " + String(sim.episode).padStart(2, "0") + "  /  场景版本 " + sim.sceneVersion;
    $("phase").textContent = timer === null ? sim.phase : "连续执行中";
    for (const b of ["A", "B"]) {
        const node = $("box-" + b);
        node.textContent = b + " 箱 · " + sim.boxes[b];
        node.setAttribute("aria-pressed", sim.target === b);
        node.disabled = Boolean(sim.carrying) || sim.phase === "已送达";
    }
    $("block-cell").textContent = sim.blocker;
    const next = sim.blocker === "D5" ? "B7" : "D5";
    $("move-block").textContent = "移至 " + next + (next === "D5" ? " 主通道" : " 侧边");
    $("move-block").disabled = next === sim.position || sim.phase === "已送达";
    $("plan-count").textContent = p ? p.actions.length : "—";
    $("actual-count").textContent = sim.receipts.length;
    $("plan").disabled = sim.phase === "已送达";
    $("confirm").disabled = !fresh || sim.phase !== "待确认";
    $("step").disabled = !executable || timer !== null;
    $("run").disabled = !executable;
    $("run").textContent = timer === null ? "连续执行" : "暂停";
    $("frame").max = p ? p.actions.length : 0;
    $("frame").disabled = !p;
    $("frame").value = frame;
    $("frame-label").textContent = p ? frame + " / " + p.actions.length : "—";
    const a = p && p.actions[frame - 1];
    $("frame-desc").textContent = p ?
        (fresh ? "" : "旧场景计划 · ") + (a ? verbs[a.kind] + "  " + a.from + " → " + a.to : "起点 " + p.start) + "  ·  当前车位 " + sim.position : "生成计划后可以查看各步预演。";
    $("message").textContent = notice;
    $("receipt-summary").textContent = "仅记录仿真器已经执行的动作；当前累计 " + sim.receipts.length + " 步。";
    const chooser = $("receipt-step");
    chooser.replaceChildren();
    for (const entry of sim.receipts.slice(-40)) {
        const opt = document.createElement("option");
        opt.value = entry.step;
        opt.textContent = "#" + entry.step + " " + verbs[entry.kind] + " " + entry.to;
        chooser.append(opt);
    }
    chooser.disabled = !sim.receipts.length;
    chooser.value = String(selectedReceipt);
    const r = sim.receipts.find(item => item.step === selectedReceipt);
    $("receipt-line").textContent = r ? r.id + "  ·  " + verbs[r.kind] + "  " + r.from + " → " + r.to +
        "  ·  载物 " + (r.carrying || "空") + "  ·  来源 " + r.planId + " / 场景 v" + r.sceneVersion : "尚未执行。滑动预演只改变预览帧。";
    paint();
    if (agent)
        agent.refresh();
}
$("board").addEventListener("click", event => {
    if (!geometry)
        return;
    const rect = $("board").getBoundingClientRect(), { sx, sy, l, t } = geometry;
    const x = Math.floor((event.clientX - rect.left - l) / sx), y = Math.floor((event.clientY - rect.top - t) / sy);
    if (x < 0 || x >= WIDTH || y < 0 || y >= ROWS.length)
        return;
    const cell = cellName(x, y);
    for (const b of ["A", "B"])
        if (sim.boxes[b] === cell) {
            if (b !== sim.target && !sim.carrying && sim.phase !== "已送达")
                choose(b);
            else {
                focus = sim.id("BOX-" + b);
                render();
            }
            return;
        }
    if (cell === sim.blocker) {
        focus = sim.id("SCENE");
        notice = "当前可移动挡块位于 " + cell + "。点击场景控制中的按钮可更换位置。";
        render();
    }
});
for (const b of ["A", "B"])
    $("box-" + b).addEventListener("click", () => choose(b));
$("move-block").addEventListener("click", () => {
    if (sim.moveBlocker()) {
        clearTimer();
        focus = sim.id("SCENE");
        frame = 0;
        notice = "挡块已移至 " + sim.blocker + "，旧计划已失效。请重新规划。";
        render();
    }
});
$("plan").addEventListener("click", () => {
    clearTimer();
    sim.planRoute();
    frame = 0;
    focus = sim.plan?.id || sim.id("SCENE");
    notice = sim.plan ? "已基于场景 v" + sim.sceneVersion + " 规划 " + sim.plan.actions.length + " 个动作。预演后可确认当前计划。" : sim.phase;
    render();
});
$("confirm").addEventListener("click", () => { if (sim.confirm()) {
    focus = sim.plan.id;
    notice = "当前版本的计划已确认，可以单步或连续执行。";
    render();
} });
$("step").addEventListener("click", step);
$("run").addEventListener("click", () => {
    if (timer !== null) {
        stop();
        return;
    }
    if (!sim.fresh() || !["已确认", "暂停"].includes(sim.phase))
        return;
    timer = setInterval(step, 420);
    notice = "仿真执行中，点击暂停可检查当前状态。";
    render();
});
$("frame").addEventListener("input", event => {
    frame = Number(event.target.value);
    focus = sim.plan.id;
    render();
});
$("receipt-step").addEventListener("change", event => {
    selectedReceipt = Number(event.target.value);
    const row = sim.receipts.find(r => r.step === selectedReceipt);
    if (row)
        focus = row.id;
    render();
});
$("reset").addEventListener("click", () => {
    clearTimer();
    sim.reset();
    frame = 0;
    focus = sim.id("BOX-B");
    selectedReceipt = 0;
    notice = "新一轮仿真已开始，目标为 B 箱。";
    render();
});
if (window.CaseReview)
    agent = CaseReview.mount({ domain: "embodied", getContext, focusEvidence,
        defaultRequest: "请核对当前搬运目标、挡块和计划。指出哪些步已实际执行、计划是否仍可执行，并引用相应的场景、计划或回执。" });
render();
if (typeof ResizeObserver !== "undefined")
    new ResizeObserver(paint).observe($("board").parentElement);
else
    window.addEventListener("resize", paint);
