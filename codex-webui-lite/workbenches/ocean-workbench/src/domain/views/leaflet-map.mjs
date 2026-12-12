/**
 * Real commercial-grade Leaflet Web Mercator map engine for Ocean Workbench.
 * - Uses host-proxied real map tile APIs (`./tiles/{style}/{z}/{x}/{y}.png`):
 *     ocean     -> Esri World Ocean Base (bathymetry + coastlines) + Ocean Reference labels
 *     satellite -> Esri World Imagery + Ocean Reference labels
 *     dark      -> CARTO Dark Matter
 *     light     -> CARTO Voyager
 * - Renders real bundled Natural Earth v5.1.2 global land polygons underneath
 *   so offline / sandbox environments NEVER show blank canvases or fake schematic lines.
 * - Keeps Leaflet map instances persistent across UI re-renders for smooth 60fps pan & zoom.
 */
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import landData from "../data/land.json";

const TRANSPARENT_PIXEL =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const LAND_GEOJSON = {
  type: "FeatureCollection",
  features: (landData.world || []).map((coordinates) => ({
    type: "Feature",
    geometry: { type: "Polygon", coordinates },
    properties: {},
  })),
};

const BASEMAP_META = {
  ocean: { label: "Esri World Ocean 海洋地形底图", hasLabels: true },
  satellite: { label: "Esri World Imagery 卫星底图", hasLabels: true },
  dark: { label: "CARTO Dark Matter 暗色海图", hasLabels: false },
  light: { label: "CARTO Voyager 标准底图", hasLabels: false },
};

const controllers = new Map();

export function resolveEffectiveBasemap(requested, theme) {
  if (requested && requested !== "auto" && BASEMAP_META[requested]) return requested;
  return theme === "dark" ? "dark" : "ocean";
}

export function basemapMeta(style) {
  return BASEMAP_META[style] || BASEMAP_META.ocean;
}

export function ensureLeafletMap(key, { height = 276, ariaLabel = "交互式真实海图", onTileStatus } = {}) {
  let ctrl = controllers.get(key);
  if (!ctrl) {
    const wrap = document.createElement("div");
    wrap.className = "ow-leaflet-wrap";
    wrap.dataset.visual = "leaflet-map";
    wrap.style.height = `${height}px`;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", ariaLabel);

    const canvas = document.createElement("div");
    canvas.className = "ow-leaflet-canvas";
    wrap.append(canvas);

    const map = L.map(canvas, {
      center: [39.5, -72.0],
      zoom: 5,
      minZoom: 2,
      maxZoom: 13,
      zoomControl: true,
      attributionControl: false,
      worldCopyJump: true,
      preferCanvas: false,
    });

    // Bottom vector pane: real Natural Earth global coastlines (instant paint & offline fallback)
    const vectorPane = map.createPane("owVectorFallback");
    vectorPane.style.zIndex = "180";
    vectorPane.style.pointerEvents = "none";

    const vectorLayer = L.geoJSON(LAND_GEOJSON, {
      pane: "owVectorFallback",
      interactive: false,
      style: {
        fillColor: "#ebe6da",
        fillOpacity: 1,
        color: "#6b859a",
        weight: 0.9,
      },
    }).addTo(map);

    const overlayGroup = L.layerGroup().addTo(map);

    ctrl = {
      wrap,
      canvas,
      map,
      vectorLayer,
      overlayGroup,
      baseTileLayer: null,
      labelTileLayer: null,
      activeBasemap: null,
      activeTheme: null,
      lastFitKey: null,
      liveTiles: 0,
      tileErrors: 0,
      status: "loading",
      onTileStatus,
    };

    const resizeObserver = new ResizeObserver(() => {
      if (wrap.isConnected && wrap.clientWidth > 0 && wrap.clientHeight > 0) {
        map.invalidateSize(false);
      }
    });
    resizeObserver.observe(wrap);
    controllers.set(key, ctrl);
  }

  ctrl.onTileStatus = onTileStatus;
  ctrl.wrap.style.height = `${height}px`;

  return {
    element: ctrl.wrap,
    sync({ basemap, theme, bounds, fitKey, maxFitZoom = 7, renderOverlays }) {
      const effectiveStyle = resolveEffectiveBasemap(basemap, theme);

      if (ctrl.activeTheme !== theme) {
        ctrl.activeTheme = theme;
        const isDark = theme === "dark";
        ctrl.vectorLayer.setStyle({
          fillColor: isDark ? "#172b3c" : "#ebe6da",
          fillOpacity: 1,
          color: isDark ? "#3f6987" : "#6b859a",
          weight: 0.9,
        });
      }

      if (ctrl.activeBasemap !== effectiveStyle) {
        ctrl.activeBasemap = effectiveStyle;
        ctrl.liveTiles = 0;
        ctrl.tileErrors = 0;
        ctrl.status = "loading";
        if (ctrl.baseTileLayer) ctrl.map.removeLayer(ctrl.baseTileLayer);
        if (ctrl.labelTileLayer) ctrl.map.removeLayer(ctrl.labelTileLayer);
        ctrl.baseTileLayer = null;
        ctrl.labelTileLayer = null;

        const baseLayer = L.tileLayer(`./tiles/${effectiveStyle}/{z}/{x}/{y}.png`, {
          minZoom: 2,
          maxZoom: 13,
          errorTileUrl: TRANSPARENT_PIXEL,
          updateWhenIdle: true,
        });
        baseLayer.on("tileload", (ev) => {
          if (ev?.tile?.src === TRANSPARENT_PIXEL) return;
          ctrl.liveTiles += 1;
          if (ctrl.status !== "live") {
            ctrl.status = "live";
            ctrl.onTileStatus?.("live", effectiveStyle);
          }
        });
        baseLayer.on("tileerror", () => {
          ctrl.tileErrors += 1;
          if (ctrl.liveTiles === 0 && ctrl.tileErrors >= 2 && ctrl.status !== "fallback") {
            ctrl.status = "fallback";
            ctrl.onTileStatus?.("fallback", effectiveStyle);
          }
        });
        baseLayer.addTo(ctrl.map);
        ctrl.baseTileLayer = baseLayer;

        if (BASEMAP_META[effectiveStyle]?.hasLabels) {
          const refLayer = L.tileLayer(`./tiles/ocean-ref/{z}/{x}/{y}.png`, {
            minZoom: 2,
            maxZoom: 13,
            errorTileUrl: TRANSPARENT_PIXEL,
            opacity: 0.92,
            updateWhenIdle: true,
          });
          refLayer.addTo(ctrl.map);
          ctrl.labelTileLayer = refLayer;
        }
      }

      ctrl.overlayGroup.clearLayers();
      renderOverlays?.(L, ctrl.overlayGroup, ctrl.map);

      const shouldFit = Boolean(bounds && fitKey && ctrl.lastFitKey !== fitKey);
      if (shouldFit) ctrl.lastFitKey = fitKey;

      requestAnimationFrame(() => {
        if (!ctrl.wrap.isConnected) return;
        ctrl.map.invalidateSize(false);
        if (shouldFit && bounds) {
          ctrl.map.fitBounds(bounds, { padding: [22, 22], maxZoom: maxFitZoom, animate: false });
        }
      });
    },
    flyTo(lat, lon, zoom = 7) {
      requestAnimationFrame(() => {
        if (!ctrl.wrap.isConnected) return;
        ctrl.map.invalidateSize(false);
        ctrl.map.setView([lat, lon], Math.max(ctrl.map.getZoom(), zoom), { animate: true });
      });
    },
  };
}
