// The browser and the command-line reproducer use the same reduction and output routines.
(function (root) {
    "use strict";
    const HEADER = "frame,minute,target_e,reference_e,quality";
    function readCsv(source) {
        const [header, ...rows] = source.trim().split(/\r?\n/);
        if (header !== HEADER)
            throw new Error("采样表列名不符");
        const seen = new Set();
        let previous = -Infinity;
        return rows.map(line => {
            const cells = line.split(",");
            const [id, rawMinute, rawTarget, rawReference, quality] = cells;
            const minute = Number(rawMinute), target = Number(rawTarget), reference = Number(rawReference);
            if (cells.length !== 5 || !/^F\d{2}$/.test(id) || seen.has(id) || !["OK", "COSMIC"].includes(quality)
                || ![rawMinute, rawTarget, rawReference].every(s => s.trim().length)
                || ![minute, target, reference].every(Number.isFinite) || minute <= previous || reference <= 0 || target < 0) {
                throw new Error("无效曝光行");
            }
            previous = minute;
            seen.add(id);
            return { id, minute, target, reference, quality };
        });
    }
    function reduce(frames, excluded) {
        const mask = new Set(excluded);
        if (mask.size !== excluded.length || [...mask].some(id => !frames.some(f => f.id === id))) {
            throw new Error("复核标记包含重复或未知帧");
        }
        const points = frames.map(f => ({
            ...f, ratio: f.target / f.reference, inside: Math.abs(f.minute) <= 25, used: !mask.has(f.id)
        }));
        const accepted = points.filter(p => p.used);
        const inside = accepted.filter(p => p.inside), outside = accepted.filter(p => !p.inside);
        const mean = entries => entries.length ? entries.reduce((sum, p) => sum + p.ratio, 0) / entries.length : null;
        const meanIn = mean(inside), meanOut = mean(outside);
        const depth = meanIn !== null && meanOut > 0 ? 100 * (1 - meanIn / meanOut) : null;
        return { points, depth, meanIn, meanOut, nIn: inside.length, nOut: outside.length,
            flags: accepted.filter(p => p.quality !== "OK").map(p => p.id) };
    }
    // Project the same edit that Apply will make, so null depth and mixed selections are handled identically.
    function projectSelection(frames, excluded, ids, requestedRestore) {
        const next = new Set(excluded);
        const restore = requestedRestore ?? (ids.length > 0 && ids.every(id => next.has(id)));
        for (const id of ids) {
            if (restore) next.delete(id);
            else next.add(id);
        }
        return { next, restore, count: Math.abs(next.size - excluded.length), result: reduce(frames, [...next]) };
    }
    function summary(result) {
        const fmt = n => n === null ? "" : n.toFixed(6);
        return "used_in,used_out,mean_relative_flux_in,mean_relative_flux_out,depth_percent\n"
            + [result.nIn, result.nOut, fmt(result.meanIn), fmt(result.meanOut), fmt(result.depth)].join(",") + "\n";
    }
    function context(frames, excluded = [], revision = 0, selection = "FRAME-F06", selectedRange = []) {
        const r = reduce(frames, excluded);
        const evidence = r.points.map(p => ({ id: "FRAME-" + p.id, label: "曝光 " + p.id, minute: p.minute,
            target_e: p.target, reference_e: p.reference, quality: p.quality, adopted: p.used }));
        evidence.push({ id: "STEP-READ", label: "读取原始测光表", file: "frames.csv", rows: frames.length }, { id: "STEP-RATIO", label: "计算相对通量", expression: "target_e / reference_e" }, { id: "ART-CURVE", label: "lightcurve.svg", points: frames.length, excluded: [...excluded].sort() }, { id: "ART-SUMMARY", label: "summary.csv", csv: summary(r) }, { id: "CHECK-FLAGS", label: "标志曝光复核", passing: r.flags.length === 0, remaining: r.flags }, { id: "CHECK-COVER", label: "内外窗覆盖", passing: r.depth !== null, usedIn: r.nIn, usedOut: r.nOut });
        return { schema: "science-review/v1", runId: "LC-DEMO-01", source: "本地教学合成的差分测光序列",
            revision, selection, ...(selectedRange.length > 1 ? { selectedRange: [...selectedRange] } : {}),
            excluded: [...excluded].sort(), evidence };
    }
    function chart(result, options = {}) {
        const width = Math.max(285, Math.round(options.width || 640));
        const height = options.height || 285, left = 49, right = width - 19, top = 22, bottom = height - 40;
        const X = t => left + (right - left) * (t + 58) / 116;
        const Y = v => bottom - (bottom - top) * (v - 0.95) / 0.23;
        const lines = [];
        const pointPos = (x, y) => x.toFixed(2) + "," + y.toFixed(2);
        lines.push('<svg xmlns="http://www.w3.org/2000/svg" role="group" aria-label="差分测光序列，逐帧可选择" viewBox="0 0 ' + width + ' ' + height + '" font-family="sans-serif" font-size="12">');
        lines.push('<rect width="100%" height="100%" fill="#fbfbff"/>');
        lines.push('<rect x="' + X(-25) + '" y="' + top + '" width="' + (X(25) - X(-25)) + '" height="' + (bottom - top) + '" fill="#eeeafe"/>');
        lines.push('<text x="' + (X(-25) + 5) + '" y="' + (top + 13) + '" fill="#665897">凌星窗口</text>');
        for (const tick of [0.96, 1.00, 1.05, 1.10, 1.15]) {
            const y = Y(tick);
            lines.push('<line x1="' + left + '" y1="' + y + '" x2="' + right + '" y2="' + y + '" stroke="' + (tick === 1.0 ? '#a4a1b8' : '#dedeea') + '" stroke-dasharray="3 4"/>');
            lines.push('<text x="' + (left - 6) + '" y="' + (y + 4) + '" fill="#52566c" text-anchor="end">' + tick.toFixed(2) + '</text>');
        }
        for (const tick of [-55, -25, 0, 25, 55]) {
            lines.push('<text x="' + X(tick) + '" y="' + (bottom + 14) + '" fill="#52566c" text-anchor="middle">' + tick + '</text>');
        }
        lines.push('<text x="' + left + '" y="13" fill="#424557">相对通量</text>');
        lines.push('<text x="' + ((left + right) / 2) + '" y="' + (height - 4) + '" fill="#424557" text-anchor="middle">距凌星中心的时间 / min</text>');
        for (let i = 1; i < result.points.length; i++) {
            const a = result.points[i - 1], b = result.points[i];
            const style = a.used && b.used ? 'stroke="#5654a1"' : 'stroke="#a9a8bb" stroke-dasharray="3 4"';
            lines.push('<line x1="' + X(a.minute) + '" y1="' + Y(a.ratio) + '" x2="' + X(b.minute) + '" y2="' + Y(b.ratio) + '" ' + style + ' stroke-width="2"/>');
        }
        if (options.showMeans && result.meanIn !== null) {
            const means = [{ value: result.meanIn, color: "#377968", dash: "7 3" }];
            if (Number.isFinite(options.initialMean) && Math.abs(result.meanIn - options.initialMean) > 1e-9)
                means.unshift({ value: options.initialMean, color: "#a76c33", dash: "2 4" });
            for (const m of means)
                lines.push('<line x1="' + X(-25) + '" x2="' + X(25) + '" y1="' + Y(m.value) + '" y2="' + Y(m.value) + '" stroke="' + m.color + '" stroke-width="2.3" stroke-dasharray="' + m.dash + '"/>');
        }
        for (const p of result.points) {
            const x = X(p.minute), y = Y(p.ratio), flagged = p.quality !== "OK", focus = p.id === options.selected;
            lines.push('<g data-frame="' + p.id + '" role="button" tabindex="0" aria-label="' + p.id + ' 相对通量 ' + p.ratio.toFixed(3) + '" style="cursor:pointer"><title>' + p.id + ' · ' + p.minute + ' min · ' + p.ratio.toFixed(3) + '</title>');
            lines.push('<circle cx="' + x + '" cy="' + y + '" r="12" fill="transparent"/>');
            if (focus)
                lines.push('<circle cx="' + x + '" cy="' + y + '" r="8" fill="none" stroke="#42267a" stroke-width="1.5"/>');
            if (!p.used)
                lines.push('<path d="M' + pointPos(x - 4, y - 4) + ' L' + pointPos(x + 4, y + 4) + ' M' + pointPos(x + 4, y - 4) + ' L' + pointPos(x - 4, y + 4) + '" fill="none" stroke="#b04b19" stroke-width="2.4"/>');
            else if (flagged)
                lines.push('<path d="M' + pointPos(x, y - 5) + ' L' + pointPos(x + 5, y + 4) + ' L' + pointPos(x - 5, y + 4) + ' Z" fill="#b75317"/>');
            else
                lines.push('<circle cx="' + x + '" cy="' + y + '" r="4" fill="#5654a1"/>');
            if (flagged)
                lines.push('<text x="' + (x + 10) + '" y="' + (y + 4) + '" fill="#8a3e15">' + p.id + '</text>');
            lines.push('</g>');
        }
        lines.push('</svg>');
        return lines.join('\n');
    }
    const api = { readCsv, reduce, projectSelection, summary, context, chart };
    if (typeof module !== "undefined" && module.exports)
        module.exports = api;
    else
        root.Photometry = api;
})(typeof window !== "undefined" ? window : globalThis);
