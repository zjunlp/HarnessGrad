const canvas = document.getElementById("plot");
let positions = [];

function paintPlot() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h)
        return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const g = canvas.getContext("2d");
    if (!g)
        return;
    g.setTransform(scale, 0, 0, scale, 0, 0);
    const small = w < 485, left = small ? 36 : 50, right = w - 14, top = 45, bottom = h - 29;
    const mint = "#78e1c3", gold = "#ffc87e", neutral = "#90afb8", grid = "#35515e", light = "#ecfaf6";
    const samples = cast(), levels = visiblePressures(), selected = view.pressure;
    const overlay = view.cast !== "reference" && document.getElementById("ref-overlay").checked;
    const ref = CASTS.reference;
    const P = p => top + (bottom - top) * p / view.window;
    positions = [];
    function line(x, y, X, Y, c, width = 1, dash = []) {
        g.beginPath();
        g.strokeStyle = c;
        g.lineWidth = width;
        g.setLineDash(dash);
        g.moveTo(x, y);
        g.lineTo(X, Y);
        g.stroke();
        g.setLineDash([]);
    }
    function label(t, x, y, c = neutral, align = "center", size = 12) {
        g.fillStyle = c;
        g.font = size + 'px "Noto Sans CJK SC",sans-serif';
        g.textAlign = align;
        g.fillText(t, x, y);
    }
    function dot(x, y, c, adopted, focused, shape) {
        if (focused) {
            g.beginPath();
            g.strokeStyle = light;
            g.lineWidth = 1.4;
            g.arc(x, y, 8, 0, 2 * Math.PI);
            g.stroke();
        }
        if (!adopted) {
            line(x - 4, y - 4, x + 4, y + 4, gold, 2);
            line(x - 4, y + 4, x + 4, y - 4, gold, 2);
            return;
        }
        g.fillStyle = c;
        g.beginPath();
        if (shape === "square") {
            g.rect(x - 3.5, y - 3.5, 7, 7);
        }
        else {
            g.arc(x, y, 4, 0, 2 * Math.PI);
        }
        g.fill();
    }
    if (view.chart === "profile") {
        const mid = (left + right) / 2, gap = small ? 10 : 21;
        const panels = [{ v: "CT", x: left, r: mid - gap, lo: 0, hi: 30, ticks: [0, 15, 30], c: gold, shape: "circle", axis: "CT  (°C)" },
            { v: "SA", x: mid + gap, r: right, lo: 30, hi: 36, ticks: [30, 33, 36], c: mint, shape: "square", axis: "Sₐ  (g/kg)" }];
        label("dbar", left - 5, top - 7, neutral, "right", 11);
        const ticks = view.window === 250 ? [0, 50, 100, 150, 200, 250] : [0, 250, 500, 750, 1000];
        for (const p of ticks) {
            line(left, P(p), right, P(p), grid, 1, [2, 4]);
            label(String(p), left - 6, P(p) + 4, neutral, "right", small ? 11 : 12);
        }
        const at = levels.indexOf(view.intervalEnd);
        if (at > 0) {
            g.fillStyle = "rgba(120,225,195,.13)";
            g.fillRect(left, P(levels[at-1]), right-left, P(levels[at])-P(levels[at-1]));
        }
        const y = P(selected);
        g.fillStyle = "rgba(122,224,197,.10)";
        g.fillRect(left, y - 6, right - left, 12);
        line(left, y, right, y, "#719e9e", 1, [5, 4]);
        for (const panel of panels) {
            const X = value => panel.x + (panel.r - panel.x) * (value - panel.lo) / (panel.hi - panel.lo);
            label(panel.axis, (panel.x + panel.r) / 2, 14, panel.c, "center", 13);
            for (const t of panel.ticks) {
                const x = X(t);
                line(x, top, x, bottom, grid, .8);
                label(String(t), x, 32);
            }
            if (overlay) {
                for (let i = 1; i < levels.length; i++)
                    line(X(ref[panel.v][i - 1]), P(levels[i - 1]), X(ref[panel.v][i]), P(levels[i]), "#bfd4da", 1.4, [4, 5]);
            }
            for (let i = 0; i < levels.length; i++) {
                const p = levels[i], x = X(samples[panel.v][i]), py = P(p), valid = decision(p, panel.v).adopted;
                if (i) {
                    const q = levels[i - 1], both = valid && decision(q, panel.v).adopted;
                    line(X(samples[panel.v][i - 1]), P(q), x, py, both ? panel.c : neutral, both ? 2.4 : 1, both ? [] : [3, 5]);
                }
                positions.push({ x, y: py, p, v: panel.v });
            }
            for (let i = 0; i < levels.length; i++) {
                const p = levels[i];
                dot(X(samples[panel.v][i]), P(p), panel.c, decision(p, panel.v).adopted, p === selected && panel.v === view.variable, panel.shape);
            }
        }
        label("海水压力向下增加", left, bottom + 22, neutral, "left");
    }
    else {
        const x = sa => left + (right - left) * (sa - 30) / 6, y = ct => bottom - (bottom - top) * ct / 30;
        label("CT  (°C)", left, 20, gold, "left", 13);
        for (const t of [0, 10, 20, 30]) {
            line(left, y(t), right, y(t), grid, 1, [2, 4]);
            label(t, left - 6, y(t) + 4, neutral, "right");
        }
        for (const s of [30, 32, 34, 36]) {
            line(x(s), top, x(s), bottom, grid, .8);
            label(s, x(s), bottom + 17);
        }
        label("Sₐ  (g/kg)", right, 20, mint, "right", 13);
        if (overlay) {
            for (let i = 1; i < levels.length; i++)
                line(x(ref.SA[i - 1]), y(ref.CT[i - 1]), x(ref.SA[i]), y(ref.CT[i]), "#bfd4da", 1.4, [4, 5]);
        }
        for (let i = 0; i < levels.length; i++) {
            const p = levels[i], good = decision(p, "CT").adopted && decision(p, "SA").adopted;
            const point = { p, x: x(samples.SA[i]), y: y(samples.CT[i]), good };
            positions.push(point);
            if (i) {
                const prev = positions[i - 1], both = prev.good && good;
                line(prev.x, prev.y, point.x, point.y, both ? mint : neutral, both ? 2 : 1, both ? [] : [3, 5]);
            }
        }
        for (const point of positions) {
            dot(point.x, point.y, mint, point.good, point.p === selected, "circle");
        }
        const sel = positions.find(p => p.p === selected);
        if (sel) {
            const end = sel.x > right - 90;
            label(sel.p + " dbar", sel.x + (end ? -11 : 11), Math.max(top + 12, sel.y - 9), light, end ? "right" : "left", 13);
        }
    }
    canvas.setAttribute("aria-label", (view.chart === "profile" ? "温盐压力剖面" : "绝对盐度与保守温度图") + "，选中 " + selected + " dbar，共 " + levels.length + " 个采样层。上下方向键选择压力层，左右键选择复核变量。");
}
function pickPoint(event) {
    if (!positions.length) return null;
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    const distance = point => Math.hypot(point.x - x, point.y - y);
    const closest = positions.reduce((a, b) => distance(a) <= distance(b) ? a : b);
    return distance(closest) <= 24 ? closest : null;
}
canvas.addEventListener("click", event => {
    const point = pickPoint(event);
    if (!point) return;
    view.pressure = point.p;
    if (point.v) view.variable = point.v;
    render();
});
const plotTip = document.getElementById("plot-tip");
canvas.addEventListener("pointermove", event => {
    const point = pickPoint(event);
    plotTip.hidden = !point;
    if (!point) return;
    const variable = point.v || view.variable;
    const index = cast().pressures.indexOf(point.p);
    plotTip.textContent = point.p + " dbar · " + variable + " " + cast()[variable][index].toFixed(4) + " " + VARIABLES[variable].unit;
    plotTip.style.left = Math.max(3, Math.min(point.x + 12, canvas.clientWidth - plotTip.offsetWidth - 3)) + "px";
    plotTip.style.top = Math.max(0, point.y - plotTip.offsetHeight - 8) + "px";
});
canvas.addEventListener("pointerleave", () => { plotTip.hidden = true; });
canvas.addEventListener("keydown", event => {
    const levels = visiblePressures(), index = levels.indexOf(view.pressure);
    const choices = { ArrowDown: Math.min(index + 1, levels.length - 1), ArrowUp: Math.max(index - 1, 0),
        Home: 0, End: levels.length - 1 };
    if (Object.hasOwn(choices, event.key))
        view.pressure = levels[choices[event.key]];
    else if (["ArrowLeft", "ArrowRight"].includes(event.key))
        view.variable = event.key === "ArrowLeft" ? "CT" : "SA";
    else return;
    event.preventDefault();
    render();
});
