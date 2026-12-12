/**
 * Tab 3: Real Leaflet Tropical Cyclone Track Map, Dual-Axis Intensity, STOFS Surge
 * & Real Live NOAA GOES-19 / GOES-18 Multi-Band Satellite Imagery.
 * Covers nhc-mcp, recon-mcp, stofs-mcp, goes-mcp, usgs-mcp.
 */
import { el, svgEl, sourceModeBadge } from "../ui.mjs";
import { ensureLeafletMap } from "./leaflet-map.mjs";

const CAT_COLORS = {
  TD: "#38bdf8",
  TS: "#22b8cf",
  "Cat 1": "#f59f00",
  "Cat 2": "#fd7e14",
  "Cat 3": "#e8590c",
  "Cat 4": "#e03131",
  "Cat 5": "#9c36b5",
};

const GOES_SECTORS = [
  { code: "taw", label: "热带大西洋/墨西哥湾 (GOES-19)" },
  { code: "ga", label: "墨西哥湾特写 (GOES-19)" },
  { code: "eus", label: "美国东岸 (GOES-19)" },
  { code: "tpw", label: "西太平洋/东海 (GOES-18)" },
];

const GOES_BAND_API = {
  Band13: "13",
  GeoColor: "GEOCOLOR",
  Band08: "08",
  Band02: "02",
};

function buildConePolygon(track) {
  if (track.length < 2) return [];
  const left = [];
  const right = [];
  for (let i = 0; i < track.length; i++) {
    const p = track[i];
    const prev = track[Math.max(0, i - 1)];
    const next = track[Math.min(track.length - 1, i + 1)];
    const dLat = next.lat - prev.lat;
    const dLon = next.lon - prev.lon;
    const len = Math.hypot(dLat, dLon) || 1;
    // Forecast uncertainty radius grows along track (deg)
    const radiusDeg = 0.25 + (i / Math.max(1, track.length - 1)) * 0.72;
    const nLat = (-dLon / len) * radiusDeg;
    const nLon = (dLat / len) * radiusDeg;
    left.push([p.lat + nLat, p.lon + nLon]);
    right.unshift([p.lat - nLat, p.lon - nLon]);
  }
  return [...left, ...right];
}

function renderRealStormMap(store, storm, selectedNodeId, onSelectNode) {
  const { state } = store;
  const mapCtrl = ensureLeafletMap("storm-map", {
    height: 236,
    ariaLabel: `${storm.name} 真实海图路径与风圈`,
    onTileStatus: (status) => {
      if (state.storm.tileStatus !== status) {
        state.storm.tileStatus = status;
        store.bump();
      }
    },
  });

  const lats = storm.track.map((n) => n.lat);
  const lons = storm.track.map((n) => n.lon);
  const bounds = [
    [Math.min(...lats) - 2.0, Math.min(...lons) - 2.5],
    [Math.max(...lats) + 2.0, Math.max(...lons) + 2.5],
  ];

  mapCtrl.sync({
    basemap: state.storm.basemap,
    theme: state.theme,
    bounds,
    fitKey: `storm:${storm.id}`,
    maxFitZoom: 6,
    renderOverlays: (L, layerGroup) => {
      const cone = buildConePolygon(storm.track);
      if (cone.length >= 4) {
        L.polygon(cone, {
          color: "#f59f00",
          weight: 1,
          dashArray: "4 4",
          fillColor: "#f59f00",
          fillOpacity: 0.16,
          interactive: false,
        }).addTo(layerGroup);
      }

      L.polyline(
        storm.track.map((n) => [n.lat, n.lon]),
        {
          color: "#e03131",
          weight: 2.4,
          dashArray: "6 4",
          opacity: 0.92,
          interactive: false,
        },
      ).addTo(layerGroup);

      for (const node of storm.track) {
        const isSel = node.id === selectedNodeId;
        const color = CAT_COLORS[node.cat] || "#e03131";
        if (isSel) {
          L.circleMarker([node.lat, node.lon], {
            radius: 17,
            color,
            weight: 1.6,
            fillColor: color,
            fillOpacity: 0.22,
            interactive: false,
          }).addTo(layerGroup);
        }
        const m = L.circleMarker([node.lat, node.lon], {
          radius: isSel ? 7.5 : 5.5,
          color: "#ffffff",
          weight: 1.8,
          fillColor: color,
          fillOpacity: 0.96,
        });
        m.bindTooltip(`${node.time} · ${node.cat} · ${node.windKt}kt / ${node.pressureHpa}hPa`, {
          direction: "top",
          offset: [0, -8],
        });
        m.on("click", () => onSelectNode(node.id));
        m.addTo(layerGroup);
      }
    },
  });

  return mapCtrl.element;
}

