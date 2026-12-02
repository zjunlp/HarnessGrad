const el = id => document.getElementById(id);
const drafts = new Map();
let availability = null, busy = false, lastReply = null;

function draftId() { return [view.cast, view.pressure, view.variable].join("/"); }

function textNode(tag, value) { const node = document.createElement(tag); node.textContent = value; return node; }

const depthRail = DataEvidence.rail(el("layer"), cast().pressures.map(p => ({
    id: p, label: String(p), description: "选中 " + p + " dbar 的采样"
})), pressure => { view.pressure = pressure; render(); });

function updateChoice(group, value) {
    for (const button of el(group).querySelectorAll("button[data-value]"))
        button.setAttribute("aria-pressed", String(button.dataset.value === String(value)));
}

// A layer can change only the two intervals that touch it, and only if the other endpoint is used.
function toggleImpact(levels, variable) {
    const index = levels.indexOf(view.pressure);
    return [index - 1, index + 1].filter(i => i >= 0 && i < levels.length && decision(levels[i], variable).adopted).length;
}

function drawIntervals(levels, valid) {
    const intervals = levels.slice(1).map((end, i) => ({
        value: String(end), title: levels[i] + "–" + end, valid: valid.some(g => g.toDbar === end)
    }));
    const container = el("interval");
    // The same button keeps keyboard focus as long as the visible pressure window stays fixed.
    const key = levels.join("/");
    if (container.dataset.window !== key) {
        const choices = [{ value: "", title: "最大梯度" }, ...intervals];
        container.replaceChildren(...choices.map(choice => {
            const button = textNode("button", choice.title);
            button.type = "button";
            button.dataset.value = choice.value;
            return button;
        }));
        container.dataset.window = key;
    }
    for (const interval of intervals) {
        const button = container.querySelector('[data-value="' + interval.value + '"]');
        button.classList.toggle("excluded", !interval.valid);
        button.setAttribute("aria-label", interval.title + (interval.valid ? " dbar，梯度可用" : " dbar，缺少采用端点"));
        button.title = button.getAttribute("aria-label");
    }
    updateChoice("interval", view.intervalEnd ?? "");
}

function workspaceEvidence() {
    const ctx = evidence();
    if (view.cast !== "reference" && el("ref-overlay").checked) {
        const i = CASTS.reference.pressures.indexOf(view.pressure), v = view.variable;
        const baseline = CASTS.reference[v][i];
        ctx.referenceComparison = {
            referenceProfileId: CASTS.reference.id, source: CASTS.reference.source,
            pressureDbar: view.pressure, variable: v, unit: VARIABLES[v].unit,
            observedValue: cast()[v][i], referenceValue: baseline, observedMinusReference: cast()[v][i] - baseline
        };
    }
    return ctx;
}

function inspectReference(ctx, sample, v) {
    const key = Object.keys(CASTS).find(k => CASTS[k].id === ctx.profile.id);
    if (!key)
        return;
    const historical = ctx.decisions.find(d => d.pressureDbar === sample.pressureDbar && d.variable === v);
    view.cast = key;
    view.variable = v;
    view.pressure = sample.pressureDbar;
    if (view.pressure > view.window)
        view.window = 1000;
    lastReply.referenceKey = draftId();
    lastReply.reference = "发送时的证据 · " + ctx.profile.id + " · 修订 " + ctx.revision + " · " + sample.pressureDbar + " dbar · " + v + " " +
        sample[v].toFixed(4) + " " + VARIABLES[v].unit + " · " + (historical?.adopted === false ? "暂不采用" : "采用") + (historical?.note ? " · " + historical.note : "");
    render();
    depthRail.focus(view.pressure);
}

