/**
 * Tab 4: Argo T-S-P Vertical Profiles, T-S Density Diagram & Collision-Free VDatum Studio.
 * Covers simongfarmer/argo skill, vdatum-mcp, erddap-mcp, rtofs-mcp, ofs-mcp.
 */
import { el, svgEl, sourceModeBadge } from "../ui.mjs";
import { relaxVerticalLabels } from "../engines/ocean-physics.mjs";

function renderArgoProfileSvg(analysis, selectedDepthM) {
  const levels = analysis?.enriched || [];
  const width = 620;
  const height = 224;
  const pad = { top: 24, right: 20, bottom: 26, left: 48 };
  const midGap = 36;
  const leftW = 310;
  const rightX = pad.left + leftW + midGap;
  const rightW = width - rightX - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "ow-svg",
    role: "img",
    "aria-label": "Argo 温盐深剖面与 T-S 水团密度图",
  });
  if (levels.length < 2) return svg;

  const maxD = Math.max(...levels.map((l) => l.depth), 500);
  const minT = Math.min(...levels.map((l) => l.temp)) - 1;
  const maxT = Math.max(...levels.map((l) => l.temp)) + 1;
  const minS = Math.min(...levels.map((l) => l.salinity)) - 0.15;
  const maxS = Math.max(...levels.map((l) => l.salinity)) + 0.15;

  const yDepth = (d) => pad.top + (d / maxD) * plotH;
  const xTemp = (t) => pad.left + ((t - minT) / Math.max(0.5, maxT - minT)) * leftW;
  const xSal = (s) => pad.left + ((s - minS) / Math.max(0.1, maxS - minS)) * leftW;

  // Left Panel: Depth vs Temp (coral) & Salinity (sea)
  svg.append(svgEl("text", { x: pad.left, y: 14, class: "ow-axis ow-axis--danger" }, "温度 (°C)"));
  svg.append(svgEl("text", { x: pad.left + leftW, y: 14, "text-anchor": "end", class: "ow-axis ow-axis--sea" }, "盐度 (PSU)"));

  for (let i = 0; i <= 3; i++) {
    const d = Math.round((maxD * i) / 3);
    const y = yDepth(d);
    svg.append(svgEl("line", { x1: pad.left, x2: pad.left + leftW, y1: y, y2: y, class: "ow-grid" }));
    svg.append(svgEl("text", { x: pad.left - 6, y: y + 3, "text-anchor": "end", class: "ow-axis" }, `${d}m`));
  }

  // Mixed layer shading
  if (analysis.mixedLayerDepthM !== null) {
    const mldY = yDepth(analysis.mixedLayerDepthM);
    svg.append(svgEl("rect", {
      x: pad.left,
      y: pad.top,
      width: leftW,
      height: Math.max(4, mldY - pad.top),
      class: "ow-mld-band",
    }));
  }

  // Selected depth cursor
  const selY = yDepth(Math.min(maxD, Math.max(0, selectedDepthM)));
  svg.append(svgEl("line", { x1: pad.left, x2: pad.left + leftW, y1: selY, y2: selY, class: "ow-cursor-line" }));

  const tempD = levels.map((l, i) => `${i === 0 ? "M" : "L"}${xTemp(l.temp).toFixed(1)},${yDepth(l.depth).toFixed(1)}`).join(" ");
  const salD = levels.map((l, i) => `${i === 0 ? "M" : "L"}${xSal(l.salinity).toFixed(1)},${yDepth(l.depth).toFixed(1)}`).join(" ");
  svg.append(svgEl("path", { d: tempD, class: "ow-line-danger", fill: "none" }));
  svg.append(svgEl("path", { d: salD, class: "ow-line-sea", fill: "none" }));

  svg.append(svgEl("text", { x: pad.left, y: height - 7, "text-anchor": "start", class: "ow-axis" }, `${minT.toFixed(0)}°C`));
  svg.append(svgEl("text", { x: pad.left + leftW, y: height - 7, "text-anchor": "end", class: "ow-axis" }, `${maxT.toFixed(0)}°C`));

  // Right Panel: T-S Water-Mass Diagram
  svg.append(svgEl("text", { x: rightX, y: 14, class: "ow-axis" }, "T-S 水团图 (σ-t)"));
  const tsX = (s) => rightX + ((s - minS) / Math.max(0.1, maxS - minS)) * rightW;
  const tsY = (t) => pad.top + ((maxT - t) / Math.max(0.5, maxT - minT)) * plotH;

  svg.append(svgEl("rect", { x: rightX, y: pad.top, width: rightW, height: plotH, class: "ow-ts-box" }));
  // Isopycnal reference diagonals
  for (let i = 1; i <= 3; i++) {
    const frac = i / 4;
    svg.append(svgEl("line", {
      x1: rightX,
      y1: pad.top + plotH * frac,
      x2: rightX + rightW * (1 - frac * 0.5),
      y2: pad.top,
      class: "ow-grid",
    }));
  }
  const tsPath = levels.map((l, i) => `${i === 0 ? "M" : "L"}${tsX(l.salinity).toFixed(1)},${tsY(l.temp).toFixed(1)}`).join(" ");
  svg.append(svgEl("path", { d: tsPath, class: "ow-line-violet", fill: "none" }));

  const nearest = levels.reduce((best, cur) =>
    Math.abs(cur.depth - selectedDepthM) < Math.abs(best.depth - selectedDepthM) ? cur : best,
  );
  for (const l of levels) {
    const isSel = l.depth === nearest.depth;
    svg.append(svgEl("circle", {
      cx: tsX(l.salinity),
      cy: tsY(l.temp),
      r: isSel ? 5 : 2.6,
      fill: isSel ? "var(--ow-danger)" : "var(--ow-violet)",
      stroke: "#fff",
      "stroke-width": isSel ? 1.5 : 0.8,
    }));
  }
  svg.append(svgEl("text", { x: rightX, y: height - 7, "text-anchor": "start", class: "ow-axis" }, `${minS.toFixed(1)}`));
  svg.append(svgEl("text", { x: rightX + rightW, y: height - 7, "text-anchor": "end", class: "ow-axis" }, `${maxS.toFixed(1)} PSU`));

  return svg;
}

