"use strict";
(function () {
    const $ = id => document.getElementById(id);
    const frames = Photometry.readCsv(INPUT_CSV);
    const original = Photometry.reduce(frames, []);
    let currentFrame = "F06", selection = "FRAME-F06", tab = "curve", revision = 0;
    const excluded = new Set(), undo = [];
    const frameIds = frames.map(frame => frame.id);
    let anchor = currentFrame, selectedFrames = [currentFrame], rangeMode = false, waitingForEnd = false;
    const rail = DataEvidence.rail($("frame-choice"), frames.map(frame => ({
        id: frame.id, label: frame.id, description: frame.id + " · " + frame.minute + " min · " + frame.quality,
        flagged: frame.quality !== "OK"
    })), (id, extend) => selectFrame(id, extend));
    function between(first, last) {
        const endpoints = [frameIds.indexOf(first), frameIds.indexOf(last)].sort((a, b) => a - b);
        return frameIds.slice(endpoints[0], endpoints[1] + 1);
    }
    function selectFrame(id, extend = false) {
        if (extend || (rangeMode && waitingForEnd)) {
            selectedFrames = between(anchor, id);
            waitingForEnd = false;
        } else {
            selectedFrames = [id];
            anchor = id;
            waitingForEnd = rangeMode;
        }
        currentFrame = id;
        selection = "FRAME-" + id;
        $("action-note").textContent = "";
        draw();
    }
    function projectedReview() {
        return Photometry.projectSelection(frames, [...excluded], selectedFrames);
    }
    let surfaceEvents, numberDrawnAt = 0;
    function state() {
        return Photometry.context(frames, [...excluded], revision, selection, selectedFrames);
    }
    function model() { return Photometry.reduce(frames, [...excluded]); }
    function percent(value) { return value === null ? "无法计算" : (value > 0 ? "+" : "") + value.toFixed(3) + "%"; }
    function exposureCount(r) { return "窗内 " + r.nIn + " 帧 / 窗外 " + r.nOut + " 帧"; }
    function drawGraph() {
        if (tab !== "curve")
            return;
        const width = $("curve").clientWidth || 600;
        const svg = Photometry.chart(model(), { width, height: width < 470 ? 245 : 295, selected: currentFrame,
            showMeans: $("show-means").checked, initialMean: original.meanIn });
        const parsed = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
        $("curve").replaceChildren(document.importNode(parsed, true));
        for (const mark of $("curve").querySelectorAll("g[data-frame]")) {
            const selected = selectedFrames.includes(mark.dataset.frame);
            mark.setAttribute("aria-pressed", String(selected));
            mark.setAttribute("tabindex", mark.dataset.frame === currentFrame ? "0" : "-1");
            mark.classList.toggle("in-range", selectedFrames.length > 1 && selected);
        }
        numberDrawnAt = width;
    }
    function describe(ctx, result) {
        const entry = ctx.evidence.find(e => e.id === selection);
        if (selection.startsWith("FRAME-")) {
            return entry.label + " 在 frames.csv 的数据行可复查；" + entry.target_e + " ÷ " + entry.reference_e +
                " = " + (entry.target_e / entry.reference_e).toFixed(3) + "。本次修订" + (entry.adopted ? "采用" : "排除") + "该行。";
        }
        if (selection === "STEP-READ")
            return "frames.csv 共 " + frames.length + " 条原始曝光记录。点帧号可检查电子计数、观测时间与原始标志。";
        if (selection === "STEP-RATIO")
            return "analysis.js 逐帧以目标电子数除以同时刻参照星电子数，所有帧保留原始计数。";
        if (selection === "ART-CURVE")
            return "lightcurve.svg 由当前归算结果生成。虚线连到排除点，曲线仍保留原始观测位置。";
        if (selection === "ART-SUMMARY")
            return "summary.csv 按当前采用范围生成；" + exposureCount(result) + "，本次深度为 " + percent(result.depth) + "。";
        if (selection === "CHECK-FLAGS")
            return result.flags.length
                ? "检查项定位到 " + result.flags.join("、") + "。这些曝光带 COSMIC 原始标志，仍参与当前结果；可在曝光复核中排除后重算。"
                : "当前采用集合中已经没有带 COSMIC 标志的曝光，原始标志仍保存在 frames.csv。";
        return "当前" + exposureCount(result) + "。两个窗口都存在有效曝光并且窗外均值可作分母时，才能给出估计深度。";
    }
    function draw() {
        const r = model(), ctx = state();
        const point = r.points.find(p => p.id === currentFrame);
        $("version").textContent = "审阅 r" + revision;
        $("compare-meta").textContent = "当前保留 " + (r.nIn + r.nOut) + " / " + frames.length + " 帧";
        const batch = selectedFrames.length > 1;
        const points = r.points.filter(p => selectedFrames.includes(p.id));
        const edit = projectedReview();
        rail.update(currentFrame, { range: selectedFrames, excluded: [...excluded] });
        $("clear-range").hidden = !batch;
        $("current-mean").hidden = !$("show-means").checked || r.meanIn === null;
        $("initial-mean").hidden = $("current-mean").hidden || Math.abs(r.meanIn - original.meanIn) < 1e-9;
        $("undo-change").hidden = !undo.length;
        $("point-mode").setAttribute("aria-pressed", String(!rangeMode));
        $("range-mode").setAttribute("aria-pressed", String(rangeMode));
        $("brush-hint").textContent = rangeMode ? (waitingForEnd ? "再点一个终点，或在图上横拖" : "点选起点和终点，或在图上横拖") : "横拖曲线或按 Shift 选择多帧";
        $("sample-title").textContent = batch ? selectedFrames[0] + " – " + selectedFrames.at(-1) : currentFrame;
        $("to-sample").textContent = batch ? "复核 " + selectedFrames.length + " 帧选区" : "复核 " + currentFrame;
        const flagged = points.filter(p => p.quality !== "OK");
        $("frame-status").textContent = batch
            ? selectedFrames.length + " 帧选区 · " + flagged.length + " 帧带质量标志"
            : (point.quality === "OK" ? "OK · 常规曝光" : "COSMIC · 注入的污染帧") + " · " + (point.used ? "已采用" : "已排除");
        $("frame-status").classList.toggle("warn", flagged.some(p => p.used));
        $("target-label").textContent = batch ? "目标总计数" : "目标计数";
        $("reference-label").textContent = batch ? "参照总计数" : "参照计数";
        $("ratio-label").textContent = batch ? "平均相对通量" : "相对通量";
        $("time-label").textContent = batch ? "时间范围" : "距中心时间";
        $("target").textContent = points.reduce((sum, p) => sum + p.target, 0).toLocaleString("en-US") + " e⁻";
        $("reference").textContent = points.reduce((sum, p) => sum + p.reference, 0).toLocaleString("en-US") + " e⁻";
        $("ratio").textContent = (points.reduce((sum, p) => sum + p.ratio, 0) / points.length).toFixed(3);
        $("minute").textContent = (batch ? points[0].minute + "…" + points.at(-1).minute : point.minute) + " min";
        $("now-depth").textContent = percent(r.depth);
        $("next-depth").textContent = percent(edit.result.depth);
        const verb = edit.restore ? "恢复" : "排除";
        $("forecast-detail").textContent = verb + (batch ? "选区内 " + edit.count + " 帧" : " " + currentFrame) + " 后，" + exposureCount(edit.result) + "。";
        $("toggle").textContent = verb + (batch ? " " + edit.count + " 帧" : " " + currentFrame) + "并重算";
        $("check-flags").classList.toggle("warn", !!r.flags.length);
        $("check-flags").setAttribute("aria-pressed", String(selection === "CHECK-FLAGS"));
        $("check-cover").setAttribute("aria-pressed", String(selection === "CHECK-COVER"));
        $("check-flags").querySelector("span").textContent = r.flags.length ? "待复核 · " + r.flags.join("、") : "通过";
        $("check-cover").querySelector("span").textContent = r.depth === null ? "缺有效样本" : "通过";
        $("depth0").textContent = percent(original.depth);
        $("count0").textContent = exposureCount(original);
        $("depth1").textContent = percent(r.depth);
        $("count1").textContent = exposureCount(r);
        $("csv-content").textContent = Photometry.summary(r);
        const files = { curve: ["lightcurve.svg", "下载当前曲线", "examples/lightcurve.svg"], summary: ["summary.csv", "下载当前汇总", "examples/summary.csv"], input: ["frames.csv", "下载原始 CSV", "frames.csv"] };
        $("artifact-title").textContent = files[tab][0];
        $("download").textContent = files[tab][1];
        $("baseline-file").href = files[tab][2];
        $("baseline-file").textContent = tab === "input" ? "打开原始文件" : "打开初版产物";
        for (const name of Object.keys(files)) {
            $(name + "-panel").hidden = tab !== name;
            $("tab-" + name).setAttribute("aria-pressed", String(tab === name));
        }
        for (const button of $("steps").querySelectorAll("button"))
            button.setAttribute("aria-pressed", String(button.dataset.id === selection));
        $("evidence-detail").textContent = describe(ctx, r);
        for (const row of $("frame-rows").children)
            row.classList.toggle("sel", selectedFrames.includes(row.dataset.frame));
        drawGraph();
        surfaceEvents?.refresh();
    }
    function focusEvidence(id) {
        if (!state().evidence.some(e => e.id === id))
            return false;
        selection = id;
        if (id.startsWith("FRAME-"))
            currentFrame = id.slice(6);
        if (id === "ART-SUMMARY")
            tab = "summary";
        if (id === "ART-CURVE")
            tab = "curve";
        if (id === "STEP-READ" || id === "STEP-RATIO")
            tab = "input";
        if (id === "CHECK-FLAGS") {
            const remaining = model().flags;
            if (remaining.length)
                currentFrame = remaining[0];
        }
        selectedFrames = [currentFrame];
        anchor = currentFrame;
        waitingForEnd = false;
        $("action-note").textContent = id === "CHECK-FLAGS"
            ? (model().flags.length ? "已定位到仍参与归算的带标志曝光。" : "当前采用集合已通过标志检查。")
            : "";
        draw();
        return true;
    }
    for (const frame of frames) {
        const tr = document.createElement("tr");
        tr.dataset.frame = frame.id;
        const td = document.createElement("td"), button = document.createElement("button");
        button.type = "button";
        button.textContent = frame.id;
        button.addEventListener("click", event => selectFrame(frame.id, event.shiftKey));
        td.append(button);
        tr.append(td);
        for (const value of [frame.minute, frame.target, frame.reference, frame.quality]) {
            const cell = document.createElement("td");
            cell.textContent = value;
            tr.append(cell);
        }
        $("frame-rows").append(tr);
    }
    function applyReview(restore) {
        const before = model(), edit = Photometry.projectSelection(frames, [...excluded], selectedFrames, restore);
        if (!edit.count) return edit.restore ? "选中曝光已全部采用。" : "选中曝光已全部排除。";
        undo.push({ excluded: [...excluded], frames: [...selectedFrames], current: currentFrame, anchor });
        excluded.clear();
        for (const id of edit.next) excluded.add(id);
        revision++;
        selection = "FRAME-" + currentFrame;
        draw();
        $("action-note").textContent = (edit.restore ? "已恢复 " : "已排除 ") + edit.count + " 帧。深度 " + percent(before.depth) + " → " + percent(edit.result.depth);
        return $("action-note").textContent;
    }
    $("toggle").addEventListener("click", () => applyReview());
    $("undo-change").addEventListener("click", () => {
        const last = undo.pop();
        if (!last) return;
        excluded.clear();
        for (const id of last.excluded) excluded.add(id);
        selectedFrames = last.frames;
        currentFrame = last.current;
        anchor = last.anchor;
        selection = "FRAME-" + currentFrame;
        waitingForEnd = false;
        revision++;
        draw();
        $("action-note").textContent = "已撤销上次操作，当前深度 " + percent(model().depth);
        if (!undo.length) $("toggle").focus();
    });
    $("clear-range").addEventListener("click", () => {
        waitingForEnd = false;
        selectFrame(currentFrame);
        rail.focus(currentFrame);
    });
    for (const [id, range] of [["point-mode", false], ["range-mode", true]]) {
        $(id).addEventListener("click", () => {
            rangeMode = range;
            waitingForEnd = false;
            if (!range) selectedFrames = [currentFrame];
            anchor = currentFrame;
            draw();
        });
    }
    $("show-means").addEventListener("change", draw);
    const curve = $("curve"), brush = $("brush-box");
    let start = null, dragging = false, suppressClick = false;
    curve.addEventListener("pointerdown", event => {
        if (!event.isPrimary || event.button !== 0) return;
        start = { x: event.clientX, y: event.clientY, id: event.pointerId };
        dragging = false;
        suppressClick = false;
    });
    curve.addEventListener("pointermove", event => {
        if (!start || event.pointerId !== start.id) return;
        const dx = event.clientX - start.x, dy = event.clientY - start.y;
        if (!dragging && Math.abs(dx) < 6) return;
        if (!dragging && Math.abs(dx) < Math.abs(dy)) return;
        dragging = true;
        if (event.isTrusted && !curve.hasPointerCapture(event.pointerId)) curve.setPointerCapture(event.pointerId);
        const rect = curve.getBoundingClientRect();
        const x = Math.max(rect.left, Math.min(rect.right, event.clientX));
        brush.hidden = false;
        brush.style.left = Math.min(start.x, x) - rect.left + "px";
        brush.style.width = Math.abs(start.x - x) + "px";
    });
    curve.addEventListener("pointerup", event => {
        if (!start || event.pointerId !== start.id) return;
        if (dragging) {
            const lo = Math.min(start.x, event.clientX), hi = Math.max(start.x, event.clientX);
            const marks = [...curve.querySelectorAll("g[data-frame]")].filter(mark => {
                const rect = mark.querySelector("circle").getBoundingClientRect();
                return rect.left + rect.width / 2 >= lo && rect.left + rect.width / 2 <= hi;
            });
            if (marks.length) {
                selectedFrames = marks.map(mark => mark.dataset.frame);
                anchor = event.clientX < start.x ? selectedFrames.at(-1) : selectedFrames[0];
                currentFrame = event.clientX < start.x ? selectedFrames[0] : selectedFrames.at(-1);
                selection = "FRAME-" + currentFrame;
                waitingForEnd = false;
                $("action-note").textContent = "";
                draw();
            }
            suppressClick = true;
        }
        brush.hidden = true;
        start = null;
        dragging = false;
    });
    curve.addEventListener("pointercancel", () => { start = null; dragging = false; brush.hidden = true; });
    curve.addEventListener("pointerleave", () => { if (!dragging) start = null; });
    curve.addEventListener("click", event => {
        if (suppressClick) { suppressClick = false; return; }
        const mark = event.target.closest("[data-frame]");
        if (mark) selectFrame(mark.dataset.frame, event.shiftKey);
    });
    curve.addEventListener("keydown", event => {
        const mark = event.target.closest("[data-frame]");
        if (!mark) return;
        const index = frameIds.indexOf(mark.dataset.frame);
        const movement = { ArrowLeft: Math.max(0, index - 1), ArrowRight: Math.min(frameIds.length - 1, index + 1), Home: 0, End: frameIds.length - 1 };
        const id = Object.hasOwn(movement, event.key) ? frameIds[movement[event.key]]
            : ["Enter", " "].includes(event.key) ? mark.dataset.frame : null;
        if (!id) return;
        event.preventDefault();
        selectFrame(id, event.shiftKey);
        curve.querySelector('[data-frame="' + currentFrame + '"]').focus();
    });
    for (const [button, id] of [["tab-curve", "ART-CURVE"], ["tab-summary", "ART-SUMMARY"], ["tab-input", "STEP-READ"],
        ["check-flags", "CHECK-FLAGS"], ["check-cover", "CHECK-COVER"]]) {
        $(button).addEventListener("click", () => focusEvidence(id));
    }
    $("steps").addEventListener("click", event => { if (event.target.dataset.id)
        focusEvidence(event.target.dataset.id); });
    $("download").addEventListener("click", () => {
        const result = model(), selected = $("artifact-title").textContent;
        const body = tab === "input" ? INPUT_CSV : tab === "summary" ? Photometry.summary(result) : Photometry.chart(result) + "\n";
        const url = URL.createObjectURL(new Blob([body], { type: tab === "curve" ? "image/svg+xml" : "text/csv;charset=utf-8" }));
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = tab === "input" ? selected : "r" + revision + "-" + selected;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
    });
    draw();
    // Init after the page has established its selected file and review snapshot.
    function revealCitation(id) {
        if (!focusEvidence(id))
            return false;
        const target = id.startsWith("FRAME-") ? $("frame-choice").querySelector('[data-observation="' + currentFrame + '"]')
            : id === "CHECK-FLAGS" ? $("check-flags")
                : id === "CHECK-COVER" ? $("check-cover")
                    : document.querySelector('#steps [data-id="' + id + '"]');
        if (target)
            target.focus();
        return true;
    }
    surfaceEvents = DomainSurfaces.register({
        domain:"science", getContext:state, focusEvidence:revealCitation,
        commands:[
            {name:"exposure", description:"定位曝光帧，例如 /exposure F06", run(input) {
                const frame = input.toUpperCase();
                return revealCitation("FRAME-" + frame) ? "已定位曝光 " + frame + "。" : "请输入 F01 至 F12 的曝光编号。";
            }},
            {name:"exclude", description:"排除选中曝光并重新归算", run:() => applyReview(false)},
            {name:"restore", description:"重新采用选中曝光并归算", run:() => applyReview(true)}
        ]
    });
    if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(() => { if (tab === "curve" && $("curve").clientWidth !== numberDrawnAt)
            drawGraph(); }).observe($("curve"));
    }
    else
        window.addEventListener("resize", drawGraph);
})();