function renderCitations(response) {
    const pre = el("reply-text"), original = el("original-selection");
    pre.replaceChildren();
    original.hidden = true;
    el("citation-detail").textContent = response.reference || "";
    if (!response.events || !response.snapshot) {
        pre.textContent = response.text;
        return;
    }
    const ctx = JSON.parse(response.snapshot), ids = new Map();
    for (const sample of ctx.samples)
        for (const v of ["CT", "SA"]) {
            ids.set(sample.evidenceIds[v], { sample, v });
        }
    const parts = response.text.split(/(\[[^\]\n]{1,64}\])/g);
    for (const part of parts) {
        const id = part.startsWith("[") && part.endsWith("]") ? part.slice(1, -1) : "";
        if (!ids.has(id)) {
            pre.append(document.createTextNode(part));
            continue;
        }
        const { sample, v } = ids.get(id), link = textNode("button", part);
        link.className = "citation";
        link.type = "button";
        link.addEventListener("click", () => inspectReference(ctx, sample, v));
        pre.append(link);
    }
    const selected = ctx.samples.find(s => s.pressureDbar === ctx.selectedPressureDbar);
    if (selected) {
        original.hidden = false;
        original.onclick = () => inspectReference(ctx, selected, ctx.variable);
    }
}

function renderAgent() {
    const provider = el("provider").value, name = provider === "codex" ? "Codex" : "Claude Code";
    const ready = availability && (provider === "codex" ? availability.codex_available : availability.claude_available);
    el("send").textContent = busy ? "等待 agent 返回…" : "发送给 " + name;
    el("send").disabled = busy;
    el("provider").disabled = busy;
    el("bridge-status").textContent = busy ? "请求已发送，正在等待所选引擎。" : ready ? "本地 CLI 可用，发送后调用。" :
        availability ? "本机未检测到所选 CLI。" : "离线可导出；在线调用需启动本地服务。";
    el("session-mode").textContent = availability ? "本地桥接模式" : "本地审阅模式";
    if (!lastReply) {
        el("reply").hidden = true;
        return;
    }
    el("reply").hidden = false;
    el("reply-title").textContent = lastReply.title;
    const now = JSON.stringify(workspaceEvidence());
    const stale = lastReply.snapshot && lastReply.snapshot !== now;
    el("reply-meta").textContent = [lastReply.meta, stale ? "当前选择或复核状态已改变，以下回复对应发送时的快照。" : ""].filter(Boolean).join(" · ");
    renderCitations(lastReply);
    const events = lastReply.events || [];
    el("event-detail").hidden = !events.length;
    el("events").replaceChildren(...events.map(e => textNode("li", e.type + " · " + e.label)));
}

function renderRows() {
    const data = cast();
    const rows = data.pressures.map((p, i) => {
        const row = document.createElement("tr"), cell = document.createElement("td");
        const button = textNode("button", String(p));
        button.type = "button";
        button.setAttribute("aria-label", "选中 " + p + " dbar");
        button.addEventListener("click", () => { if (p > view.window)
            view.window = 1000; view.pressure = p; render(); depthRail.focus(view.pressure); });
        cell.append(button);
        const flags = ["CT", "SA"].filter(v => !decision(p, v).adopted);
        row.append(cell, textNode("td", data.CT[i].toFixed(4)), textNode("td", data.SA[i].toFixed(4)), textNode("td", flags.length ? flags.join("、") + " 暂不采用" : "均采用"));
        return row;
    });
    el("observations").replaceChildren(...rows);
    const logs = review().history.slice().reverse().map(e => textNode("li", "r" + e.revision + " · " + e.pressureDbar + " dbar · " + e.variable + " · " + e.action + (e.note ? "　" + e.note : "")));
    el("history").replaceChildren(...(logs.length ? logs : [textNode("li", "本剖面尚无人工复核记录。")]));
}

