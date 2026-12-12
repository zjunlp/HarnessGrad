/**
 * Tab 1: Real Leaflet Ocean Basin Map & Live Station/Buoy Observatory.
 * Uses host-proxied Esri World Ocean / Satellite / CARTO tiles + Natural Earth offline fallback,
 * searchable NOAA CO-OPS & NDBC station catalog (`coastal.stations`), and live `coastal.readings`.
 */
import { el, svgEl, sourceModeBadge } from "../ui.mjs";
import { beaufortScale, cardinalDirection, douglasWaveScale } from "../engines/ocean-physics.mjs";
import { basemapMeta, ensureLeafletMap, resolveEffectiveBasemap } from "./leaflet-map.mjs";

const BASEMAP_CHOICES = [
  ["auto", "自动海洋"],
  ["ocean", "海洋地形"],
  ["satellite", "卫星影像"],
  ["dark", "暗色海图"],
  ["light", "标准底图"],
];

function renderRealBasinMap(store) {
  const { state } = store;
  const basin = store.basins.find((b) => b.id === state.map.basinId) || store.basins[0];
  const active = store.selectedStation();
  const companion = store.nearestCompanion(active);

  const mapCtrl = ensureLeafletMap("basin-map", {
    height: 274,
    ariaLabel: `${basin.name} 真实交互式海图`,
    onTileStatus: (status, style) => {
      if (state.map.tileStatus !== status || state.map.tileStyleLoaded !== style) {
        state.map.tileStatus = status;
        state.map.tileStyleLoaded = style;
        store.bump();
      }
    },
  });

  const bounds = [
    [basin.bounds.minLat, basin.bounds.minLon],
    [basin.bounds.maxLat, basin.bounds.maxLon],
  ];

  const visibleStations = state.map.stations.filter((s) => {
    if (state.map.networkFilter !== "all" && s.network !== state.map.networkFilter) return false;
    return true;
  });

  mapCtrl.sync({
    basemap: state.map.basemap,
    theme: state.theme,
    bounds,
    fitKey: `basin:${basin.id}`,
    maxFitZoom: 7,
    renderOverlays: (L, layerGroup) => {
      // Link line between selected station and nearest companion
      if (active && companion && state.map.networkFilter === "all") {
        L.polyline(
          [
            [active.lat, active.lon],
            [companion.lat, companion.lon],
          ],
          {
            color: state.theme === "dark" ? "#38bdf8" : "#0b7f94",
            weight: 1.6,
            dashArray: "5 5",
            opacity: 0.72,
            interactive: false,
          },
        ).addTo(layerGroup);
      }

      // Argo floats (clickable -> jumps to Tab 4)
      for (const fl of state.profile.floats) {
        const icon = L.divIcon({
          className: "ow-l-pin ow-l-pin--argo",
          html: `<span class="ow-l-tri" title="Argo ${fl.id}"></span>`,
          iconSize: [24, 24],
          iconAnchor: [12, 12],
        });
        const marker = L.marker([fl.lat, fl.lon], { icon, title: `Argo 剖面浮标 ${fl.id}` });
        marker.bindTooltip(`Argo ${fl.id} · ${fl.name}`, { direction: "top", offset: [0, -8] });
        marker.on("click", () => {
          state.profile.selectedFloatId = fl.id;
          store.recomputeProfile();
          state.activeTab = "profile";
          store.bump({ tone: "info", text: `已跳转至 Argo 浮标 ${fl.id} 温盐深剖面。` });
        });
        marker.addTo(layerGroup);
      }

      // Station & Buoy markers
      for (const st of visibleStations) {
        const isSel = st.id === state.map.selectedStationId;
        if (isSel) {
          L.circleMarker([st.lat, st.lon], {
            radius: 14,
            color: st.network === "buoy" ? "#f59f00" : "#0ea5b7",
            weight: 2,
            fillColor: st.network === "buoy" ? "#f59f00" : "#0ea5b7",
            fillOpacity: 0.18,
            interactive: false,
          }).addTo(layerGroup);
        }

        if (st.network === "buoy") {
          const icon = L.divIcon({
            className: `ow-l-pin ow-l-pin--buoy${isSel ? " is-selected" : ""}`,
            html: `<span class="ow-l-diamond"></span>`,
            iconSize: [24, 24],
            iconAnchor: [12, 12],
          });
          const marker = L.marker([st.lat, st.lon], { icon, title: `${st.zhName} (${st.id})` });
          marker.bindTooltip(`浮标 ${st.zhName} (${st.id})`, { direction: "top", offset: [0, -8] });
          marker.on("click", () => store.selectStation(st.id, { switchBasin: false, tryLive: true }));
          marker.addTo(layerGroup);
        } else {
          const marker = L.circleMarker([st.lat, st.lon], {
            radius: isSel ? 7.5 : 5.5,
            color: "#ffffff",
            weight: isSel ? 2.2 : 1.5,
            fillColor: isSel ? "#06b6d4" : "#0b7f94",
            fillOpacity: 0.96,
          });
          marker.bindTooltip(`验潮站 ${st.zhName} (${st.id})`, { direction: "top", offset: [0, -8] });
          marker.on("click", () => store.selectStation(st.id, { switchBasin: false, tryLive: true }));
          marker.addTo(layerGroup);
        }
      }

      // Agent published custom pins
      for (const ov of state.map.customOverlays) {
        if (!Number.isFinite(ov.lat) || !Number.isFinite(ov.lon)) continue;
        const marker = L.circleMarker([ov.lat, ov.lon], {
          radius: 7,
          color: "#ffffff",
          weight: 2,
          fillColor: "#e03131",
          fillOpacity: 0.95,
        });
        marker.bindTooltip(`${ov.label}${ov.summary ? `：${ov.summary}` : ""}`, { direction: "top" });
        marker.addTo(layerGroup);
      }
    },
  });

  return { mapCtrl, element: mapCtrl.element };
}

