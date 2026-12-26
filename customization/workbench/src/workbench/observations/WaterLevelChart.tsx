import { useRef, useState, type CSSProperties } from "react";
import { pointerPosition, useCanvas } from "./canvas";
import {
  formatUtc,
  lightSeriesColors,
  seriesColors,
  type Observation,
  type Station,
  type TimeRange,
} from "./model";

const left = 45;
const right = 12;
const top = 13;
const bottom = 28;

const xAt = (time: number, domain: TimeRange, width: number) =>
  left +
  ((time - domain[0]) * Math.max(1, width - left - right)) / Math.max(1, domain[1] - domain[0]);

function timeAt(x: number, domain: TimeRange, width: number) {
  const fraction = Math.max(0, Math.min(1, (x - left) / Math.max(1, width - left - right)));
  return domain[0] + fraction * (domain[1] - domain[0]);
}

export function WaterLevelChart({
  stations,
  records,
  domain,
  range,
  changeRange,
}: {
  stations: Station[];
  records: Observation[];
  domain: TimeRange;
  range: TimeRange;
  changeRange: (range: TimeRange | null) => void;
}) {
  const [preview, setPreview] = useState<TimeRange | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const dragStart = useRef<number | null>(null);
  const times = [...new Set(records.map((row) => row.time))];
  const values = records.flatMap((row) => (row.waterLevelM === null ? [] : [row.waterLevelM]));
  const surface = useCanvas((ctx, width, height, dark) => {
    const plotBottom = height - bottom;
    const span = Math.max(1, plotBottom - top);
    const minimum = values.length ? Math.min(...values) : 0;
    const maximum = values.length ? Math.max(...values) : 1;
    const padding = Math.max(0.07, (maximum - minimum) * 0.13);
    const low = minimum - padding;
    const high = maximum + padding;
    const toY = (value: number) => plotBottom - (span * (value - low)) / (high - low);
    ctx.strokeStyle = dark ? "rgba(116, 178, 198, 0.14)" : "rgba(38, 102, 126, 0.14)";
    ctx.fillStyle = dark ? "#8ca8bc" : "#446273";
    ctx.font = "10.5px ui-monospace, monospace";
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    for (let index = 0; index < 5; index++) {
      const value = low + (index * (high - low)) / 4;
      const y = toY(value);
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(width - right, y);
      ctx.stroke();
      ctx.fillText(value.toFixed(2), left - 7, y);
    }
    const shown = preview || range;
    if (shown[0] !== domain[0] || shown[1] !== domain[1] || preview) {
      const from = xAt(shown[0], domain, width);
      const to = xAt(shown[1], domain, width);
      ctx.fillStyle = dark ? "rgba(83, 211, 230, 0.15)" : "rgba(11, 114, 133, 0.12)";
      ctx.fillRect(from, top, Math.max(2, to - from), span);
      ctx.strokeStyle = dark ? "rgba(83, 211, 230, 0.62)" : "rgba(11, 114, 133, 0.55)";
      ctx.strokeRect(from, top, Math.max(2, to - from), span);
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top - 4, Math.max(1, width - left - right + 3), span + 8);
    ctx.clip();

    // Highlight missing-reading timestamps with vertical amber QC gap bands
    const missingTimes = [
      ...new Set(records.filter((row) => row.waterLevelM === null).map((row) => row.time)),
    ];
    for (const time of missingTimes) {
      const mx = xAt(time, domain, width);
      ctx.fillStyle = dark ? "rgba(240, 179, 100, 0.14)" : "rgba(184, 108, 27, 0.12)";
      ctx.fillRect(mx - 6, top, 12, span);
      ctx.strokeStyle = dark ? "rgba(240, 179, 100, 0.52)" : "rgba(184, 108, 27, 0.45)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(mx, top);
      ctx.lineTo(mx, plotBottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    for (const [index, station] of stations.entries()) {
      const rows = records.filter((row) => row.stationId === station.id);
      const palette = dark ? seriesColors : lightSeriesColors;
      const color = palette[index % palette.length];
      if (stations.length <= 2) {
        const grad = ctx.createLinearGradient(0, top, 0, plotBottom);
        grad.addColorStop(0, `${color}30`);
        grad.addColorStop(1, `${color}00`);
        ctx.fillStyle = grad;
        let seg: Observation[] = [];
        const flushSeg = () => {
          if (seg.length >= 2) {
            ctx.beginPath();
            ctx.moveTo(xAt(seg[0].time, domain, width), plotBottom);
            for (const pt of seg) ctx.lineTo(xAt(pt.time, domain, width), toY(pt.waterLevelM!));
            ctx.lineTo(xAt(seg.at(-1)!.time, domain, width), plotBottom);
            ctx.closePath();
            ctx.fill();
          }
          seg = [];
        };
        for (const row of rows) {
          if (row.waterLevelM === null || (seg.length && seg.at(-1)!.datum !== row.datum)) {
            flushSeg();
            if (row.waterLevelM !== null) seg.push(row);
          } else seg.push(row);
        }
        flushSeg();
      }
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 2.1;
      ctx.lineJoin = "round";
      ctx.beginPath();
      let previous: Observation | null = null;
      for (const row of rows) {
        if (row.waterLevelM === null) {
          previous = null;
          continue;
        }
        const x = xAt(row.time, domain, width);
        const y = toY(row.waterLevelM);
        if (previous?.datum === row.datum) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
        previous = row;
      }
      ctx.stroke();
      for (const row of rows) {
        const x = xAt(row.time, domain, width);
        ctx.beginPath();
        if (row.waterLevelM === null) {
          ctx.strokeStyle = dark ? "#f0b364" : "#b86c1b";
          ctx.lineWidth = 1.6;
          ctx.moveTo(x - 3.5, plotBottom - 8);
          ctx.lineTo(x + 3.5, plotBottom - 1);
          ctx.moveTo(x + 3.5, plotBottom - 8);
          ctx.lineTo(x - 3.5, plotBottom - 1);
          ctx.stroke();
          ctx.strokeStyle = color;
        } else {
          ctx.fillStyle = color;
          ctx.strokeStyle = dark ? "#0d1824" : "#ffffff";
          ctx.lineWidth = 1.4;
          ctx.arc(x, toY(row.waterLevelM), hover === row.time ? 4.2 : 2.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }
    if (hover !== null && !preview) {
      const x = xAt(hover, domain, width);
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = dark ? "#bccde4" : "#607892";
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, plotBottom);
      ctx.stroke();
    }
    ctx.restore();
    ctx.fillStyle = dark ? "#a9bbd2" : "#425870";
    ctx.textAlign = "left";
    ctx.fillText(formatUtc(domain[0]), left, height - 13);
    if (domain[1] !== domain[0]) {
      ctx.textAlign = "right";
      ctx.fillText(formatUtc(domain[1]), width - right, height - 13);
    }
  });
  const nearest = (time: number) =>
    times.reduce(
      (best, next) => (Math.abs(next - time) < Math.abs(best - time) ? next : best),
      times[0],
    );
  // Keep the current range selectable after a different station is added.
  const rangeOptions = [...new Set([domain[0], domain[1], ...times, ...range])].sort(
    (a, b) => a - b,
  );
  const hoveredRows = hover === null ? [] : records.filter((row) => row.time === hover);

  return (
    <div className="observation-chart">
      <div className="domain-panel-heading">
        <div>
          <h3>Water level</h3>
          <small>Metres · observation time in UTC</small>
        </div>
        <button
          className="domain-secondary"
          onClick={() => changeRange(null)}
          disabled={range[0] === domain[0] && range[1] === domain[1]}
        >
          Reset range
        </button>
      </div>
      <canvas
        ref={surface.ref}
        className="domain-canvas observation-canvas"
        aria-label="Water level time series. Drag across the chart to brush a time range."
        role="img"
        onPointerDown={(event) => {
          if (event.button !== 0 || !times.length) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          const time = nearest(timeAt(pointerPosition(event).x, domain, surface.width));
          dragStart.current = time;
          setPreview([time, time]);
        }}
        onPointerMove={(event) => {
          if (!times.length) return;
          const time = nearest(timeAt(pointerPosition(event).x, domain, surface.width));
          const start = dragStart.current;
          if (start === null) setHover(time);
          else setPreview([Math.min(start, time), Math.max(start, time)]);
        }}
        onPointerUp={(event) => {
          const start = dragStart.current;
          if (start === null) return;
          const end = nearest(timeAt(pointerPosition(event).x, domain, surface.width));
          dragStart.current = null;
          setPreview(null);
          changeRange([Math.min(start, end), Math.max(start, end)]);
        }}
        onPointerLeave={() => setHover(null)}
        onPointerCancel={() => {
          dragStart.current = null;
          setPreview(null);
        }}
      />
      {stations.length > 0 && (
        <ul className="observation-legend" aria-label="Chart series">
          {stations.map((station, index) => (
            <li
              key={station.id}
              style={
                {
                  "--series-dark": seriesColors[index % seriesColors.length],
                  "--series-light": lightSeriesColors[index % lightSeriesColors.length],
                } as CSSProperties
              }
            >
              {station.name}
            </li>
          ))}
        </ul>
      )}
      {hoveredRows.length > 0 ? (
        <div className="domain-panel-note">
          {formatUtc(hover!)} UTC ·{" "}
          {hoveredRows
            .map((row) => `${row.stationId}: ${row.waterLevelM ?? "missing"}`)
            .join(" · ")}
        </div>
      ) : (
        <div className="domain-panel-note">
          Drag to select a time window. × marks a missing reading.
        </div>
      )}
      <div className="domain-range">
        <label>
          From
          <select
            value={range[0]}
            onChange={(event) => {
              const start = Number(event.target.value);
              changeRange([start, Math.max(start, range[1])]);
            }}
          >
            {rangeOptions.map((time) => (
              <option key={time} value={time}>
                {formatUtc(time)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Through
          <select
            value={range[1]}
            onChange={(event) => {
              const end = Number(event.target.value);
              changeRange([Math.min(range[0], end), end]);
            }}
          >
            {rangeOptions.map((time) => (
              <option key={time} value={time}>
                {formatUtc(time)}
              </option>
            ))}
          </select>
        </label>
      </div>
    </div>
  );
}
