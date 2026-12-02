"use strict";
(function () {
    const $ = id => document.getElementById(id);
    const frames = Photometry.readCsv(INPUT_CSV);
    const original = Photometry.reduce(frames, []);
    let currentFrame = "F06", selection = "FRAME-F06", tab = "curve", revision = 0;
    const excluded = new Set();
    let handoff, numberDrawnAt = 0;
    function state() {
        return Photometry.context(frames, [...excluded], revision, selection);
    }
    function model() { return Photometry.reduce(frames, [...excluded]); }
    function percent(value) { return value === null ? "无法计算" : value.toFixed(3) + " %"; }
    function exposureCount(r) { return "窗内 " + r.nIn + " 帧 / 窗外 " + r.nOut + " 帧"; }
    function drawGraph() {
        if (tab !== "curve")
            return;
        const width = $("curve").clientWidth || 600;
        const svg = Photometry.chart(model(), { width, height: width < 470 ? 245 : 275, selected: currentFrame });
        const parsed = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
        $("curve").replaceChildren(document.importNode(parsed, true));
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
        $("frame-choice").value = currentFrame;
        $("frame-status").textContent = (point.quality === "OK" ? "OK · 常规曝光" : "COSMIC · 教学注入的污染帧") + " · " + (point.used ? "已采用" : "已排除");
        $("frame-status").classList.toggle("warn", point.quality !== "OK" && point.used);
        $("target").textContent = point.target + " e⁻";
        $("reference").textContent = point.reference + " e⁻";
        $("ratio").textContent = point.ratio.toFixed(3);
        $("minute").textContent = point.minute + " min";
        $("toggle").textContent = point.used ? "排除此曝光并重算" : "恢复此曝光并重算";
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
            row.classList.toggle("sel", row.dataset.frame === currentFrame);
        drawGraph();
        handoff?.refresh();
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
        $("action-note").textContent = id === "CHECK-FLAGS"
            ? (model().flags.length ? "已定位到仍参与归算的带标志曝光。" : "当前采用集合已通过标志检查。")
            : "";
        draw();
        return true;
    }
    for (const frame of frames) {
        const option = document.createElement("option");
        option.value = frame.id;
        option.textContent = frame.id + " · " + frame.minute + " min";
        $("frame-choice").append(option);
        const tr = document.createElement("tr");
        tr.dataset.frame = frame.id;
        const td = document.createElement("td"), button = document.createElement("button");
        button.type = "button";
        button.textContent = frame.id;
        button.addEventListener("click", () => focusEvidence("FRAME-" + frame.id));
        td.append(button);
        tr.append(td);
        for (const value of [frame.minute, frame.target, frame.reference, frame.quality]) {
            const cell = document.createElement("td");
            cell.textContent = value;
            tr.append(cell);
        }
        $("frame-rows").append(tr);
    }
    $("toggle").addEventListener("click", () => {
        const before = model(), wasExcluded = excluded.has(currentFrame);
        if (wasExcluded)
            excluded.delete(currentFrame);
        else
            excluded.add(currentFrame);
        revision++;
        selection = "FRAME-" + currentFrame;
        draw();
        $("action-note").textContent = currentFrame + " " + (wasExcluded ? "已恢复" : "已排除") + "，深度 " + percent(before.depth) + " → " + percent(model().depth) + "。";
    });
    $("frame-choice").addEventListener("change", e => focusEvidence("FRAME-" + e.target.value));
    $("curve").addEventListener("click", e => { const mark = e.target.closest("[data-frame]"); if (mark)
        focusEvidence("FRAME-" + mark.dataset.frame); });
    $("curve").addEventListener("keydown", e => {
        const mark = e.target.closest("[data-frame]");
        if (mark && ["Enter", " "].includes(e.key)) {
            e.preventDefault();
            focusEvidence("FRAME-" + mark.dataset.frame);
            $("frame-choice").focus();
        }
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
        const target = id.startsWith("FRAME-") ? $("frame-choice")
            : id === "CHECK-FLAGS" ? $("check-flags")
                : id === "CHECK-COVER" ? $("check-cover")
                    : document.querySelector('#steps [data-id="' + id + '"]');
        if (target)
            target.focus();
        return true;
    }
    handoff = CaseReview.mount({ domain: "science", getContext: state, focusEvidence: revealCitation,
        defaultRequest: "复核当前恒星测光交付，比较初版和这次修订，引用具体曝光与汇总文件说明深度变化。" });
    if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(() => { if (tab === "curve" && $("curve").clientWidth !== numberDrawnAt)
            drawGraph(); }).observe($("curve"));
    }
    else
        window.addEventListener("resize", drawGraph);
})();
