import { Maximize, Minus, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Network, Station } from "./data-types";
import { pointerPosition, useCanvas, type Point } from "./canvas";
import fallbackGeography from "./land.json";
import fineCoastline from "./coastline.json?url";

type View = { lon: number; y: number; zoom: number };
type Marker = Point & { stations: Station[] };
const radians = Math.PI / 180;
const projectLat = (lat: number) =>
  Math.log(Math.tan(Math.PI / 4 + (Math.max(-82, Math.min(82, lat)) * radians) / 2)) / radians;
const unprojectY = (y: number) => (2 * Math.atan(Math.exp(y * radians)) - Math.PI / 2) / radians;
const overviews: Record<Network, View> = {
  tide: { lon: -98, y: projectLat(37), zoom: 1 },
  buoy: { lon: -20, y: projectLat(25), zoom: 0.32 },
};
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const wrap = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;
const regionNames = [
  [-114, 39, "美国西部"],
  [-91, 37.5, "美国中部"],
  [-76, 36, "美国东部"],
  [-100, 53, "加拿大"],
  [-101, 23, "墨西哥"],
  [-91, 24, "墨西哥湾"],
  [-135, 33, "北太平洋"],
  [-58, 37, "北大西洋"],
  [-81, 17, "加勒比海"],
  [-155, 59, "阿拉斯加"],
  [-159, 24, "夏威夷"],
] as const;

function projectCoast(geography: { land: number[][][][]; lines: number[][][] }) {
  const project = (line: number[][]) => line.map(([lon, lat]) => ({ x: lon, y: projectLat(lat) }));
  const land = geography.land.map((polygon) => {
    const rings = polygon.map(project);
    const ring = rings[0];
    return {
      rings,
      left: Math.min(...ring.map(({ x }) => x)),
      right: Math.max(...ring.map(({ x }) => x)),
      bottom: Math.min(...ring.map(({ y }) => y)),
      top: Math.max(...ring.map(({ y }) => y)),
    };
  });
  return { land, borders: geography.lines.map(project) };
}

const quickCoast = projectCoast({ land: fallbackGeography.world, lines: [] });
let fineCoast: Promise<ReturnType<typeof projectCoast>> | undefined;

const fmtCoord = (value: number, pos: string, neg: string, digits = 2) =>
  `${Math.abs(value).toFixed(digits)}°${value >= 0 ? pos : neg}`;

function drawDiamond(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r, cy);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r, cy);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

function drawCompassRose(ctx: CanvasRenderingContext2D, cx: number, cy: number, dark: boolean) {
  ctx.save();
  ctx.translate(cx, cy);
  const r = 14;
  ctx.strokeStyle = dark ? "rgba(130, 212, 224, 0.36)" : "rgba(15, 76, 96, 0.32)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.stroke();

  // Cardinal crosshair ticks
  ctx.beginPath();
  ctx.moveTo(0, -r - 3);
  ctx.lineTo(0, r + 3);
  ctx.moveTo(-r - 3, 0);
  ctx.lineTo(r + 3, 0);
  ctx.stroke();

  // North pointer
  ctx.fillStyle = dark ? "#4ae5cc" : "#007468";
  ctx.beginPath();
  ctx.moveTo(0, -r + 1);
  ctx.lineTo(3.2, 0);
  ctx.lineTo(-3.2, 0);
  ctx.closePath();
  ctx.fill();

  // South pointer
  ctx.fillStyle = dark ? "rgba(155, 198, 214, 0.42)" : "rgba(25, 85, 105, 0.35)";
  ctx.beginPath();
  ctx.moveTo(0, r - 1);
  ctx.lineTo(3.2, 0);
  ctx.lineTo(-3.2, 0);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = dark ? "rgba(195, 232, 240, 0.78)" : "rgba(16, 60, 78, 0.75)";
  ctx.font = "600 8.5px ui-monospace, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  ctx.fillText("N", 0, -r - 4);
  ctx.restore();
}