function renderIntensitySvg(storm, selectedNodeId, onSelectNode) {
  const width = 620;
  const height = 152;
  const pad = { top: 20, right: 48, bottom: 24, left: 46 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "ow-svg",
    role: "img",
    "aria-label": "热带气旋最大风速与中心气压双轴曲线",
  });

  const nodes = storm.track;
  const xOf = (idx) => pad.left + (idx / Math.max(1, nodes.length - 1)) * plotW;
  const minW = Math.min(...nodes.map((n) => n.windKt)) - 10;
  const maxW = Math.max(...nodes.map((n) => n.windKt)) + 12;
  const minP = Math.min(...nodes.map((n) => n.pressureHpa)) - 8;
  const maxP = Math.max(...nodes.map((n) => n.pressureHpa)) + 8;
  const yWind = (v) => pad.top + ((maxW - v) / Math.max(1, maxW - minW)) * plotH;
  const yPres = (v) => pad.top + ((maxP - v) / Math.max(1, maxP - minP)) * plotH;

  svg.append(svgEl("text", { x: pad.left, y: 12, class: "ow-axis ow-axis--danger" }, "最大风速 (kt)"));
  svg.append(svgEl("text", { x: width - pad.right, y: 12, "text-anchor": "end", class: "ow-axis ow-axis--sea" }, "中心气压 (hPa)"));

  for (let i = 0; i <= 2; i++) {
    const y = pad.top + (plotH * i) / 2;
    const wVal = Math.round(maxW - ((maxW - minW) * i) / 2);
    const pVal = Math.round(maxP - ((maxP - minP) * i) / 2);
    svg.append(svgEl("line", { x1: pad.left, x2: width - pad.right, y1: y, y2: y, class: "ow-grid" }));
    svg.append(svgEl("text", { x: pad.left - 6, y: y + 3, "text-anchor": "end", class: "ow-axis" }, `${wVal}`));
    svg.append(svgEl("text", { x: width - pad.right + 6, y: y + 3, "text-anchor": "start", class: "ow-axis" }, `${pVal}`));
  }

  const windD = nodes.map((n, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yWind(n.windKt).toFixed(1)}`).join(" ");
  const presD = nodes.map((n, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yPres(n.pressureHpa).toFixed(1)}`).join(" ");
  svg.append(svgEl("path", { d: windD, class: "ow-line-danger", fill: "none" }));
  svg.append(svgEl("path", { d: presD, class: "ow-line-astro", fill: "none" }));

  nodes.forEach((n, idx) => {
    const x = xOf(idx);
    const isSel = n.id === selectedNodeId;
    if (isSel) {
      svg.append(svgEl("line", { x1: x, x2: x, y1: pad.top, y2: pad.top + plotH, class: "ow-cursor-line" }));
    }
    const anchor = idx === 0 ? "start" : idx === nodes.length - 1 ? "end" : "middle";
    if (idx === 0 || idx === nodes.length - 1 || idx % 2 === 0) {
      svg.append(svgEl("text", { x, y: height - 7, "text-anchor": anchor, class: "ow-axis" }, n.time.slice(3)));
    }
    const g = svgEl("g", { class: "ow-pin" });
    g.append(svgEl("circle", { cx: x, cy: yWind(n.windKt), r: isSel ? 5 : 3.4, fill: "var(--ow-danger)", stroke: "#fff", "stroke-width": 1.2 }));
    g.append(svgEl("circle", { cx: x, cy: yPres(n.pressureHpa), r: isSel ? 5 : 3.4, fill: "var(--ow-astro)", stroke: "#fff", "stroke-width": 1.2 }));
    g.append(svgEl("rect", { x: x - 14, y: pad.top, width: 28, height: plotH, class: "ow-hit" }));
    g.addEventListener("click", () => onSelectNode(n.id));
    svg.append(g);
  });

  return svg;
}

function renderGoesLiveViewer(store, band, node) {
  const { state } = store;
  const apiBand = GOES_BAND_API[band.id] || "GEOCOLOR";
  const sectorCode = state.storm.goesSectorCode || "taw";
  const src = `./satellite/goes/${sectorCode}/${apiBand}.jpg`;
  const lonStr = `${Math.abs(node.lon).toFixed(1)}°${node.lon >= 0 ? "E" : "W"}`;

  const img = el("img", {
    className: "ow-goes-img",
    src,
    alt: `NOAA GOES 实时 ${band.name} (${sectorCode.toUpperCase()}) 卫星云图`,
  });
  const fallbackBox = el("div", { className: "ow-goes-fallback" },
    el("strong", {}, `NOAA GOES ${band.name}（当前环境离线）`),
    el("p", { className: "ow-muted" }, `联网环境下将自动加载 NOAA NESDIS 实时 ${sectorCode.toUpperCase()} 扇区 ${band.id} 云图。`),
  );
  fallbackBox.style.display = "none";

  img.addEventListener("load", () => {
    img.style.display = "block";
    fallbackBox.style.display = "none";
    if (state.storm.goesLiveStatus !== "live") {
      state.storm.goesLiveStatus = "live";
      store.bump();
    }
  });
  img.addEventListener("error", () => {
    img.style.display = "none";
    fallbackBox.style.display = "flex";
    if (state.storm.goesLiveStatus !== "offline") {
      state.storm.goesLiveStatus = "offline";
      store.bump();
    }
  });

  return el("div", { className: "ow-goes-frame" },
    img,
    fallbackBox,
    el("div", { className: "ow-goes-caption" },
      el("span", {}, `${band.name} · ${band.summary}`),
      el("span", { className: "ow-goes-meta-text" }, `焦点 ${node.time} (${node.lat.toFixed(1)}°N, ${lonStr}) · ${band.peakRange}`),
    ),
  );
}

