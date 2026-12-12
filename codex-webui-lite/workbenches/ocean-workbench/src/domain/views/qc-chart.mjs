/**
 * Oceanographic dual-panel marine instrument SVG:
 *  - Left: Calibrated Vertical Tidal Datum Staff Gauge (验潮水尺: MHW / MSL / MLW + live sea column)
 *  - Right Top: Observed Tide Hydrograph + Dashed Astronomical Harmonic Tide + Gap Bands + Conflict Spikes
 *  - Right Bottom: Non-Tidal Surge / Residual Anomaly Track (±3σ QARTOD suspect envelope)
 */
import { formatDuration } from "../engines/qc-engine.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function shortTime(epochMs) {
  const d = new Date(epochMs);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function renderOceanInstrument(analysis, {
  unit = "unknown",
  datum = "unknown",
  selectedRecordIndex = null,
  selectedGapId = null,
  onSelectRecord,
  onSelectGap,
  onHover,
}) {
  const width = 680;
  const height = 330;
  const staffX = 8;
  const staffW = 72;
  const pad = { top: 20, right: 24, bottom: 26, left: 126 };
  const topH = 176;
  const gapY = 24;
  const botTop = pad.top + topH + gapY;
  const botH = height - botTop - pad.bottom;
  const plotW = width - pad.left - pad.right;

  const plotted = analysis.records.filter((r) => r.epochMs !== null && r.level !== null);
  const missingTimed = analysis.records.filter((r) => r.epochMs !== null && r.level === null);
  const ocean = analysis.oceanography;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "qc-chart-svg",
    role: "img",
    "aria-label": "Oceanographic tide-gauge staff, hydrograph, and non-tidal surge residual plot",
  });

  if (!analysis.orderedEpochs.length || !plotted.length) {
    svg.append(
      svgEl("text", { x: width / 2, y: height / 2, "text-anchor": "middle", class: "qc-chart-empty" },
        "No parseable finite tide observations to plot"),
    );
    return svg;
  }

  const minT = analysis.orderedEpochs[0];
  const maxT = analysis.orderedEpochs[analysis.orderedEpochs.length - 1];
  const spanT = Math.max(1000, maxT - minT);

  let minY = Math.min(...plotted.map((r) => r.level));
  let maxY = Math.max(...plotted.map((r) => r.level));
  if (minY === maxY) {
    minY -= 0.5;
    maxY += 0.5;
  } else {
    const margin = (maxY - minY) * 0.16;
    minY -= margin;
    maxY += margin;
  }

  const xOf = (t) => pad.left + ((t - minT) / spanT) * plotW;
  const yOf = (y) => pad.top + ((maxY - y) / (maxY - minY)) * topH;
  const topBaseY = pad.top + topH;

  // Gradients for marine sea column & hydrograph fill
  const defs = svgEl("defs");
  const areaGrad = svgEl("linearGradient", { id: "oceanWaveGrad", x1: "0", y1: "0", x2: "0", y2: "1" });
  areaGrad.append(svgEl("stop", { offset: "0%", "stop-color": "var(--qc-sea)", "stop-opacity": "0.34" }));
  areaGrad.append(svgEl("stop", { offset: "100%", "stop-color": "var(--qc-sea-deep)", "stop-opacity": "0.04" }));
  defs.append(areaGrad);

  const staffGrad = svgEl("linearGradient", { id: "oceanStaffGrad", x1: "0", y1: "0", x2: "0", y2: "1" });
  staffGrad.append(svgEl("stop", { offset: "0%", "stop-color": "var(--qc-sea)", "stop-opacity": "0.78" }));
  staffGrad.append(svgEl("stop", { offset: "100%", "stop-color": "var(--qc-sea-deep)", "stop-opacity": "0.92" }));
  defs.append(staffGrad);
  svg.append(defs);

  // ================= LEFT: VERTICAL TIDAL DATUM STAFF GAUGE =================
  const tubeX = staffX + 22;
  const tubeW = 24;
  svg.append(svgEl("rect", {
    x: staffX,
    y: pad.top - 4,
    width: staffW,
    height: topH + 8,
    rx: 8,
    class: "qc-staff-frame",
  }));
  svg.append(svgEl("text", { x: staffX + staffW / 2, y: pad.top - 9, "text-anchor": "middle", class: "qc-axis-unit" }, "验潮水尺"));

  // Water fill column up to latest clean water level
  if (ocean.latestLevel !== null) {
    const waterY = Math.max(pad.top, Math.min(topBaseY, yOf(ocean.latestLevel)));
    svg.append(svgEl("rect", {
      x: tubeX,
      y: waterY,
      width: tubeW,
      height: Math.max(2, topBaseY - waterY),
      rx: 3,
      fill: "url(#oceanStaffGrad)",
    }));
    // Sea surface meniscus ripple
    svg.append(svgEl("line", {
      x1: tubeX - 2,
      x2: tubeX + tubeW + 2,
      y1: waterY,
      y2: waterY,
      class: "qc-staff-surface",
    }));
  }

  // Staff graduated tick marks
  svg.append(svgEl("rect", {
    x: tubeX,
    y: pad.top,
    width: tubeW,
    height: topH,
    rx: 3,
    class: "qc-staff-tube",
  }));
  for (let i = 0; i <= 8; i++) {
    const ty = pad.top + (topH * i) / 8;
    const major = i % 2 === 0;
    svg.append(svgEl("line", {
      x1: tubeX,
      x2: tubeX + (major ? 9 : 5),
      y1: ty,
      y2: ty,
      class: "qc-staff-tick",
    }));
  }

  // Datum reference ticks on the staff (MHW / MSL / MLW)
  const datumRefs = [
    ["MHW", ocean.observedMhw, "qc-datum-mark--high"],
    ["MSL", ocean.observedMsl, "qc-datum-mark--msl"],
    ["MLW", ocean.observedMlw, "qc-datum-mark--low"],
  ];
  for (const [label, val, cls] of datumRefs) {
    if (val === null) continue;
    const ry = yOf(val);
    svg.append(svgEl("line", { x1: tubeX + tubeW, x2: staffX + staffW - 3, y1: ry, y2: ry, class: `qc-datum-mark ${cls}` }));
    svg.append(svgEl("text", { x: tubeX - 3, y: ry + 3, "text-anchor": "end", class: "qc-staff-label" }, label));
  }

  // Datum badge beneath staff
  const shortDatum = datum === "unknown" ? "基准未知" : datum.length > 8 ? `${datum.slice(0, 8)}…` : datum;
  svg.append(
    svgEl("text", {
      x: staffX + staffW / 2,
      y: topBaseY + 19,
      "text-anchor": "middle",
      class: datum === "unknown" ? "qc-datum-warn" : "qc-axis-unit",
    }, shortDatum),
  );
  if (ocean.latestLevel !== null) {
    svg.append(
      svgEl("text", { x: staffX + staffW / 2, y: topBaseY + 34, "text-anchor": "middle", class: "qc-staff-readout" },
        `${ocean.latestLevel.toFixed(2)} ${unit === "unknown" ? "?" : unit}`),
    );
  }

  // ================= TOP RIGHT: HYDROGRAPH + ASTRONOMICAL TIDE =================
  svg.append(svgEl("text", { x: pad.left, y: 12, class: "qc-axis-unit" }, `实测水位 vs 天文潮拟合 (${unit})`));

  const yTicks = 4;
  for (let i = 0; i <= yTicks; i++) {
    const val = minY + ((maxY - minY) * i) / yTicks;
    const y = yOf(val);
    svg.append(svgEl("line", { x1: pad.left, x2: width - pad.right, y1: y, y2: y, class: "qc-grid-line" }));
    svg.append(svgEl("text", { x: pad.left - 7, y: y + 3.5, "text-anchor": "end", class: "qc-axis-label" }, val.toFixed(2)));
  }

  // Observed MSL reference line across hydrograph
  if (ocean.observedMsl !== null) {
    const mslY = yOf(ocean.observedMsl);
    svg.append(svgEl("line", { x1: pad.left, x2: width - pad.right, y1: mslY, y2: mslY, class: "qc-msl-line" }));
  }

  // Vertical time grid lines spanning both panels
  const xTicks = 5;
  for (let i = 0; i <= xTicks; i++) {
    const t = minT + (spanT * i) / xTicks;
    const x = xOf(t);
    const anchor = i === 0 ? "start" : i === xTicks ? "end" : "middle";
    svg.append(svgEl("line", { x1: x, x2: x, y1: pad.top, y2: topBaseY, class: "qc-grid-line qc-grid-line--v" }));
    svg.append(svgEl("line", { x1: x, x2: x, y1: botTop, y2: botTop + botH, class: "qc-grid-line qc-grid-line--v" }));
    svg.append(svgEl("text", { x, y: height - 7, "text-anchor": anchor, class: "qc-axis-label" }, `${shortTime(t)}Z`));
  }

  // Sampling gaps > threshold across BOTH panels
  for (const gap of analysis.gaps) {
    const x1 = xOf(gap.fromEpochMs);
    const x2 = xOf(gap.toEpochMs);
    const bandW = Math.max(4, x2 - x1);
    const selected = gap.id === selectedGapId;
    const group = svgEl("g", { class: selected ? "qc-gap-band is-selected" : "qc-gap-band" });
    group.append(svgEl("rect", { x: x1, y: pad.top, width: bandW, height: topH }));
    group.append(svgEl("rect", { x: x1, y: botTop, width: bandW, height: botH }));
    if (bandW >= 26) {
      group.append(
        svgEl("text", { x: x1 + bandW / 2, y: pad.top + 13, "text-anchor": "middle", class: "qc-gap-label" },
          `断档 ${formatDuration(gap.seconds)}`),
      );
    }
    group.addEventListener("click", () => onSelectGap?.(gap));
    group.addEventListener("mouseenter", () => onHover?.({ kind: "gap", gap }));
    group.addEventListener("mouseleave", () => onHover?.(null));
    svg.append(group);
  }

  // Clean observed hydrograph segmented by gap threshold (never interpolates gaps!)
  const cleanSorted = plotted
    .filter((r) => !r.excluded && !r.conflicting)
    .slice()
    .sort((a, b) => a.epochMs - b.epochMs || a.recordIndex - b.recordIndex);

  const segments = [];
  let cur = [];
  const gapLimitMs = analysis.gapThresholdSeconds !== null ? analysis.gapThresholdSeconds * 1000 : Infinity;
  for (const pt of cleanSorted) {
    if (cur.length && pt.epochMs - cur[cur.length - 1].epochMs > gapLimitMs) {
      segments.push(cur);
      cur = [];
    }
    cur.push(pt);
  }
  if (cur.length) segments.push(cur);

  for (const seg of segments) {
    if (seg.length < 2) continue;
    const lineD = seg.map((p, idx) => `${idx === 0 ? "M" : "L"}${xOf(p.epochMs).toFixed(1)},${yOf(p.level).toFixed(1)}`).join(" ");
    const areaD = `${lineD} L${xOf(seg[seg.length - 1].epochMs).toFixed(1)},${topBaseY.toFixed(1)} L${xOf(seg[0].epochMs).toFixed(1)},${topBaseY.toFixed(1)} Z`;
    svg.append(svgEl("path", { d: areaD, fill: "url(#oceanWaveGrad)" }));
    svg.append(svgEl("path", { d: lineD, class: "qc-series-line", fill: "none" }));
  }

  // Astronomical harmonic tide dashed reference curve
  if (ocean.harmonicFitted) {
    const astroPts = cleanSorted.filter((p) => p.predictedLevel !== null);
    if (astroPts.length >= 2) {
      const astroD = astroPts
        .map((p, idx) => `${idx === 0 ? "M" : "L"}${xOf(p.epochMs).toFixed(1)},${yOf(p.predictedLevel).toFixed(1)}`)
        .join(" ");
      svg.append(svgEl("path", { d: astroD, class: "qc-astro-line", fill: "none" }));
    }
  }

  // Conflicting duplicate connectors
  for (const dup of analysis.duplicates) {
    if (!dup.conflicting_levels) continue;
    const members = plotted.filter((r) => dup.records.includes(r.recordIndex));
    if (members.length < 2) continue;
    const x = xOf(dup.epochMs);
    const ys = members.map((m) => yOf(m.level));
    svg.append(svgEl("line", { x1: x, x2: x, y1: Math.min(...ys), y2: Math.max(...ys), class: "qc-conflict-stem" }));
  }

  // Missing-level baseline markers
  for (const rec of missingTimed) {
    const x = xOf(rec.epochMs);
    const selected = rec.recordIndex === selectedRecordIndex;
    const g = svgEl("g", { class: selected ? "qc-point qc-point--missing is-selected" : "qc-point qc-point--missing" });
    g.append(svgEl("line", { x1: x, x2: x, y1: pad.top, y2: topBaseY, class: "qc-missing-guide" }));
    g.append(svgEl("rect", { x: x - 4, y: topBaseY - 8, width: 8, height: 8, rx: 1.5 }));
    g.addEventListener("click", () => onSelectRecord?.(rec));
    g.addEventListener("mouseenter", () => onHover?.({ kind: "record", record: rec }));
    g.addEventListener("mouseleave", () => onHover?.(null));
    svg.append(g);
  }

  // Finite markers on hydrograph
  for (const rec of plotted) {
    const x = xOf(rec.epochMs);
    const y = yOf(rec.level);
    const selected = rec.recordIndex === selectedRecordIndex;
    const cls = ["qc-point"];
    if (rec.excluded) cls.push("qc-point--excluded");
    else if (rec.qartodFlag === 4) cls.push("qc-point--conflict");
    else if (rec.issues.includes("out_of_order_timestamp")) cls.push("qc-point--order");
    else if (rec.qartodFlag === 3) cls.push("qc-point--warn");
    else cls.push("qc-point--ok");
    if (selected) cls.push("is-selected");

    const g = svgEl("g", {
      class: cls.join(" "),
      role: "button",
      tabindex: "0",
      "data-record": rec.recordIndex,
      "aria-label": `查看测点 #${rec.recordIndex}`,
    });
    if (rec.qartodFlag === 4 && !rec.excluded) {
      g.append(svgEl("polygon", {
        class: "qc-dot-mark",
        points: `${x},${y - 5.5} ${x + 5.5},${y} ${x},${y + 5.5} ${x - 5.5},${y}`,
      }));
    } else {
      g.append(svgEl("circle", {
        class: "qc-dot-mark",
        cx: x,
        cy: y,
        r: selected ? 5.2 : rec.qartodFlag === 3 || rec.issues.length ? 4.2 : 3.2,
      }));
      if (rec.excluded) {
        g.append(svgEl("line", { x1: x - 3.2, y1: y - 3.2, x2: x + 3.2, y2: y + 3.2, class: "qc-strike" }));
      }
    }
    g.append(svgEl("circle", { cx: x, cy: y, r: 9, class: "qc-hit" }));
    g.addEventListener("click", () => onSelectRecord?.(rec));
    g.addEventListener("mouseenter", () => onHover?.({ kind: "record", record: rec }));
    g.addEventListener("mouseleave", () => onHover?.(null));
    svg.append(g);
  }

  // ================= BOTTOM RIGHT: NON-TIDAL SURGE / RESIDUAL TRACK =================
  svg.append(svgEl("text", { x: pad.left, y: botTop - 6, class: "qc-axis-unit" },
    `非潮残差 / 异常增水脉冲 (QARTOD 阈值 ±${ocean.spikeLimit} ${unit === "unknown" ? "" : unit})`));

  const withResidual = plotted.filter((r) => r.residual !== null);
  const maxAbsR = Math.max(ocean.spikeLimit * 1.25, ...withResidual.map((r) => Math.abs(r.residual)), 0.25);
  const rYOf = (rVal) => botTop + ((maxAbsR - rVal) / (2 * maxAbsR)) * botH;
  const zeroY = rYOf(0);

  // Shaded normal ±spikeLimit envelope
  const envTop = rYOf(ocean.spikeLimit);
  const envBot = rYOf(-ocean.spikeLimit);
  svg.append(svgEl("rect", {
    x: pad.left,
    y: envTop,
    width: plotW,
    height: Math.max(1, envBot - envTop),
    class: "qc-residual-band",
  }));
  svg.append(svgEl("line", { x1: pad.left, x2: width - pad.right, y1: zeroY, y2: zeroY, class: "qc-zero-line" }));
  svg.append(svgEl("text", { x: pad.left - 7, y: botTop + 7, "text-anchor": "end", class: "qc-axis-label" }, `+${maxAbsR.toFixed(2)}`));
  svg.append(svgEl("text", { x: pad.left - 7, y: zeroY + 3, "text-anchor": "end", class: "qc-axis-label" }, "0.00"));
  svg.append(svgEl("text", { x: pad.left - 7, y: botTop + botH, "text-anchor": "end", class: "qc-axis-label" }, `-${maxAbsR.toFixed(2)}`));

  for (const rec of withResidual) {
    const x = xOf(rec.epochMs);
    const y = rYOf(rec.residual);
    const anomaly = Math.abs(rec.residual) > ocean.spikeLimit || rec.qartodFlag >= 3;
    const selected = rec.recordIndex === selectedRecordIndex;
    const cls = rec.excluded
      ? "qc-res-bar qc-res-bar--excl"
      : rec.qartodFlag === 4
        ? "qc-res-bar qc-res-bar--danger"
        : anomaly
          ? "qc-res-bar qc-res-bar--warn"
          : "qc-res-bar qc-res-bar--ok";
    const g = svgEl("g", { class: selected ? `${cls} is-selected` : cls });
    g.append(svgEl("line", { x1: x, x2: x, y1: zeroY, y2: y }));
    g.append(svgEl("circle", { cx: x, cy: y, r: selected ? 4 : 2.3 }));
    g.addEventListener("click", () => onSelectRecord?.(rec));
    g.addEventListener("mouseenter", () => onHover?.({ kind: "record", record: rec }));
    g.addEventListener("mouseleave", () => onHover?.(null));
    svg.append(g);
  }

  return svg;
}