function renderDatumRulerSvg(result) {
  const width = 620;
  const height = 204;
  const padTop = 18;
  const padBot = 18;
  const rulerX = 186;
  const plotH = height - padTop - padBot;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "ow-svg",
    role: "img",
    "aria-label": "防碰撞垂直潮位基准标尺",
  });
  if (!result) return svg;

  const entries = Object.entries(result.station.datums);
  const vals = [...entries.map(([, v]) => v), result.aboveMllw];
  const minV = Math.min(...vals) - 0.35;
  const maxV = Math.max(...vals) + 0.35;
  const yOf = (v) => padTop + ((maxV - v) / Math.max(0.2, maxV - minV)) * plotH;

  // Vertical staff backbone
  svg.append(svgEl("rect", { x: rulerX - 7, y: padTop, width: 14, height: plotH, rx: 4, class: "ow-ruler-bar" }));

  // Current elevation marker on left side
  const valY = yOf(result.aboveMllw);
  svg.append(svgEl("line", { x1: 18, x2: rulerX - 9, y1: valY, y2: valY, class: "ow-line-danger" }));
  svg.append(svgEl("circle", { cx: rulerX, cy: valY, r: 5, fill: "var(--ow-danger)", stroke: "#fff", "stroke-width": 1.5 }));
  svg.append(svgEl("text", { x: 18, y: Math.max(padTop + 10, valY - 6), class: "ow-axis ow-axis--danger" },
    `换算值 ${result.converted.toFixed(3)}m (${result.toDatum})`));

  // Greedy collision-free vertical label placement on the right side (minGap = 20px!)
  const rawItems = entries.map(([name, offset]) => ({
    name,
    offset,
    y: yOf(offset),
    active: name === result.fromDatum || name === result.toDatum,
  }));
  const relaxed = relaxVerticalLabels(rawItems, padTop + 8, height - padBot - 4, 21);

  for (const item of relaxed) {
    const labelX = rulerX + 54;
    svg.append(svgEl("line", { x1: rulerX + 7, x2: rulerX + 20, y1: item.y, y2: item.y, class: item.active ? "ow-line-sea" : "ow-grid" }));
    svg.append(svgEl("polyline", {
      points: `${rulerX + 20},${item.y.toFixed(1)} ${rulerX + 36},${item.labelY.toFixed(1)} ${labelX - 6},${item.labelY.toFixed(1)}`,
      fill: "none",
      class: item.active ? "ow-leader-active" : "ow-leader",
    }));
    const badge = item.name === result.fromDatum ? " [源]" : item.name === result.toDatum ? " [目标]" : "";
    svg.append(svgEl("text", {
      x: labelX,
      y: item.labelY + 3.5,
      class: item.active ? "ow-axis ow-axis--sea" : "ow-axis",
    }, `${item.name} (${item.offset >= 0 ? "+" : ""}${item.offset.toFixed(3)}m)${badge}`));
  }

  return svg;
}

