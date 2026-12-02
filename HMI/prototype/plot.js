const canvas = document.getElementById("plot");
const plotTip = document.getElementById("plot-tip");
let positions = [];
let profileLanes = [];

function paintPlot() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const scale = window.devicePixelRatio || 1;
    const pixels = [Math.round(w * scale), Math.round(h * scale)];
    if (canvas.width !== pixels[0]) canvas.width = pixels[0];
    if (canvas.height !== pixels[1]) canvas.height = pixels[1];
    const g = canvas.getContext("2d");
    if (!g) return;
    g.setTransform(scale, 0, 0, scale, 0, 0);
    g.clearRect(0, 0, w, h);

    const small = w < 485;
    const left = small ? 38 : 54, right = w - (small ? 9 : 15);
    const top = small ? 43 : 46, bottom = h - (view.chart === "profile" ? 29 : 43);
    const selected = view.pressure, levels = visiblePressures();
    const current = cast(), ref = CASTS.reference;
    const overlay = view.cast !== "reference" && document.getElementById("ref-overlay").checked;
    const ink = "#f4fafb", axis = "#b4c9d2", grid = "#33515f", reference = "#cfdae1";
    const temp = "#ffb974", salt = "#61e5ce", missing = "#a9b9c2";
    const surface = "#102e3b", guide = "#92aaa9", selectedBg = "#e1f5ed";
    const numberFont = '"IBM Plex Mono", "DejaVu Sans Mono", monospace';
    const textFont = '"Instrument Sans", "Noto Sans CJK SC", sans-serif';
    const pressureY = p => top + (bottom - top) * p / view.window;
    positions = [];
    profileLanes = [];

    function path(x, y, endX, endY, color, width = 1, dash = []) {
        g.beginPath();
        g.strokeStyle = color;
        g.lineWidth = width;
        g.setLineDash(dash);
        g.moveTo(x, y);
        g.lineTo(endX, endY);
        g.stroke();
        g.setLineDash([]);
    }
    function box(x, y, width, height, radius, fill) {
        g.beginPath();
        g.roundRect(x, y, width, height, radius);
        g.fillStyle = fill;
        g.fill();
    }
    function text(value, x, y, color = axis, align = "center", size = 12, weight = 450, font = numberFont) {
        g.font = weight + " " + size + "px " + font;
        g.textAlign = align;
        g.textBaseline = "middle";
        g.fillStyle = color;
        g.fillText(String(value), x, y);
    }
    function mark(point, color, square, selectedLayer, active) {
        const {x, y, good} = point;
        if (selectedLayer) {
            g.beginPath();
            g.arc(x, y, active ? 8.2 : 6.0, 0, Math.PI * 2);
            g.fillStyle = surface;
            g.fill();
            g.strokeStyle = active ? ink : color;
            g.lineWidth = active ? 2 : 1.4;
            g.stroke();
        }
        if (!good) {
            path(x - 3, y - 3, x + 3, y + 3, missing, 2);
            path(x - 3, y + 3, x + 3, y - 3, missing, 2);
            return;
        }
        g.beginPath();
        if (square) g.rect(x - 3.1, y - 3.1, 6.2, 6.2);
        else g.arc(x, y, 3.6, 0, Math.PI * 2);
        g.fillStyle = color;
        g.fill();
    }
    function trace(points, color, square, active) {
        g.lineJoin = "round";
        g.lineCap = "round";
        for (let i = 1; i < points.length; i++) {
            const a = points[i - 1], b = points[i], good = a.good && b.good;
            path(a.x, a.y, b.x, b.y, good ? color : missing, good ? (active ? 2.9 : 2.3) : 1.35, good ? [] : [2, 5]);
        }
        for (const point of points) {
            mark(point, color, square, point.p === selected, active);
        }
        positions.push(...points);
    }
    function referenceTrace(points, chosen, actual) {
        if (!overlay) return;
        for (let i = 1; i < points.length; i++) {
            const a = points[i - 1], b = points[i];
            path(a.x, a.y, b.x, b.y, reference, 1.55, [6, 4]);
        }
        if (!chosen || Math.hypot(chosen.x - actual.x, chosen.y - actual.y) < 13) return;
        // A hollow diamond marks the reference observation on the selected pressure layer.
        path(actual.x, actual.y, chosen.x, chosen.y, reference, 1.15, [1, 4]);
        g.save();
        g.translate(chosen.x, chosen.y);
        g.rotate(Math.PI / 4);
        g.fillStyle = surface;
        g.fillRect(-3.7, -3.7, 7.4, 7.4);
        g.strokeStyle = reference;
        g.lineWidth = 1.5;
        g.strokeRect(-3.7, -3.7, 7.4, 7.4);
        g.restore();
    }
    function pin(point, value, bounds, fill) {
        const fontSize = small ? 11 : 12;
        g.font = "650 " + fontSize + "px " + numberFont;
        const width = Math.ceil(g.measureText(value).width) + 12;
        const side = point.x + width + 13 <= bounds.r ? 1 : -1;
        const x = Math.max(bounds.x, Math.min(bounds.r - width, side > 0 ? point.x + 12 : point.x - 12 - width));
        const above = point.y - 29 >= bounds.top;
        const y = above ? point.y - 31 : point.y + 11;
        const corner = Math.max(x + 5, Math.min(x + width - 5, point.x));
        path(point.x + side * 3, point.y + (above ? -6 : 6), corner, y + (above ? 20 : 0), fill, 1);
        box(x, y, width, 20, 4, fill);
        text(value, x + width / 2, y + 10.5, "#122c34", "center", fontSize, 650);
    }
    function plotBackground(x, r) {
        const wash = g.createLinearGradient(0, top - 10, 0, bottom);
        wash.addColorStop(0, "#183b48");
        wash.addColorStop(1, "#0d2835");
        box(x - 2, top - 6, r - x + 4, bottom - top + 11, 5, wash);
    }
    if (view.chart === "profile") {
        const gap = small ? 22 : 35;
        const mid = (left + right) / 2;
        const lanes = [
            {v:"CT", x:left, r:mid - gap / 2, lo:0, hi:30, ticks:small ? [0, 15, 30] : [0, 10, 20, 30], color:temp, name:"CT · 保守温度", unit:"°C"},
            {v:"SA", x:mid + gap / 2, r:right, lo:30, hi:36, ticks:small ? [30, 33, 36] : [30, 32, 34, 36], color:salt, name:"Sₐ · 绝对盐度", unit:"g/kg"}
        ];
        profileLanes = lanes.map(lane => ({x:lane.x, r:lane.r, top, bottom, v:lane.v}));
        const py = pressureY(selected);
        const pressureTicks = view.window === 250 ? [0, 50, 100, 150, 200, 250] : [0, 250, 500, 750, 1000];
        const endIndex = levels.indexOf(view.intervalEnd);
        for (const lane of lanes) {
            const xAt = value => lane.x + (lane.r - lane.x) * (value - lane.lo) / (lane.hi - lane.lo);
            const active = view.variable === lane.v;
            plotBackground(lane.x, lane.r);
            text(small ? lane.v === "CT" ? "CT / °C" : "Sₐ / g/kg" : lane.name + "  /  " + lane.unit, lane.x, 12, lane.color, "left", small ? 13 : 14, 650, textFont);
            for (const value of lane.ticks) {
                const x = xAt(value);
                path(x, top, x, bottom, grid, .8);
                text(value, x, top - 15, axis, "center", small ? 10 : 11);
            }
            for (const p of pressureTicks) {
                path(lane.x, pressureY(p), lane.r, pressureY(p), grid, 1, [2, 4]);
            }
            if (endIndex > 0) {
                const start = pressureY(levels[endIndex - 1]);
                g.fillStyle = "rgba(114,205,192,.12)";
                g.fillRect(lane.x, start, lane.r - lane.x, pressureY(levels[endIndex]) - start);
            }
            path(lane.x, py, lane.r, py, guide, 1, [4, 4]);
            const points = levels.map(p => ({
                x:xAt(current[lane.v][current.pressures.indexOf(p)]), y:pressureY(p), p, v:lane.v, good:decision(p, lane.v).adopted
            }));
            const selectedIndex = levels.indexOf(selected), chosen = points[selectedIndex];
            const baseline = levels.map(p => ({x:xAt(ref[lane.v][ref.pressures.indexOf(p)]), y:pressureY(p)}));
            referenceTrace(baseline, baseline[selectedIndex], chosen);
            trace(points, lane.color, lane.v === "SA", active);
            if (chosen && (active || !small)) {
                const value = current[lane.v][current.pressures.indexOf(selected)].toFixed(4);
                pin(chosen, value, {x:lane.x, r:lane.r, top}, active ? lane.color : selectedBg);
            }
            if (chosen && overlay && active && Math.abs(baseline[selectedIndex].x - chosen.x) > 65) {
                const reading = "参考 " + ref[lane.v][ref.pressures.indexOf(selected)].toFixed(4);
                const fontSize = small ? 10 : 12;
                g.font = "500 " + fontSize + "px " + textFont;
                const labelWidth = g.measureText(reading).width;
                const placeX = Math.max(lane.x + labelWidth / 2,
                    Math.min(lane.r - labelWidth / 2, baseline[selectedIndex].x));
                const placeY = chosen.y > bottom - 22 ? chosen.y - 17 : chosen.y + 17;
                box(placeX - labelWidth / 2 - 3, placeY - 8, labelWidth + 6, 16, 3, surface);
                text(reading, placeX, placeY, reference, "center", fontSize, 500, textFont);
            }
        }
        text("dbar", left - 7, top - 15, axis, "right", small ? 10 : 11);
        for (const tick of pressureTicks) {
            if (Math.abs(pressureY(tick) - py) > 13) text(tick, left - 7, pressureY(tick), axis, "right", small ? 10 : 12);
        }
        g.font = "650 11px " + numberFont;
        const pill = Math.ceil(g.measureText(String(selected)).width) + 9;
        box(left - 4 - pill, py - 9, pill, 18, 4, selectedBg);
        text(selected, left - 4 - pill / 2, py + .5, "#15373c", "center", 11, 650);
        text("海水压力向下增加", left, h - 8, axis, "left", 11, 450, textFont);
    } else {
        const xAt = sa => left + (right - left) * (sa - 30) / 6;
        const yAt = ct => bottom - (bottom - top) * ct / 30;
        plotBackground(left, right);
        text("CT · 保守温度 / °C", left, 15, temp, "left", 13, 650, textFont);
        text("Sₐ · 绝对盐度 / g/kg", (left + right) / 2, h - 8, salt, "center", 12, 650, textFont);
        for (const t of [0, 10, 20, 30]) {
            path(left, yAt(t), right, yAt(t), grid, 1, [2, 4]);
            text(t, left - 8, yAt(t), axis, "right", 11);
        }
        for (const s of [30, 32, 34, 36]) {
            path(xAt(s), top, xAt(s), bottom, grid, .8);
            text(s, xAt(s), bottom + 15, axis, "center", 11);
        }
        const points = levels.map(p => {
            const i = current.pressures.indexOf(p);
            return {p, x:xAt(current.SA[i]), y:yAt(current.CT[i]), good:decision(p, "CT").adopted && decision(p, "SA").adopted};
        });
        const baseline = levels.map(p => {
            const i = ref.pressures.indexOf(p);
            return {x:xAt(ref.SA[i]), y:yAt(ref.CT[i])};
        });
        const selectedIndex = levels.indexOf(selected), chosen = points[selectedIndex];
        if (chosen) {
            path(left, chosen.y, chosen.x, chosen.y, guide, 1, [3, 4]);
            path(chosen.x, chosen.y, chosen.x, bottom, guide, 1, [3, 4]);
        }
        referenceTrace(baseline, baseline[selectedIndex], chosen);
        trace(points, salt, false, true);
        if (chosen) pin(chosen, selected + " dbar", {x:left, r:right, top}, selectedBg);
    }
    const at = current.pressures.indexOf(selected);
    canvas.setAttribute("aria-label", (view.chart === "profile" ? "温盐压力剖面" : "绝对盐度与保守温度关系") +
        "，选中 " + selected + " dbar，保守温度 " + current.CT[at] + " °C，绝对盐度 " + current.SA[at] +
        " g/kg。上下方向键选择采样层，左右键选择变量。");
}

