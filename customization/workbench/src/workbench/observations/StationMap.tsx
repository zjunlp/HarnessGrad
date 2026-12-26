import { useRef, useState } from "react";
import { Focus, Hand, Minus, Plus, Scan } from "lucide-react";
import type { Station } from "./model";
import { pointerPosition, useCanvas, type Point } from "./canvas";
import land from "./land.json";

type LocatedStation = Station & { latitude: number; longitude: number };
type Camera = { x: number; y: number; zoom: number };
const initialCamera: Camera = { x: 0, y: 0, zoom: 1 };

function projection(stations: LocatedStation[], width: number, height: number, camera: Camera) {
  const latitudes = stations.map((station) => station.latitude);
  const longitudes = stations.map((station) => station.longitude);
  const south = Math.min(...latitudes);
  const north = Math.max(...latitudes);
  const west = Math.min(...longitudes);
  const east = Math.max(...longitudes);
  const center = [(west + east) / 2, (south + north) / 2];
  const correction = Math.max(0.22, Math.cos((center[1] * Math.PI) / 180));
  const scale =
    Math.min(
      Math.max(width - 76, 30) / Math.max(0.12, (east - west) * correction),
      Math.max(height - 70, 30) / Math.max(0.09, north - south),
    ) * camera.zoom;
  const project = (longitude: number, latitude: number) => ({
    x: width / 2 + camera.x + (longitude - center[0]) * correction * scale,
    y: height / 2 + camera.y - (latitude - center[1]) * scale,
  });
  const longitudeAt = (x: number) => center[0] + (x - width / 2 - camera.x) / (scale * correction);
  const latitudeAt = (y: number) => center[1] - (y - height / 2 - camera.y) / scale;
  return { project, longitudeAt, latitudeAt };
}

function tickStep(span: number) {
  const step = 10 ** Math.floor(Math.log10(span / 5));
  const ideal = span / (step * 5);
  return step * (ideal > 5 ? 10 : ideal > 2 ? 5 : ideal > 1 ? 2 : 1);
}