export function renderProfileWorkspace(store) {
  const { state } = store;
  const p = state.profile;
  const fl = p.floats.find((f) => f.id === p.selectedFloatId) || p.floats[0];
  const a = p.analysis;
  const levels = a?.enriched || [];
  const maxD = a?.bottomDepthM || 1500;
  const nearest = levels.length
    ? levels.reduce((best, cur) =>
        Math.abs(cur.depth - p.selectedDepthM) < Math.abs(best.depth - p.selectedDepthM) ? cur : best,
      )
    : null;
  const vd = p.vdatumResult;
  const vdStation = store.vdatumStations.find((s) => s.id === p.vdatumStationId) || store.vdatumStations[0];
  const datumKeys = Object.keys(vdStation.datums);

  return [
    el("section", { className: "ow-card" },
      el("div", { className: "ow-card-head" },
        el("h3", { className: "ow-card-title" }, "Argo 温盐深剖面与水团诊断"),
        sourceModeBadge(p.sourceMode),
      ),
      el("div", { className: "ow-row-wrap" },
        el("select", {
          className: "ow-select ow-select--grow",
          "aria-label": "选择 Argo 剖面浮标",
          onChange: (e) => {
            p.selectedFloatId = e.target.value;
            store.recomputeProfile();
            store.bump();
          },
        }, p.floats.map((f) => el("option", { value: f.id, selected: f.id === fl.id }, f.name))),
        el("span", { className: "ow-pill ow-pill--violet" }, `Cycle #${fl.cycle}`),
      ),
      el("div", { className: "ow-kpi-grid ow-kpi-grid--3" },
        el("div", { className: "ow-kpi ow-kpi--sea" },
          el("span", { className: "ow-kpi__label" }, "混合层深度 (MLD)"),
          el("span", { className: "ow-kpi__val" }, a?.mixedLayerDepthM !== null ? `${a.mixedLayerDepthM} m` : "—"),
        ),
        el("div", { className: "ow-kpi ow-kpi--danger" },
          el("span", { className: "ow-kpi__label" }, "主温跃层中心"),
          el("span", { className: "ow-kpi__val" }, a?.thermoclineDepthM !== null ? `${a.thermoclineDepthM} m` : "—"),
        ),
        el("div", { className: "ow-kpi" },
          el("span", { className: "ow-kpi__label" }, `${nearest?.depth ?? p.selectedDepthM}m 密度 σ-t`),
          el("span", { className: "ow-kpi__val" }, nearest?.sigmaT !== null ? `${nearest.sigmaT}` : "—"),
        ),
      ),
      renderArgoProfileSvg(a, p.selectedDepthM),
      el("div", { className: "ow-scrubber" },
        el("label", { htmlFor: "ow-depth-slider" },
          `水深探针：${p.selectedDepthM} m（实测 ${nearest?.temp ?? "—"}°C · ${nearest?.salinity ?? "—"} PSU · σ-t ${nearest?.sigmaT ?? "—"}）`),
        el("input", {
          id: "ow-depth-slider",
          type: "range",
          min: 0,
          max: maxD,
          step: 10,
          value: p.selectedDepthM,
          onInput: (e) => {
            p.selectedDepthM = Number(e.target.value);
            store.bump();
          },
        }),
      ),
    ),
    el("section", { className: "ow-card" },
      el("div", { className: "ow-card-head" },
        el("h3", { className: "ow-card-title" }, "垂直潮位基准面换算器 (VDatum)"),
        vd ? el("span", { className: "ow-pill ow-pill--sea" }, `偏移 ${vd.shift >= 0 ? "+" : ""}${vd.shift.toFixed(3)} m`) : null,
      ),
      el("div", { className: "ow-form-grid" },
        el("div", { className: "ow-field ow-field--wide" },
          el("label", {}, "参考基准站点"),
          el("select", {
            className: "ow-select",
            onChange: (e) => {
              p.vdatumStationId = e.target.value;
              store.recomputeProfile();
              store.bump();
            },
          }, store.vdatumStations.map((s) => el("option", { value: s.id, selected: s.id === vdStation.id }, s.name))),
        ),
        el("div", { className: "ow-field" },
          el("label", {}, "输入高程 (m)"),
          el("input", {
            className: "ow-input",
            type: "number",
            step: 0.05,
            value: p.vdatumValue,
            onChange: (e) => {
              const num = Number(e.target.value);
              if (Number.isFinite(num)) {
                p.vdatumValue = num;
                store.recomputeProfile();
                store.bump();
              }
            },
          }),
        ),
        el("div", { className: "ow-field" },
          el("label", {}, "换算结果"),
          el("div", { className: "ow-result-box" }, vd ? `${vd.converted.toFixed(3)} m (${vd.toDatum})` : "—"),
        ),
        el("div", { className: "ow-field" },
          el("label", {}, "源基准面"),
          el("select", {
            className: "ow-select",
            onChange: (e) => {
              p.vdatumFrom = e.target.value;
              store.recomputeProfile();
              store.bump();
            },
          }, datumKeys.map((k) => el("option", { value: k, selected: k === p.vdatumFrom }, k))),
        ),
        el("div", { className: "ow-field" },
          el("label", {}, "目标基准面"),
          el("select", {
            className: "ow-select",
            onChange: (e) => {
              p.vdatumTo = e.target.value;
              store.recomputeProfile();
              store.bump();
            },
          }, datumKeys.map((k) => el("option", { value: k, selected: k === p.vdatumTo }, k))),
        ),
      ),
      renderDatumRulerSvg(vd),
    ),
  ];
}