export function renderStormWorkspace(store) {
  const { state } = store;
  const storm = state.storm.storms.find((s) => s.id === state.storm.selectedStormId) || state.storm.storms[0];
  const node = storm.track.find((n) => n.id === state.storm.selectedNodeId) || storm.track[storm.track.length - 1];
  const band = store.goesBands.find((b) => b.id === state.storm.goesBand) || store.goesBands[0];

  const selectNode = (id) => {
    state.storm.selectedNodeId = id;
    store.bump();
  };

  const goesBadge =
    state.storm.goesLiveStatus === "live"
      ? el("span", { className: "ow-pill ow-pill--ok" }, "• NOAA 实时云图")
      : state.storm.goesLiveStatus === "offline"
        ? el("span", { className: "ow-pill ow-pill--warn" }, "• 离线状态")
        : el("span", { className: "ow-pill" }, "正在拉取 GOES…");

  return [
    el("section", { className: "ow-card" },
      el("div", { className: "ow-card-head" },
        el("h3", { className: "ow-card-title" }, "热带气旋实时海图路径与强度演变"),
        sourceModeBadge(state.storm.sourceMode),
      ),
      el("div", { className: "ow-row-wrap" },
        el("select", {
          className: "ow-select ow-select--grow",
          "aria-label": "选择热带气旋案例",
          onChange: (e) => {
            state.storm.selectedStormId = e.target.value;
            const next = state.storm.storms.find((s) => s.id === e.target.value);
            if (next) {
              state.storm.selectedNodeId = next.track[next.track.length - 1].id;
              state.storm.goesSectorCode = next.basin === "ecs" ? "tpw" : "taw";
            }
            store.bump();
          },
        }, state.storm.storms.map((s) => el("option", { value: s.id, selected: s.id === storm.id }, s.name))),
        el("span", { className: "ow-pill ow-pill--danger" }, `${node.cat} · ${node.windKt} kt`),
      ),
      el("div", { className: "ow-chips" },
        [["auto", "海洋底图"], ["satellite", "卫星底图"], ["dark", "暗色底图"]].map(([id, lbl]) =>
          el("button", {
            type: "button",
            className: "ow-chip",
            "aria-pressed": String(state.storm.basemap === id),
            onClick: () => {
              state.storm.basemap = id;
              store.bump();
            },
          }, lbl),
        ),
      ),
      renderRealStormMap(store, storm, node.id, selectNode),
      el("div", { className: "ow-kpi-grid ow-kpi-grid--3" },
        el("div", { className: "ow-kpi ow-kpi--danger" },
          el("span", { className: "ow-kpi__label" }, "最大持续风速"),
          el("span", { className: "ow-kpi__val" }, `${node.windKt} kt`),
          el("span", { className: "ow-kpi__sub" }, `${(node.windKt * 0.514).toFixed(1)} m/s`),
        ),
        el("div", { className: "ow-kpi ow-kpi--sea" },
          el("span", { className: "ow-kpi__label" }, "最低中心气压"),
          el("span", { className: "ow-kpi__val" }, `${node.pressureHpa} hPa`),
          el("span", { className: "ow-kpi__sub" }, node.move),
        ),
        el("div", { className: "ow-kpi ow-kpi--warn" },
          el("span", { className: "ow-kpi__label" }, "STOFS 峰值增水"),
          el("span", { className: "ow-kpi__val" }, `+${storm.stofsSummary.peakSurgeM} m`),
          el("span", { className: "ow-kpi__sub" }, `RMSE ${storm.stofsSummary.rmseM}m`),
        ),
      ),
      renderIntensitySvg(storm, node.id, selectNode),
    ),
    el("section", { className: "ow-card" },
      el("div", { className: "ow-card-head" },
        el("h3", { className: "ow-card-title" }, "NOAA GOES-18/19 实时多光谱卫星云图"),
        goesBadge,
      ),
      el("div", { className: "ow-row-wrap" },
        el("select", {
          className: "ow-select ow-select--grow",
          "aria-label": "切换 GOES 卫星观测扇区",
          onChange: (e) => {
            state.storm.goesSectorCode = e.target.value;
            const found = GOES_SECTORS.find((s) => s.code === e.target.value);
            if (found) state.storm.goesSector = found.label;
            state.storm.goesLiveStatus = "loading";
            store.bump();
          },
        }, GOES_SECTORS.map((s) => el("option", { value: s.code, selected: s.code === state.storm.goesSectorCode }, s.label))),
      ),
      el("div", { className: "ow-chips" },
        store.goesBands.map((b) =>
          el("button", {
            type: "button",
            className: "ow-chip",
            "aria-pressed": String(b.id === band.id),
            onClick: () => {
              state.storm.goesBand = b.id;
              state.storm.goesLiveStatus = "loading";
              store.bump();
            },
          }, b.id),
        ),
      ),
      renderGoesLiveViewer(store, band, node),
    ),
  ];
}