function render() {
    const src = cast(), i = src.pressures.indexOf(view.pressure), v = view.variable, info = VARIABLES[v];
    const state = decision(view.pressure, v), levels = visiblePressures(), graph = view.chart === "profile";
    el("source").href = src.source;
    el("cast-id").textContent = src.id + "  /  TEOS-10";
    updateChoice("profile", view.cast);
    updateChoice("window", view.window);
    updateChoice("variable", v);
    depthRail.update(view.pressure, { hidden: src.pressures.filter(p => p > view.window),
        excluded: levels.filter(p => !decision(p, v).adopted) });
    el("layer-title").textContent = view.pressure + " dbar";
    el("to-sample").textContent = "审阅 " + view.pressure + " dbar";
    el("ref-overlay").disabled = view.cast === "reference";
    el("ref-overlay").parentElement.hidden = view.cast === "reference";
    el("ref-detail").hidden = view.cast === "reference" || !el("ref-overlay").checked;
    const reference = CASTS.reference[v][i];
    const delta = src[v][i] - reference;
    el("ref-detail").textContent = "参考 " + reference.toFixed(4) + " " + info.unit + "　·　差值 " + (delta > 0 ? "+" : "") + delta.toFixed(4);
    el("chart-title").textContent = graph ? "温盐压力剖面" : "温度–盐度关系";
    el("profile-view").setAttribute("aria-pressed", graph);
    el("ts-view").setAttribute("aria-pressed", !graph);
    el("chart-legend").textContent = graph ? "● 保守温度 CT　　 ■ 绝对盐度 Sₐ" : "横轴为绝对盐度，纵轴为保守温度";
    el("plot-hint").textContent = "点选采样点 · ↑ ↓ 切换压力层";
    el("point-count").textContent = levels.length + " 个可见层";
    el("rev").textContent = "修订 " + review().revision;
    el("ct-read").textContent = src.CT[i].toFixed(4);
    el("sa-read").textContent = src.SA[i].toFixed(4);
    const count = gradients(v).length, affected = toggleImpact(levels, v);
    const projected = count + (state.adopted ? -affected : affected);
    el("impact").textContent = "有效梯度　" + count + " / " + (levels.length - 1);
    el("decision-state").textContent = (state.adopted ? "排除此值后" : "恢复此值后") + "，" + v + " 将有 " + projected + " 个有效相邻区间。";
    el("gradient-count").textContent = v + " · " + count + " / " + (levels.length - 1) + " 个区间可用";
    const showHistory = lastReply?.referenceKey === draftId();
    el("historical-note").hidden = !showHistory;
    el("historical-note").textContent = showHistory ? lastReply.reference : "";
    el("toggle-qc").textContent = (state.adopted ? "排除" : "恢复") + " " + view.pressure + " dbar 的" + info.name;
    el("toggle-qc").classList.toggle("restore", !state.adopted);
    el("note").value = drafts.has(draftId()) ? drafts.get(draftId()) : state.note;
    el("save-state").textContent = drafts.has(draftId()) ? "草稿尚未保存" : "";
    const ctx = workspaceEvidence(), gs = ctx.computedGradients[v];
    const best = gs.reduce((best, g) => !best || Math.abs(g.value) > Math.abs(best.value) ? g : best, null);
    el("note-mark").textContent = state.note ? "已记录" : "";
    drawIntervals(levels, gs);
    const interval = ctx.selectedIntervalDbar;
    const selected = interval ? gs.find(g => g.toDbar === interval[1]) : best;
    if (selected) {
        const unit = ctx.units[v + "Gradient"];
        el("calc").textContent = selected.fromDbar + "–" + selected.toDbar + " dbar　" + (selected.value > 0 ? "+" : "") + selected.value.toFixed(5) + " " + unit;
        el("calc-detail").textContent = info.name + "在当前窗内有 " + gs.length + " 个有效相邻区间。" + (interval ? "当前显示手选区间。" : "显示绝对值最大的有符号压力梯度。");
    }
    else {
        el("calc").textContent = interval ? interval.join("–") + " dbar　端点已暂不采用" : "没有可用的相邻区间";
        el("calc-detail").textContent = info.name + "的区间端点需在当前窗内，且两端均采用。";
    }
    el("snapshot-caption").textContent = src.id + " · " + view.pressure + " dbar · " + v + " · 修订 " + ctx.revision + "。证据中包含 " + src.pressures.length + " 层原始观测及各变量的采用状态。";
    el("plot-tip").hidden = true;
    el("context").textContent = JSON.stringify(ctx, null, 2);
    renderRows();
    renderAgent();
    paintPlot();
}
const choiceActions = {
    interval(value) {
        view.intervalEnd = value ? Number(value) : null;
        if (view.intervalEnd !== null) view.pressure = view.intervalEnd;
    },
    profile(value) { view.cast = value; },
    variable(value) { view.variable = value; },
    window(value) {
        view.window = Number(value);
        if (view.intervalEnd > view.window) view.intervalEnd = null;
        const levels = visiblePressures();
        if (!levels.includes(view.pressure)) view.pressure = levels[levels.length - 1];
    }
};
for (const [id, change] of Object.entries(choiceActions)) {
    el(id).addEventListener("click", event => {
        const button = event.target.closest("button[data-value]");
        if (!button) return;
        change(button.dataset.value);
        render();
    });
}
el("ref-overlay").addEventListener("change", render);
for (const [id, value] of [["profile-view", "profile"], ["ts-view", "ts"]]) {
    el(id).addEventListener("click", () => { view.chart = value; render(); });
}
el("note").addEventListener("input", () => {
    const value = el("note").value;
    if (value !== decision(view.pressure, view.variable).note)
        drafts.set(draftId(), value);
    else
        drafts.delete(draftId());
    el("save-state").textContent = drafts.has(draftId()) ? "草稿尚未保存" : "";
});
el("save-note").addEventListener("click", () => {
    const value = el("note").value.trim(), old = decision(view.pressure, view.variable);
    drafts.delete(draftId());
    let saved = true;
    if (value !== old.note)
        saved = decide({ note: value }, value ? "保存复核意见" : "清除复核意见");
    render();
    el("save-state").textContent = saved ? "意见已保存" : "已保存在本页，可导出备份。";
});
el("toggle-qc").addEventListener("click", () => {
    const adopted = !decision(view.pressure, view.variable).adopted;
    const before = gradients(view.variable).length;
    const saved = decide({ adopted }, adopted ? "恢复采用" : "暂不采用");
    render();
    el("decision-state").textContent += " 当前窗有效区间 " + before + " → " + gradients(view.variable).length + "。";
    if (!saved)
        el("save-state").textContent = "仅在本页保存，可导出备份。";
});
el("export").addEventListener("click", () => {
    const data = workspaceEvidence(), content = JSON.stringify(data, null, 2) + "\n";
    const url = URL.createObjectURL(new Blob([content], { type: "application/json" })), a = document.createElement("a");
    a.href = url;
    a.download = data.profile.id + "-r" + data.revision + "-review.json";
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
});
el("provider").addEventListener("change", renderAgent);
el("send").addEventListener("click", async () => {
    if (busy)
        return;
    const provider = el("provider").value, name = provider === "codex" ? "Codex" : "Claude Code", request = el("request").value.trim();
    const ctx = workspaceEvidence(), snapshot = JSON.stringify(ctx);
    if (!request) {
        el("request").focus();
        el("bridge-status").textContent = "请填写交接请求。";
        return;
    }
    if (!availability || !(provider === "codex" ? availability.codex_available : availability.claude_available)) {
        lastReply = { title: "连接本地 " + name, text: availability ? "请安装所选 CLI 并在本机完成登录，随后刷新页面。" : "从工作区根目录运行 python3 HMI/prototype/server.py，再打开 http://127.0.0.1:8765/。也可以直接导出本次证据 JSON。", meta: "尚未发送模型请求" };
        renderAgent();
        return;
    }
    busy = true;
    lastReply = null;
    renderAgent();
    const meta = ctx.profile.id + " · " + ctx.selectedPressureDbar + " dbar · " + ctx.variable + " · 修订 " + ctx.revision;
    try {
        const resp = await fetch("/api/" + provider, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ request, context: ctx }) });
        const data = await resp.json();
        if (!resp.ok)
            throw new Error(data.error || "桥接请求失败。");
        if (data.provider !== provider || typeof data.text !== "string" || !data.text.trim())
            throw new Error("桥接未返回有效的模型正文。");
        lastReply = { title: name + " 的复核意见", text: data.text, meta, snapshot, events: Array.isArray(data.events) ? data.events : [] };
    }
    catch (err) {
        lastReply = { title: "调用未完成", text: err.message, meta, snapshot };
    }
    finally {
        busy = false;
        renderAgent();
    }
});
async function loadStatus() {
    if (!["http:", "https:"].includes(location.protocol))
        return;
    try {
        const response = await fetch("/api/status");
        if (response.ok) {
            const s = await response.json();
            if (typeof s.codex_available === "boolean")
                availability = s;
        }
    }
    catch (_) { }
    renderAgent();
}
const previewParams = new URLSearchParams(location.search);
const previewPressure = Number(previewParams.get("pressure"));
if (cast().pressures.includes(previewPressure)) view.pressure = previewPressure;
if (previewParams.get("reference") === "off") el("ref-overlay").checked = false;
render();
if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(paintPlot).observe(el("canvasbox"));
}
else {
    window.addEventListener("resize", paintPlot);
}
loadStatus();