function pickPoint(event, includeLane = false) {
    if (!positions.length) return null;
    const rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) * canvas.clientWidth / rect.width;
    const y = (event.clientY - rect.top) * canvas.clientHeight / rect.height;
    const distance = point => Math.hypot(point.x - x, point.y - y);
    const closest = positions.reduce((a, b) => distance(a) <= distance(b) ? a : b);
    if (distance(closest) <= 20) return closest;
    if (!includeLane) return null;
    const lane = profileLanes.find(track => x >= track.x && x <= track.r && y >= track.top && y <= track.bottom);
    if (!lane) return null;
    return positions.filter(point => point.v === lane.v).reduce((a, b) => Math.abs(a.y - y) <= Math.abs(b.y - y) ? a : b);
}

canvas.addEventListener("click", event => {
    const point = pickPoint(event, true);
    if (!point) return;
    view.pressure = point.p;
    if (point.v) view.variable = point.v;
    render();
});
canvas.addEventListener("pointermove", event => {
    const point = pickPoint(event);
    plotTip.hidden = !point;
    if (!point) return;
    const i = cast().pressures.indexOf(point.p);
    plotTip.textContent = point.v
        ? point.p + " dbar · " + point.v + " " + cast()[point.v][i].toFixed(4) + " " + VARIABLES[point.v].unit
        : point.p + " dbar · CT " + cast().CT[i].toFixed(4) + " °C · Sₐ " + cast().SA[i].toFixed(4) + " g/kg";
    plotTip.style.left = Math.max(3, Math.min(point.x + 12, canvas.clientWidth - plotTip.offsetWidth - 3)) + "px";
    plotTip.style.top = Math.max(0, point.y - plotTip.offsetHeight - 8) + "px";
});
canvas.addEventListener("pointerleave", () => { plotTip.hidden = true; });
canvas.addEventListener("keydown", event => {
    const levels = visiblePressures(), index = levels.indexOf(view.pressure);
    const choices = {ArrowDown:Math.min(index + 1, levels.length - 1), ArrowUp:Math.max(index - 1, 0), Home:0, End:levels.length - 1};
    if (Object.hasOwn(choices, event.key)) view.pressure = levels[choices[event.key]];
    else if (event.key === "ArrowLeft" || event.key === "ArrowRight") view.variable = event.key === "ArrowLeft" ? "CT" : "SA";
    else return;
    event.preventDefault();
    render();
});