export function StationMap({
  stations,
  selected,
  pick,
  pickArea,
}: {
  stations: Station[];
  selected: string[];
  pick: (id: string, extend?: boolean) => void;
  pickArea: (ids: string[]) => void;
}) {
  const located = stations.filter(
    (station): station is LocatedStation => station.latitude !== null && station.longitude !== null,
  );
  const [camera, setCamera] = useState(initialCamera);
  const [mode, setMode] = useState<"pan" | "area">("pan");
  const [box, setBox] = useState<[Point, Point] | null>(null);
  const drag = useRef<{ from: Point; camera: Camera } | null>(null);
  const surface = useCanvas((ctx, width, height, dark) => {
    if (!located.length) return;
    const { project, longitudeAt, latitudeAt } = projection(located, width, height, camera);
    const bg = ctx.createRadialGradient(
      width * 0.5,
      height * 0.45,
      width * 0.08,
      width * 0.5,
      height * 0.5,
      Math.max(width, height) * 0.85,
    );
    if (dark) {
      bg.addColorStop(0, "#102839");
      bg.addColorStop(1, "#081420");
    } else {
      bg.addColorStop(0, "#e2f2f7");
      bg.addColorStop(1, "#c2dfec");
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);
    const xmin = longitudeAt(0);
    const xmax = longitudeAt(width);
    const ymin = latitudeAt(height);
    const ymax = latitudeAt(0);
    const grid = tickStep(Math.max(xmax - xmin, ymax - ymin));
    ctx.strokeStyle = dark ? "rgba(86, 166, 192, 0.16)" : "rgba(42, 108, 134, 0.18)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = Math.ceil(xmin / grid) * grid; x < xmax; x += grid) {
      const point = project(x, ymin);
      ctx.moveTo(point.x, 0);
      ctx.lineTo(point.x, height);
    }
    for (let y = Math.ceil(ymin / grid) * grid; y < ymax; y += grid) {
      const point = project(xmin, y);
      ctx.moveTo(0, point.y);
      ctx.lineTo(width, point.y);
    }
    ctx.stroke();
    const detailed =
      xmin >= land.bounds[0] &&
      ymin >= land.bounds[1] &&
      xmax <= land.bounds[2] &&
      ymax <= land.bounds[3];
    ctx.save();
    ctx.shadowColor = dark ? "rgba(74, 212, 224, 0.22)" : "rgba(22, 128, 152, 0.15)";
    ctx.shadowBlur = dark ? 10 : 6;
    ctx.fillStyle = dark ? "#1a2f3b" : "#edf3eb";
    ctx.strokeStyle = dark ? "#3b6676" : "#8fb3b4";
    for (const polygon of detailed ? land.coast : land.world) {
      ctx.beginPath();
      for (const ring of polygon) {
        for (let i = 0; i < ring.length; i++) {
          const { x, y } = project(ring[i][0], ring[i][1]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
      }
      ctx.fill("evenodd");
      ctx.stroke();
    }
    ctx.restore();
    if (box) {
      const [a, b] = box;
      ctx.fillStyle = dark ? "rgba(83, 211, 230, 0.2)" : "rgba(11, 114, 133, 0.16)";
      ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
      ctx.strokeStyle = dark ? "#53d3e6" : "#0b7285";
      ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
    }
    for (const [index, station] of located.entries()) {
      const { x, y } = project(station.longitude, station.latitude);
      const active = selected.includes(station.id);
      if (active) {
        ctx.beginPath();
        ctx.arc(x, y, 16, 0, Math.PI * 2);
        ctx.fillStyle = dark ? "rgba(83, 211, 230, 0.18)" : "rgba(11, 114, 133, 0.16)";
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(x, y, active ? 11 : 9, 0, Math.PI * 2);
      ctx.fillStyle = active ? (dark ? "#53d3e6" : "#0b7285") : dark ? "#1c364b" : "#ffffff";
      ctx.fill();
      ctx.strokeStyle = active ? (dark ? "#091722" : "#ffffff") : dark ? "#86d5e6" : "#226c80";
      ctx.lineWidth = active ? 2 : 1.25;
      ctx.stroke();
      ctx.fillStyle = active ? (dark ? "#071822" : "#ffffff") : dark ? "#d8f2f8" : "#154b5c";
      ctx.font = "650 10.5px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(index + 1), x, y + 0.4);
    }
  });
  const zoom = (factor: number) =>
    setCamera((current) => ({
      ...current,
      zoom: Math.min(5, Math.max(0.75, current.zoom * factor)),
    }));

  return (
    <div className="observation-map">
      <div className="domain-panel-heading">
        <div>
          <h3>Station map</h3>
          <small>
            {located.length} mapped / {stations.length} stations
          </small>
        </div>
        {located.length > 0 && (
          <div className="domain-tools" aria-label="Map controls">
            <button
              aria-label="Pan map"
              title="Pan map"
              aria-pressed={mode === "pan"}
              onClick={() => setMode("pan")}
            >
              <Hand />
            </button>
            <button
              aria-label="Select area"
              title="Select by rectangle"
              aria-pressed={mode === "area"}
              onClick={() => setMode("area")}
            >
              <Scan />
            </button>
            <button aria-label="Zoom in" title="Zoom in" onClick={() => zoom(1.35)}>
              <Plus />
            </button>
            <button aria-label="Zoom out" title="Zoom out" onClick={() => zoom(1 / 1.35)}>
              <Minus />
            </button>
            <button
              aria-label="Fit stations"
              title="Fit stations"
              onClick={() => setCamera(initialCamera)}
            >
              <Focus />
            </button>
          </div>
        )}
      </div>
      {located.length ? (
        <>
          <canvas
            ref={surface.ref}
            className="domain-canvas station-canvas"
            aria-label="Geographic positions of observation stations"
            role="img"
            data-mode={mode}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              const from = pointerPosition(event);
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { from, camera };
              if (mode === "area") setBox([from, from]);
            }}
            onPointerMove={(event) => {
              const start = drag.current;
              if (!start) return;
              const at = pointerPosition(event);
              if (mode === "area") setBox([start.from, at]);
              else
                setCamera({
                  ...start.camera,
                  x: start.camera.x + at.x - start.from.x,
                  y: start.camera.y + at.y - start.from.y,
                });
            }}
            onPointerUp={(event) => {
              const start = drag.current;
              if (!start) return;
              drag.current = null;
              setBox(null);
              const at = pointerPosition(event);
              const { project } = projection(located, surface.width, surface.height, start.camera);
              if (Math.hypot(at.x - start.from.x, at.y - start.from.y) < 5) {
                setCamera(start.camera);
                const hit = located.find((station) => {
                  const point = project(station.longitude, station.latitude);
                  return Math.hypot(point.x - at.x, point.y - at.y) < 15;
                });
                if (hit) pick(hit.id, event.shiftKey);
              } else if (mode === "area") {
                const hits = located.filter((station) => {
                  const point = project(station.longitude, station.latitude);
                  return (
                    point.x >= Math.min(start.from.x, at.x) &&
                    point.x <= Math.max(start.from.x, at.x) &&
                    point.y >= Math.min(start.from.y, at.y) &&
                    point.y <= Math.max(start.from.y, at.y)
                  );
                });
                if (hits.length) pickArea(hits.map(({ id }) => id));
              }
            }}
            onPointerCancel={() => {
              drag.current = null;
              setBox(null);
            }}
          />
          <div className="domain-panel-note">WGS 84 · Natural Earth</div>
        </>
      ) : (
        <p className="domain-empty">
          This dataset has no valid station coordinates. Select a station below.
        </p>
      )}
      <div className="station-buttons" aria-label="Stations">
        {stations.map((station) => {
          const index = located.findIndex(({ id }) => id === station.id);
          return (
            <button
              key={station.id}
              aria-pressed={selected.includes(station.id)}
              onClick={() => pick(station.id, true)}
            >
              {index >= 0 && <span>{index + 1}</span>}
              {station.name}
            </button>
          );
        })}
      </div>
    </div>
  );
}