function renderTideHydrographSvg(readings, station) {
  const levelPts = readings?.feeds?.level?.points || [];
  const predPts = readings?.feeds?.prediction?.points || [];
  const width = 620;
  const height = 196;
  const pad = { top: 18, right: 24, bottom: 24, left: 46 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "ow-svg",
    role: "img",
    "aria-label": `${station.zhName} 实测潮位与天文潮预报曲线`,
  });

  const allPts = [...levelPts, ...predPts];
  if (allPts.length < 2) {
    svg.append(svgEl("text", { x: width / 2, y: height / 2, "text-anchor": "middle", class: "ow-axis" }, "暂无有效潮位点"));
    return svg;
  }

  const minT = Math.min(...allPts.map((p) => p.time));
  const maxT = Math.max(...allPts.map((p) => p.time));
  const spanT = Math.max(1000, maxT - minT);
  const vals = allPts.map((p) => p.value);
  if (readings?.threshold?.minor !== undefined) vals.push(readings.threshold.minor);
  let minY = Math.min(...vals);
  let maxY = Math.max(...vals);
  const margin = Math.max(0.25, (maxY - minY) * 0.14);
  minY -= margin;
  maxY += margin;

  const xOf = (t) => pad.left + ((t - minT) / spanT) * plotW;
  const yOf = (v) => pad.top + ((maxY - v) / (maxY - minY)) * plotH;

  for (let i = 0; i <= 3; i++) {
    const v = minY + ((maxY - minY) * i) / 3;
    const y = yOf(v);
    svg.append(svgEl("line", { x1: pad.left, x2: width - pad.right, y1: y, y2: y, class: "ow-grid" }));
    svg.append(svgEl("text", { x: pad.left - 6, y: y + 3, "text-anchor": "end", class: "ow-axis" }, `${v.toFixed(1)}m`));
  }

  for (let i = 0; i <= 4; i++) {
    const t = minT + (spanT * i) / 4;
    const x = xOf(t);
    const d = new Date(t);
    const lbl = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}Z`;
    const anchor = i === 0 ? "start" : i === 4 ? "end" : "middle";
    svg.append(svgEl("text", { x, y: height - 7, "text-anchor": anchor, class: "ow-axis" }, lbl));
  }

  if (readings?.threshold?.minor !== undefined) {
    const ty = yOf(readings.threshold.minor);
    svg.append(svgEl("line", { x1: pad.left, x2: width - pad.right, y1: ty, y2: ty, class: "ow-flood-line" }));
    svg.append(svgEl("text", { x: width - pad.right, y: ty - 4, "text-anchor": "end", class: "ow-flood-label" },
      `轻度淹水 ${readings.threshold.minor.toFixed(2)}m`));
  }

  if (predPts.length >= 2) {
    const d = predPts.map((p, i) => `${i === 0 ? "M" : "L"}${xOf(p.time).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(" ");
    svg.append(svgEl("path", { d, class: "ow-line-astro", fill: "none" }));
  }

  if (levelPts.length >= 2) {
    const d = levelPts.map((p, i) => `${i === 0 ? "M" : "L"}${xOf(p.time).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(" ");
    const base = pad.top + plotH;
    const area = `${d} L${xOf(levelPts[levelPts.length - 1].time).toFixed(1)},${base} L${xOf(levelPts[0].time).toFixed(1)},${base} Z`;
    svg.append(svgEl("path", { d: area, class: "ow-area-sea" }));
    svg.append(svgEl("path", { d, class: "ow-line-sea", fill: "none" }));
  }

  return svg;
}

function renderCompassRoseSvg(windDirDeg, windMs, waveM) {
  const size = 152;
  const cx = size / 2;
  const cy = size / 2;
  const r = 52;
  const svg = svgEl("svg", {
    viewBox: `0 0 ${size} ${size}`,
    class: "ow-compass-svg",
    role: "img",
    "aria-label": "风向海况罗盘",
  });
  svg.append(svgEl("circle", { cx, cy, r, class: "ow-compass-ring" }));
  svg.append(svgEl("circle", { cx, cy, r: r * 0.62, class: "ow-compass-ring ow-compass-ring--inner" }));
  for (const [deg, lbl] of [[0, "N"], [90, "E"], [180, "S"], [270, "W"]]) {
    const rad = ((deg - 90) * Math.PI) / 180;
    const tx = cx + (r + 12) * Math.cos(rad);
    const ty = cy + (r + 12) * Math.sin(rad) + 3.5;
    svg.append(svgEl("text", { x: tx, y: ty, "text-anchor": "middle", class: "ow-axis" }, lbl));
  }
  if (Number.isFinite(windDirDeg)) {
    const rad = ((windDirDeg - 90) * Math.PI) / 180;
    const ax = cx + (r - 8) * Math.cos(rad);
    const ay = cy + (r - 8) * Math.sin(rad);
    svg.append(svgEl("line", { x1: cx, y1: cy, x2: ax, y2: ay, class: "ow-compass-arrow" }));
    svg.append(svgEl("circle", { cx: ax, cy: ay, r: 4, class: "ow-compass-tip" }));
  }
  svg.append(svgEl("circle", { cx, cy, r: 3.5, class: "ow-compass-hub" }));
  svg.append(svgEl("text", { x: cx, y: cy + 20, "text-anchor": "middle", class: "ow-compass-val" },
    `${Number.isFinite(windMs) ? `${windMs.toFixed(1)} m/s` : "—"} · ${Number.isFinite(waveM) ? `${waveM.toFixed(1)}m` : "—"}`));
  return svg;
}

function searchStations(store, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return [];
  const seen = new Set();
  const matches = [];
  const pushIfMatch = (item) => {
    if (seen.has(item.id)) return;
    const hay = `${item.id} ${item.name || ""} ${item.zhName || ""} ${item.region || ""}`.toLowerCase();
    if (hay.includes(q)) {
      seen.add(item.id);
      matches.push(item);
    }
  };
  for (const s of store.state.map.stations) pushIfMatch(s);
  for (const s of store.state.map.remoteCatalog) {
    if (matches.length >= 8) break;
    pushIfMatch(s);
  }
  return matches.slice(0, 8);
}

export function renderMapWorkspace(store) {
  const { state } = store;
  const st = store.selectedStation();
  const comp = store.nearestCompanion(st);
  const readings = state.map.readings;
  const feeds = readings?.feeds || {};
  const lastVal = (k) => {
    const pts = feeds[k]?.points || [];
    return pts.length ? pts[pts.length - 1].value : null;
  };

  const { mapCtrl, element: mapEl } = renderRealBasinMap(store);
  const effectiveStyle = resolveEffectiveBasemap(state.map.basemap, state.theme);
  const mapSourceText =
    state.map.tileStatus === "live"
      ? `底图：${basemapMeta(effectiveStyle).label}（可滚轮缩放、拖拽漫游）`
      : "底图：Natural Earth 离线矢量海岸线（联网后自动叠加 Esri 海洋地形瓦片）";
  const searchHits = searchStations(store, state.map.searchQuery);

  const mapCard = el("section", { className: "ow-card" },
    el("div", { className: "ow-card-head" },
      el("h3", { className: "ow-card-title" }, "实时交互海图与站点观测"),
      el("div", { className: "ow-pills" },
        sourceModeBadge(state.map.sourceMode),
        el("button", {
          type: "button",
          className: "ow-btn ow-btn--sm",
          disabled: state.map.loading,
          onClick: () => void store.refreshLiveStation({ fresh: true }),
        }, state.map.loading ? "刷新中…" : "刷新实时 NOAA"),
      ),
    ),
    el("div", { className: "ow-row-wrap" },
      el("select", {
        className: "ow-select ow-select--grow",
        "aria-label": "切换观测海区",
        onChange: (e) => {
          state.map.basinId = e.target.value;
          const firstInBasin = state.map.stations.find((s) => s.basin === state.map.basinId);
          if (firstInBasin) store.selectStation(firstInBasin.id, { switchBasin: false, tryLive: true });
          else store.bump();
        },
      }, store.basins.map((b) => el("option", { value: b.id, selected: b.id === state.map.basinId }, b.name))),
      el("div", { className: "ow-chips" },
        [["all", "全部"], ["tide", "潮位站"], ["buoy", "浮标"]].map(([id, lbl]) =>
          el("button", {
            type: "button",
            className: "ow-chip",
            "aria-pressed": String(state.map.networkFilter === id),
            onClick: () => {
              state.map.networkFilter = id;
              store.bump();
            },
          }, lbl),
        ),
      ),
    ),
    // Real station catalog search + basemap switcher
    el("div", { className: "ow-search-bar" },
      el("input", {
        type: "search",
        className: "ow-input",
        value: state.map.searchQuery,
        "aria-label": "搜索全球 NOAA 验潮站或 NDBC 浮标",
        placeholder: state.map.catalogLoaded
          ? `搜索站名或站号（已载入 ${state.map.remoteCatalog.length} 个 NOAA 实测站）`
          : "搜索站名或站号（如 8443970、9414290、Boston、44013…）",
        onInput: (e) => {
          state.map.searchQuery = e.target.value;
          store.bump();
        },
      }),
      searchHits.length
        ? el("div", { className: "ow-search-hits", role: "listbox", "aria-label": "匹配观测站" },
            searchHits.map((hit) =>
              el("button", {
                type: "button",
                className: "ow-search-hit",
                onClick: () => {
                  state.map.searchQuery = "";
                  store.selectStation(hit.id, { switchBasin: false, tryLive: true });
                  mapCtrl.flyTo(hit.lat, hit.lon, 8);
                },
              },
                el("span", { className: "ow-search-hit__name" }, `${hit.network === "buoy" ? "浮标" : "潮位"} ${hit.zhName || hit.name}`),
                el("span", { className: "ow-search-hit__id" }, `${hit.id}${hit.region ? ` · ${hit.region}` : ""}`),
              ),
            ),
          )
        : null,
    ),
    el("div", { className: "ow-chips" },
      BASEMAP_CHOICES.map(([id, lbl]) =>
        el("button", {
          type: "button",
          className: "ow-chip",
          "aria-pressed": String(state.map.basemap === id),
          onClick: () => {
            state.map.basemap = id;
            store.bump();
          },
        }, lbl),
      ),
    ),
    mapEl,
    el("div", { className: "ow-map-caption" },
      el("div", { className: "ow-legend" },
        el("span", { className: "ow-legend-item" }, el("span", { className: "ow-dot ow-dot--sea" }), "CO-OPS 验潮站"),
        el("span", { className: "ow-legend-item" }, el("span", { className: "ow-dot ow-dot--warn" }), "NDBC 气象浮标"),
        el("span", { className: "ow-legend-item" }, el("span", { className: "ow-dot ow-dot--violet" }), "Argo 温盐浮标"),
      ),
      el("span", { className: "ow-map-attr" }, mapSourceText),
    ),
    el("div", { className: "ow-chips" },
      state.map.stations
        .filter((s) => s.basin === state.map.basinId && (state.map.networkFilter === "all" || s.network === state.map.networkFilter))
        .map((s) =>
          el("button", {
            type: "button",
            className: "ow-chip",
            "aria-pressed": String(s.id === state.map.selectedStationId),
            onClick: () => {
              store.selectStation(s.id, { switchBasin: false, tryLive: true });
              mapCtrl.flyTo(s.lat, s.lon, 7);
            },
          }, `${s.network === "buoy" ? "浮标" : "潮位"} ${s.zhName}`),
        ),
    ),
  );

  // Station detail card (Tide vs Buoy)
  let detailCard;
  if (st.network === "tide") {
    const latestLevel = lastVal("level");
    const latestPred = lastVal("prediction");
    const residual = latestLevel !== null && latestPred !== null ? latestLevel - latestPred : null;
    const clearance = readings?.threshold?.minor !== undefined && latestLevel !== null
      ? readings.threshold.minor - latestLevel
      : null;

    detailCard = el("section", { className: "ow-card" },
      el("div", { className: "ow-card-head" },
        el("h3", { className: "ow-card-title" }, `${st.zhName} (${st.id}) · 潮位与增水`),
        el("div", { className: "ow-pills" },
          el("span", { className: "ow-pill ow-pill--sea" }, `基准 ${st.datum}`),
          [24, 48, 72].map((h) =>
            el("button", {
              type: "button",
              className: "ow-chip",
              "aria-pressed": String(state.map.hours === h),
              onClick: () => {
                state.map.hours = h;
                void store.refreshLiveStation();
              },
            }, `${h}h`),
          ),
        ),
      ),
      el("div", { className: "ow-kpi-grid ow-kpi-grid--3" },
        el("div", { className: "ow-kpi ow-kpi--sea" },
          el("span", { className: "ow-kpi__label" }, "最新实测水位"),
          el("span", { className: "ow-kpi__val" }, latestLevel !== null ? `${latestLevel.toFixed(2)} m` : "—"),
        ),
        el("div", { className: residual !== null && Math.abs(residual) > 0.2 ? "ow-kpi ow-kpi--warn" : "ow-kpi" },
          el("span", { className: "ow-kpi__label" }, "非潮增水残差"),
          el("span", { className: "ow-kpi__val" }, residual !== null ? `${residual >= 0 ? "+" : ""}${residual.toFixed(2)} m` : "—"),
        ),
        el("div", { className: clearance !== null && clearance < 0.4 ? "ow-kpi ow-kpi--danger" : "ow-kpi ow-kpi--ok" },
          el("span", { className: "ow-kpi__label" }, "距轻度淹水裕度"),
          el("span", { className: "ow-kpi__val" }, clearance !== null ? `${clearance.toFixed(2)} m` : "无阈值"),
        ),
      ),
      renderTideHydrographSvg(readings, st),
      el("div", { className: "ow-row-wrap" },
        el("button", {
          type: "button",
          className: "ow-btn ow-btn--primary",
          onClick: () => store.sendCurrentStationToQc(),
        }, "送入潮位质控台深度核查 →"),
        comp
          ? el("button", {
              type: "button",
              className: "ow-btn",
              onClick: () => {
                store.selectStation(comp.id, { switchBasin: true, tryLive: true });
                mapCtrl.flyTo(comp.lat, comp.lon, 7);
              },
            }, `切换至最近浮标 ${comp.id} (${comp.distanceKm}km)`)
          : null,
      ),
    );
  } else {
    const wave = lastVal("wave");
    const period = lastVal("period");
    const wind = lastVal("wind");
    const dir = lastVal("direction");
    const water = lastVal("water");
    const pressure = lastVal("pressure");
    const bf = beaufortScale(wind);
    const dg = douglasWaveScale(wave);
    const dirInfo = cardinalDirection(dir);

    detailCard = el("section", { className: "ow-card" },
      el("div", { className: "ow-card-head" },
        el("h3", { className: "ow-card-title" }, `${st.zhName} (${st.id}) · 海况与风浪罗盘`),
        el("div", { className: "ow-pills" },
          el("span", { className: `ow-pill ow-pill--${bf.tone}` }, `蒲福 ${bf.label}`),
          el("span", { className: `ow-pill ow-pill--${dg.tone}` }, `道格拉斯 ${dg.label}`),
        ),
      ),
      el("div", { className: "ow-buoy-layout" },
        renderCompassRoseSvg(dir, wind, wave),
        el("div", { className: "ow-kpi-grid ow-kpi-grid--2" },
          el("div", { className: "ow-kpi ow-kpi--sea" },
            el("span", { className: "ow-kpi__label" }, "有效波高 / 主波周期"),
            el("span", { className: "ow-kpi__val" }, `${wave !== null ? `${wave.toFixed(2)}m` : "—"} / ${period !== null ? `${period.toFixed(1)}s` : "—"}`),
          ),
          el("div", { className: "ow-kpi" },
            el("span", { className: "ow-kpi__label" }, "风速 / 风向"),
            el("span", { className: "ow-kpi__val" }, `${wind !== null ? `${wind.toFixed(1)} m/s` : "—"} ${dirInfo.code}`),
          ),
          el("div", { className: "ow-kpi" },
            el("span", { className: "ow-kpi__label" }, "海表温度 (SST)"),
            el("span", { className: "ow-kpi__val" }, water !== null ? `${water.toFixed(1)} °C` : "—"),
          ),
          el("div", { className: "ow-kpi" },
            el("span", { className: "ow-kpi__label" }, "海平面气压"),
            el("span", { className: "ow-kpi__val" }, pressure !== null ? `${pressure.toFixed(1)} hPa` : "—"),
          ),
        ),
      ),
      comp
        ? el("div", { className: "ow-row-wrap" },
            el("button", {
              type: "button",
              className: "ow-btn",
              onClick: () => {
                store.selectStation(comp.id, { switchBasin: true, tryLive: true });
                mapCtrl.flyTo(comp.lat, comp.lon, 7);
              },
            }, `联动最近验潮站 ${comp.zhName} (${comp.distanceKm}km)`),
          )
        : null,
    );
  }

  return [mapCard, detailCard];
}