function drawScaleBar(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  scale: number,
  centerLat: number,
  dark: boolean,
) {
  const kmPerDeg = 111.32 * Math.max(0.25, Math.cos(centerLat * radians));
  const pxPerKm = scale / kmPerDeg;
  if (!Number.isFinite(pxPerKm) || pxPerKm <= 0) return;

  const targetPx = Math.min(92, Math.max(46, width * 0.16));
  const niceSteps = [2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
  const km = niceSteps.find((step) => step * pxPerKm >= targetPx * 0.65) ?? 5000;
  const barPx = km * pxPerKm;
  if (barPx < 24 || barPx > width * 0.42) return;

  const x0 = 56;
  const y0 = height - 14;
  ctx.save();
  ctx.strokeStyle = dark ? "rgba(170, 224, 235, 0.7)" : "rgba(16, 62, 82, 0.65)";
  ctx.fillStyle = dark ? "rgba(182, 226, 236, 0.78)" : "rgba(16, 62, 82, 0.78)";
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(x0, y0 - 4);
  ctx.lineTo(x0, y0);
  ctx.lineTo(x0 + barPx, y0);
  ctx.lineTo(x0 + barPx, y0 - 4);
  ctx.stroke();

  ctx.font = "500 9.5px ui-monospace, monospace";
  ctx.textAlign = "left";
  ctx.textBaseline = "bottom";
  const nm = Math.round(km / 1.852);
  ctx.fillText(`${km} km · ${nm} nm`, x0, y0 - 4);
  ctx.restore();
}

export default function CoastalMap({
  stations,
  selected,
  crossing,
  network,
  onSelect,
}: {
  stations: Station[];
  selected: Station | undefined;
  crossing?: { station: Station; km: number };
  network: Network;
  onSelect: (station: Station) => void;
}) {
  const overview = overviews[network];
  const [view, setView] = useState<View>(overview);
  const [geography, setGeography] = useState(quickCoast);
  const [pointerCoords, setPointerCoords] = useState<{ lat: number; lon: number } | null>(null);
  useEffect(() => {
    let active = true;
    fineCoast ??= fetch(fineCoastline)
      .then((response) => {
        if (!response.ok) throw new Error("Could not load coastline");
        return response.json();
      })
      .then(projectCoast)
      .catch(() => {
        fineCoast = undefined;
        return quickCoast;
      });
    void fineCoast.then((result) => {
      if (active) setGeography(result);
    });
    return () => {
      active = false;
    };
  }, []);
  const cursor = useRef<{ id: number; point: Point; view: View; moved: boolean } | null>(null);
  const markers = useRef<Marker[]>([]);
  const viewRef = useRef(view);
  viewRef.current = view;
  const [hover, setHover] = useState<Marker>();
  const [dragging, setDragging] = useState(false);

  const canvas = useCanvas((ctx, width, height, dark) => {
    const scale = mapScale(width, view.zoom);
    const centerX = width / 2;
    const centerY = height / 2;
    const x = (lon: number) => centerX + (lon - view.lon) * scale;
    const y = (projected: number) => centerY - (projected - view.y) * scale;
    const screen = (lon: number, lat: number) => ({
      x: x(view.lon + wrap(lon - view.lon)),
      y: y(projectLat(lat)),
    });

    // Bathymetric pelagic background gradient
    const bg = ctx.createRadialGradient(
      width * 0.5,
      height * 0.42,
      width * 0.08,
      width * 0.5,
      height * 0.5,
      Math.max(width, height) * 0.85,
    );
    if (dark) {
      bg.addColorStop(0, "#0f2939");
      bg.addColorStop(0.55, "#0a1d2b");
      bg.addColorStop(1, "#06121c");
    } else {
      bg.addColorStop(0, "#e5f3f7");
      bg.addColorStop(0.6, "#cde5ef");
      bg.addColorStop(1, "#b8d7e5");
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // Nautical graticule + marginal lat/lon ticks
    const step = view.zoom >= 14 ? 1 : view.zoom >= 6 ? 2 : view.zoom >= 2 ? 10 : 20;
    const minLon = view.lon - centerX / scale;
    const maxLon = view.lon + centerX / scale;
    const minY = view.y - centerY / scale;
    const maxY = view.y + centerY / scale;

    ctx.lineWidth = 1;
    ctx.strokeStyle = dark ? "rgba(86, 162, 184, 0.14)" : "rgba(42, 110, 134, 0.16)";
    ctx.beginPath();
    const lonTicks: { px: number; lon: number }[] = [];
    for (let lon = Math.ceil(minLon / step) * step; lon < maxLon; lon += step) {
      const px = Math.round(x(lon)) + 0.5;
      ctx.moveTo(px, 0);
      ctx.lineTo(px, height);
      lonTicks.push({ px, lon: wrap(lon) });
    }
    const latTicks: { py: number; lat: number }[] = [];
    for (let lat = -80; lat <= 80; lat += step) {
      const py = Math.round(y(projectLat(lat))) + 0.5;
      if (py < 0 || py > height) continue;
      ctx.moveTo(0, py);
      ctx.lineTo(width, py);
      latTicks.push({ py, lat });
    }
    ctx.stroke();

    // Land polygons with bathymetric coastal shelf glow
    const path = (line: Point[], offset: number) => {
      line.forEach((point, index) => {
        const px = x(point.x + offset);
        const py = y(point.y);
        if (index) ctx.lineTo(px, py);
        else ctx.moveTo(px, py);
      });
    };
    ctx.save();
    ctx.shadowColor = dark ? "rgba(56, 206, 212, 0.24)" : "rgba(18, 128, 152, 0.18)";
    ctx.shadowBlur = dark ? 11 : 7;
    for (const offset of [-360, 0, 360]) {
      ctx.fillStyle = dark ? "#162a35" : "#eef3ec";
      ctx.strokeStyle = dark ? "#325b69" : "#8fb5b7";
      ctx.lineWidth = 1.05;
      for (const polygon of geography.land) {
        if (
          polygon.left + offset > maxLon ||
          polygon.right + offset < minLon ||
          polygon.bottom > maxY ||
          polygon.top < minY
        )
          continue;
        ctx.beginPath();
        for (const ring of polygon.rings) {
          path(ring, offset);
          ctx.closePath();
        }
        ctx.fill("evenodd");
        ctx.stroke();
      }
    }
    ctx.restore();

    // Crisp political/coast sub-borders without shadow
    for (const offset of [-360, 0, 360]) {
      ctx.strokeStyle = dark ? "rgba(72, 118, 134, 0.42)" : "rgba(148, 178, 174, 0.62)";
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      for (const line of geography.borders) path(line, offset);
      ctx.stroke();
    }

    // Marginal coordinate tick labels (subtle nautical engraving)
    ctx.save();
    ctx.font = "500 9px ui-monospace, monospace";
    ctx.fillStyle = dark ? "rgba(146, 198, 212, 0.56)" : "rgba(38, 92, 112, 0.58)";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (const { py, lat } of latTicks) {
      if (py < 28 || py > height - 42) continue;
      ctx.fillText(fmtCoord(lat, "N", "S", 0), 7, py - 6);
    }
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const { px, lon } of lonTicks) {
      if (px < 48 || px > width - 54) continue;
      ctx.fillText(fmtCoord(lon, "E", "W", 0), px, 7);
    }
    ctx.restore();

    if (view.zoom >= 0.55 && view.zoom < 3.2) {
      ctx.fillStyle = dark ? "rgba(146, 188, 202, 0.68)" : "rgba(48, 94, 112, 0.68)";
      ctx.font = "500 10.5px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const [lon, lat, name] of regionNames) {
        const point = screen(lon, lat);
        if (point.x < 34 || point.x > width - 34 || point.y < 24 || point.y > height - 30) continue;
        ctx.fillText(name, point.x, point.y);
      }
    }

    // Concentric nautical range rings & cross-network sightline when zoomed in on a station
    if (selected) {
      const origin = screen(selected.lon, selected.lat);
      const kmPerDeg = 111.32 * Math.max(0.25, Math.cos(selected.lat * radians));
      const pxPerKm = scale / kmPerDeg;

      if (view.zoom >= 3.5 && pxPerKm > 0.4) {
        ctx.save();
        ctx.setLineDash([3, 4]);
        ctx.lineWidth = 1;
        for (const km of [25, 50]) {
          const radius = km * pxPerKm;
          if (radius < 22 || radius > Math.max(width, height) * 0.72) continue;
          ctx.strokeStyle = dark ? "rgba(74, 229, 204, 0.2)" : "rgba(0, 118, 106, 0.18)";
          ctx.beginPath();
          ctx.arc(origin.x, origin.y, radius, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }

      if (crossing) {
        const target = screen(crossing.station.lon, crossing.station.lat);
        const distPx = Math.hypot(target.x - origin.x, target.y - origin.y);
        if (distPx > 22 && distPx < Math.max(width, height) * 1.4) {
          ctx.save();
          ctx.strokeStyle = dark ? "rgba(244, 181, 96, 0.58)" : "rgba(184, 102, 22, 0.55)";
          ctx.lineWidth = 1.4;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(origin.x, origin.y);
          ctx.lineTo(target.x, target.y);
          ctx.stroke();
          ctx.setLineDash([]);

          // Draw cross-network endpoint beacon
          ctx.fillStyle = dark ? "#f4b560" : "#c26a19";
          ctx.strokeStyle = dark ? "#071420" : "#ffffff";
          ctx.lineWidth = 1.5;
          if (network === "tide") drawDiamond(ctx, target.x, target.y, 5);
          else {
            ctx.beginPath();
            ctx.arc(target.x, target.y, 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }

          if (distPx > 46) {
            const mx = (origin.x + target.x) / 2;
            const my = (origin.y + target.y) / 2;
            const badge = `${Math.round(crossing.km)} km`;
            ctx.font = "600 9.5px ui-monospace, monospace";
            const tw = ctx.measureText(badge).width + 10;
            ctx.fillStyle = dark ? "rgba(9, 22, 34, 0.88)" : "rgba(255, 255, 255, 0.9)";
            ctx.strokeStyle = dark ? "rgba(244, 181, 96, 0.45)" : "rgba(184, 102, 22, 0.4)";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(mx - tw / 2, my - 8.5, tw, 17, 5);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = dark ? "#f6c982" : "#9c510f";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(badge, mx, my + 0.5);
          }
          ctx.restore();
        }
      }
    }

    // Station markers & spatial clusters
    const groups = new Map<string, Marker>();
    const circle = (point: Point, radius: number) => {
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
    };
    const size = view.zoom > 12 ? 14 : 26;
    for (const station of stations) {
      if (station.id === selected?.id) continue;
      const point = screen(station.lon, station.lat);
      if (point.x < 8 || point.y < 8 || point.x > width - 8 || point.y > height - 8) continue;
      const key = `${Math.floor(point.x / size)}:${Math.floor(point.y / size)}`;
      const existing = groups.get(key);
      if (existing) {
        const count = existing.stations.length;
        existing.x = (existing.x * count + point.x) / (count + 1);
        existing.y = (existing.y * count + point.y) / (count + 1);
        existing.stations.push(station);
      } else {
        groups.set(key, { ...point, stations: [station] });
      }
    }
    const rendered = [...groups.values()];
    for (const marker of rendered) {
      const count = marker.stations.length;
      if (count > 1) {
        ctx.fillStyle =
          network === "tide"
            ? dark
              ? "rgba(20, 128, 152, 0.88)"
              : "rgba(15, 110, 134, 0.9)"
            : dark
              ? "rgba(48, 102, 184, 0.88)"
              : "rgba(44, 92, 172, 0.9)";
        ctx.strokeStyle = dark ? "rgba(152, 232, 240, 0.82)" : "#ffffff";
        ctx.lineWidth = 1.4;
        circle(marker, count >= 10 ? 11.5 : 10);
        ctx.fillStyle = "#ffffff";
        ctx.font = "650 9.5px ui-monospace, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(count), marker.x, marker.y + 0.4);
      } else if (network === "buoy") {
        ctx.fillStyle = dark ? "#6aa4ff" : "#2f62bc";
        ctx.strokeStyle = dark ? "#071420" : "#ffffff";
        ctx.lineWidth = 1.25;
        drawDiamond(ctx, marker.x, marker.y, 4.8);
      } else {
        ctx.fillStyle = dark ? "#249eb8" : "#0d748d";
        ctx.strokeStyle = dark ? "#a8eef5" : "#ffffff";
        ctx.lineWidth = 1.1;
        circle(marker, 4.2);
      }
    }

    // Selected station primary marine beacon + label pill
    if (selected) {
      const point = screen(selected.lon, selected.lat);
      ctx.save();
      ctx.fillStyle = dark ? "rgba(69, 226, 201, 0.16)" : "rgba(0, 122, 109, 0.16)";
      ctx.strokeStyle = dark ? "rgba(69, 226, 201, 0.42)" : "rgba(0, 122, 109, 0.36)";
      ctx.lineWidth = 1.2;
      circle(point, 15);
      ctx.fillStyle = dark ? "#45e2c9" : "#007468";
      ctx.strokeStyle = dark ? "#061521" : "#ffffff";
      ctx.lineWidth = 2.2;
      if (network === "buoy") drawDiamond(ctx, point.x, point.y, 7.2);
      else circle(point, 6);

      // Compact callout label when station is cleanly inside frame
      if (point.x > 64 && point.x < width - 64 && point.y > 42 && point.y < height - 42) {
        const label = selected.name.length > 18 ? `${selected.name.slice(0, 17)}…` : selected.name;
        ctx.font = "620 10.5px system-ui, sans-serif";
        const tw = ctx.measureText(label).width + 12;
        const lx = clamp(point.x - tw / 2, 10, width - tw - 10);
        const ly = point.y - 28;
        ctx.fillStyle = dark ? "rgba(8, 22, 34, 0.88)" : "rgba(255, 255, 255, 0.94)";
        ctx.strokeStyle = dark ? "rgba(69, 226, 201, 0.5)" : "rgba(0, 116, 104, 0.38)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(lx, ly, tw, 19, 6);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = dark ? "#e9faf8" : "#0b2e38";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, lx + tw / 2, ly + 9.7);
      }
      ctx.restore();
      rendered.push({ ...point, stations: [selected] });
    }

    // Compass rose & nautical scale bar
    drawCompassRose(ctx, 26, height - 26, dark);
    drawScaleBar(ctx, width, height, scale, unprojectY(view.y), dark);

    markers.current = rendered;
  });

  // Smooth pointer-centered wheel zoom
  useEffect(() => {
    const element = canvas.ref.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) < 1) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const current = viewRef.current;
      const factor = event.deltaY < 0 ? 1.24 : 1 / 1.24;
      const nextZoom = clamp(current.zoom * factor, 0.3, 75);
      if (nextZoom === current.zoom) return;
      const oldScale = mapScale(rect.width, current.zoom);
      const newScale = mapScale(rect.width, nextZoom);
      const targetLon = current.lon + (px - rect.width / 2) / oldScale;
      const targetY = current.y - (py - rect.height / 2) / oldScale;
      setHover(undefined);
      setView({
        lon: wrap(targetLon - (px - rect.width / 2) / newScale),
        y: clamp(targetY + (py - rect.height / 2) / newScale, -135, 135),
        zoom: nextZoom,
      });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [canvas.ref]);

  useEffect(() => {
    if (!selected) return;
    setView({ lon: selected.lon, y: projectLat(selected.lat), zoom: 9 });
    setHover(undefined);
  }, [selected]);

  const zoom = (factor: number) => {
    setHover(undefined);
    setView((last) => ({ ...last, zoom: clamp(last.zoom * factor, 0.3, 75) }));
  };

  const reset = () => {
    setHover(undefined);
    setView(overview);
  };

  const nearest = (point: Point) => {
    let distance = 15;
    let marker: Marker | undefined;
    for (const candidate of markers.current) {
      const value = Math.hypot(candidate.x - point.x, candidate.y - point.y);
      if (value > distance) continue;
      marker = candidate;
      distance = value;
    }
    return marker;
  };
  const tooltipStation = hover?.stations[0];

  return (
    <div className="coastal-map">
      <canvas
        ref={canvas.ref}
        aria-label="站点地图。使用上方搜索框可用键盘选择站点"
        role="img"
        data-dragging={dragging || undefined}
        data-hover={Boolean(hover) || undefined}
        onDoubleClick={(event) => {
          const point = pointerPosition(event);
          const scale = mapScale(canvas.width, view.zoom);
          const lon = wrap(view.lon + (point.x - canvas.width / 2) / scale);
          const y = clamp(view.y - (point.y - canvas.height / 2) / scale, -135, 135);
          setHover(undefined);
          setView({ lon, y, zoom: clamp(view.zoom * 2, 0.3, 75) });
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || cursor.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          cursor.current = {
            id: event.pointerId,
            point: pointerPosition(event),
            view,
            moved: false,
          };
        }}
        onPointerMove={(event) => {
          const point = pointerPosition(event);
          if (canvas.width > 0 && canvas.height > 0) {
            const scale = mapScale(canvas.width, view.zoom);
            const lon = wrap(view.lon + (point.x - canvas.width / 2) / scale);
            const lat = unprojectY(view.y - (point.y - canvas.height / 2) / scale);
            if (Math.abs(lat) <= 85) setPointerCoords({ lat, lon });
          }
          const drag = cursor.current;
          if (!drag) {
            setHover(nearest(point));
            return;
          }
          if (drag.id !== event.pointerId) return;
          const dx = point.x - drag.point.x;
          const dy = point.y - drag.point.y;
          if (!drag.moved && Math.hypot(dx, dy) < 4) return;
          drag.moved = true;
          setDragging(true);
          setHover(undefined);
          const scale = mapScale(canvas.width, drag.view.zoom);
          setView({
            ...drag.view,
            lon: wrap(drag.view.lon - dx / scale),
            y: clamp(drag.view.y + dy / scale, -135, 135),
          });
        }}
        onPointerUp={(event) => {
          const drag = cursor.current;
          if (!drag || drag.id !== event.pointerId) return;
          cursor.current = null;
          setDragging(false);
          if (drag.moved) return;
          const marker = nearest(pointerPosition(event));
          if (!marker) return;
          if (marker.stations.length === 1) return onSelect(marker.stations[0]);
          const scale = mapScale(canvas.width, view.zoom);
          const lon = wrap(view.lon + (marker.x - canvas.width / 2) / scale);
          const y = view.y - (marker.y - canvas.height / 2) / scale;
          setHover(undefined);
          if (view.zoom >= 75) onSelect(marker.stations[0]);
          else setView({ lon, y, zoom: Math.min(75, view.zoom * 2.15) });
        }}
        onLostPointerCapture={() => {
          cursor.current = null;
          setDragging(false);
        }}
        onPointerLeave={() => {
          setHover(undefined);
          setPointerCoords(null);
        }}
      />
      {pointerCoords && !dragging && (
        <div className="coastal-map-coords" aria-hidden="true">
          {fmtCoord(pointerCoords.lat, "N", "S")} · {fmtCoord(pointerCoords.lon, "E", "W")}
        </div>
      )}
      <div className="coastal-map-controls">
        <button type="button" aria-label="放大地图" title="放大地图" onClick={() => zoom(1.7)}>
          <Plus />
        </button>
        <button type="button" aria-label="缩小地图" title="缩小地图" onClick={() => zoom(1 / 1.7)}>
          <Minus />
        </button>
        <button type="button" aria-label="地图全览" title="地图全览" onClick={reset}>
          <Maximize />
        </button>
      </div>
      {hover && tooltipStation && !dragging && (
        <div
          className="coastal-map-tooltip"
          style={{
            left: clamp(hover.x, 82, Math.max(82, canvas.width - 82)),
            top: Math.max(38, hover.y),
          }}
        >
          {hover.stations.length > 1
            ? `${hover.stations.length} 个站点 · 点击放大`
            : `${tooltipStation.name}${tooltipStation.region ? ` · ${tooltipStation.region}` : ""}`}
        </div>
      )}
      <div className="coastal-map-credit">Natural Earth · Mercator</div>
    </div>
  );
}

function mapScale(width: number, zoom: number) {
  return (width / 104) * zoom;
}
