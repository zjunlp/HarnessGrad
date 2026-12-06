import { useId, useRef, useState } from "react";
import { pointerPosition, useCanvas } from "./canvas";
import type { Sample, SeriesKey, TideEvent } from "./data-types";
import { closest, displayValue, metrics, utcShort, utcTime, type TimeWindow } from "./model";

export type Plot = { key: SeriesKey; points: Sample[]; style?: "secondary" };
const minutes = 60_000;
const bounds = { left: 48, right: 16, top: 22, bottom: 28 };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export default function CoastalChart({
  plots,
  window,
  brush,
  onBrush,
  threshold,
  tides,
  now,
  maxGap,
}: {
  plots: Plot[];
  window: TimeWindow;
  brush: TimeWindow | null;
  onBrush: (value: TimeWindow | null) => void;
  threshold?: number;
  tides?: TideEvent[];
  now: number;
  maxGap: number;
}) {
  const [hover, setHover] = useState<number>();
  const [drag, setDrag] = useState<TimeWindow | null>(null);
  const pointer = useRef<{ id: number; start: number; x: number; moved: boolean } | null>(null);
  const id = useId();
  const [start, end] = window;
  const cursorX = (width: number, time: number) =>
    bounds.left +
    ((time - start) / Math.max(minutes, end - start)) *
      Math.max(1, width - bounds.left - bounds.right);

  const canvas = useCanvas((ctx, width, height, dark) => {
    const isResidual = plots[0]?.key === "residual";
    const drawn = plots.flatMap(({ points }) =>
      points.filter((point) => point.time >= start && point.time <= end),
    );
    const values = drawn.map(({ value }) => value);
    if (threshold !== undefined) values.push(threshold);
    if (isResidual) values.push(0);
    const min = values.length ? Math.min(...values) : 0;
    const max = values.length ? Math.max(...values) : 1;
    const margin = Math.max((max - min) * 0.14, max === min ? Math.abs(max) * 0.002 || 0.12 : 0);
    const low = min - margin;
    const high = max + margin;
    const right = width - bounds.right;
    const bottom = height - bounds.bottom;
    const x = (time: number) => cursorX(width, time);
    const y = (value: number) => bottom - ((value - low) / (high - low)) * (bottom - bounds.top);

    const grid = dark ? "rgba(116, 178, 198, 0.12)" : "rgba(38, 102, 126, 0.11)";
    const label = dark ? "#8aa4b6" : "#4b6978";
    const primary = dark ? "#45e2c9" : "#007a6d";
    const secondary = dark ? "#84abff" : "#3a63c4";
    const surgePos = dark ? "#f5ab5e" : "#c76818";
    const surgeNeg = dark ? "#68b5ff" : "#2d68b8";

    const showTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
    });
    const showDay = (time: number) => new Date(time).toISOString().slice(5, 10).replace("-", "/");

    ctx.font = "10.5px ui-monospace, monospace";
    ctx.lineWidth = 1;
    ctx.textBaseline = "middle";

    // Y gridlines & labels
    const approximate = (high - low) / 4;
    const magnitude = Math.pow(10, Math.floor(Math.log10(approximate)));
    const tick =
      ([1, 2, 2.5, 5, 10].find((factor) => factor * magnitude >= approximate) || 10) * magnitude;
    const digits = Math.min(
      4,
      Math.max(0, Math.ceil(-Math.log10(tick)) + (tick / magnitude === 2.5 ? 1 : 0)),
    );
    for (let tickIndex = Math.ceil(low / tick); tickIndex <= Math.floor(high / tick); tickIndex++) {
      const value = tickIndex * tick;
      const line = Math.round(y(value)) + 0.5;
      if (line < bounds.top - 2 || line > bottom + 2) continue;
      ctx.strokeStyle =
        isResidual && Math.abs(value) < 1e-6
          ? dark
            ? "rgba(176, 212, 224, 0.42)"
            : "rgba(38, 92, 114, 0.36)"
          : grid;
      ctx.beginPath();
      ctx.moveTo(bounds.left, line);
      ctx.lineTo(right, line);
      ctx.stroke();
      ctx.fillStyle = label;
      ctx.textAlign = "right";
      ctx.fillText(value.toFixed(digits), bounds.left - 8, line);
    }

    // X gridlines & labels
    const duration = end - start;
    const hours =
      [1, 2, 3, 4, 6, 8, 12, 24, 48].find(
        (value) =>
          value >= duration / 3_600_000 / Math.max(2, Math.floor((right - bounds.left) / 76)),
      ) || 72;
    const increment = hours * 3_600_000;
    ctx.textAlign = "center";
    for (let time = Math.ceil(start / increment) * increment; time <= end; time += increment) {
      const px = Math.round(x(time)) + 0.5;
      if (px < bounds.left + 12 || px > right - 12) continue;
      ctx.strokeStyle = grid;
      ctx.beginPath();
      ctx.moveTo(px, bounds.top);
      ctx.lineTo(px, bottom);
      ctx.stroke();
      ctx.fillStyle = label;
      ctx.fillText(
        hours >= 24 || time % 86_400_000 === 0 ? showDay(time) : showTime.format(time),
        px,
        bottom + 15,
      );
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(bounds.left, bounds.top, right - bounds.left, bottom - bounds.top + 1);
    ctx.clip();

    // Forecast zone past NOW
    if (now > start && now < end) {
      const nx = x(now);
      ctx.fillStyle = dark ? "rgba(104, 152, 248, 0.085)" : "rgba(58, 99, 196, 0.06)";
      ctx.fillRect(nx, bounds.top, right - nx, bottom - bounds.top);

      // Subtle diagonal forecast hatch lines
      ctx.strokeStyle = dark ? "rgba(132, 171, 255, 0.075)" : "rgba(58, 99, 196, 0.065)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let hx = nx - (bottom - bounds.top); hx < right; hx += 14) {
        ctx.moveTo(hx, bottom);
        ctx.lineTo(hx + (bottom - bounds.top), bounds.top);
      }
      ctx.stroke();

      ctx.strokeStyle = dark ? "rgba(148, 192, 255, 0.55)" : "rgba(58, 99, 196, 0.48)";
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(nx, bounds.top);
      ctx.lineTo(nx, bottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // NOAA Minor Flood Hazard Band
    if (threshold !== undefined) {
      const ty = y(threshold);
      if (ty > bounds.top) {
        const hazardGrad = ctx.createLinearGradient(0, bounds.top, 0, ty);
        hazardGrad.addColorStop(0, dark ? "rgba(244, 148, 86, 0.2)" : "rgba(208, 108, 28, 0.14)");
        hazardGrad.addColorStop(1, dark ? "rgba(244, 148, 86, 0.04)" : "rgba(208, 108, 28, 0.03)");
        ctx.fillStyle = hazardGrad;
        ctx.fillRect(bounds.left, bounds.top, right - bounds.left, Math.max(0, ty - bounds.top));
      }
      ctx.strokeStyle = dark ? "#f5ae62" : "#bd5c10";
      ctx.lineWidth = 1.3;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(bounds.left, ty);
      ctx.lineTo(right, ty);
      ctx.stroke();
      ctx.setLineDash([]);

      // Right-aligned hazard tag
      const tag = `轻度淹水 ${threshold.toFixed(2)} m`;
      ctx.font = "600 9.5px ui-monospace, monospace";
      const tw = ctx.measureText(tag).width + 10;
      const tagY = Math.max(bounds.top + 3, ty - 19);
      ctx.fillStyle = dark ? "rgba(38, 24, 12, 0.88)" : "rgba(255, 246, 236, 0.94)";
      ctx.strokeStyle = dark ? "rgba(245, 174, 98, 0.55)" : "rgba(189, 92, 16, 0.45)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(right - tw - 6, tagY, tw, 16, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = dark ? "#f7c485" : "#a34e0a";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(tag, right - 11, tagY + 8.3);
    }

    // Active brush selection band
    const activeBrush = drag || brush;
    if (activeBrush) {
      const leftPx = x(activeBrush[0]);
      const boxWidth = x(activeBrush[1]) - leftPx;
      ctx.fillStyle = dark ? "rgba(69, 226, 201, 0.16)" : "rgba(0, 122, 109, 0.12)";
      ctx.fillRect(leftPx, bounds.top, boxWidth, bottom - bounds.top);
      ctx.strokeStyle = dark ? "rgba(69, 226, 201, 0.62)" : "rgba(0, 122, 109, 0.52)";
      ctx.lineWidth = 1.2;
      ctx.strokeRect(leftPx, bounds.top, boxWidth, bottom - bounds.top);
    }

    // Helper to split series into contiguous gap-safe segments
    const segmentsFor = (points: Sample[]) => {
      const segments: Sample[][] = [];
      let current: Sample[] = [];
      const active = points.filter(({ time }) => time >= start - maxGap && time <= end + maxGap);
      for (const point of active) {
        const last = current.at(-1);
        if (last && point.time - last.time > maxGap) {
          if (current.length) segments.push(current);
          current = [point];
        } else {
          current.push(point);
        }
      }
      if (current.length) segments.push(current);
      return segments;
    };

    // Draw area fills for primary series (water column or bipolar storm surge)
    const primaryPlot = plots[0];
    if (primaryPlot && primaryPlot.points.length > 1) {
      const segs = segmentsFor(primaryPlot.points);
      if (isResidual) {
        const zeroY = clamp(y(0), bounds.top, bottom);
        for (const seg of segs) {
          if (seg.length < 2) continue;
          // Positive surge area (clipped above zeroY)
          ctx.save();
          ctx.beginPath();
          ctx.rect(bounds.left, bounds.top, right - bounds.left, Math.max(0, zeroY - bounds.top));
          ctx.clip();
          const posGrad = ctx.createLinearGradient(0, bounds.top, 0, zeroY);
          posGrad.addColorStop(0, dark ? "rgba(245, 171, 94, 0.34)" : "rgba(199, 104, 24, 0.25)");
          posGrad.addColorStop(1, dark ? "rgba(245, 171, 94, 0.04)" : "rgba(199, 104, 24, 0.03)");
          ctx.fillStyle = posGrad;
          ctx.beginPath();
          ctx.moveTo(x(seg[0].time), zeroY);
          for (const pt of seg) ctx.lineTo(x(pt.time), y(pt.value));
          ctx.lineTo(x(seg.at(-1)!.time), zeroY);
          ctx.closePath();
          ctx.fill();
          ctx.restore();

          // Negative set-down area (clipped below zeroY)
          ctx.save();
          ctx.beginPath();
          ctx.rect(bounds.left, zeroY, right - bounds.left, Math.max(0, bottom - zeroY));
          ctx.clip();
          const negGrad = ctx.createLinearGradient(0, zeroY, 0, bottom);
          negGrad.addColorStop(0, dark ? "rgba(104, 181, 255, 0.05)" : "rgba(45, 104, 184, 0.04)");
          negGrad.addColorStop(1, dark ? "rgba(104, 181, 255, 0.3)" : "rgba(45, 104, 184, 0.22)");
          ctx.fillStyle = negGrad;
          ctx.beginPath();
          ctx.moveTo(x(seg[0].time), zeroY);
          for (const pt of seg) ctx.lineTo(x(pt.time), y(pt.value));
          ctx.lineTo(x(seg.at(-1)!.time), zeroY);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      } else {
        const areaGrad = ctx.createLinearGradient(0, bounds.top, 0, bottom);
        areaGrad.addColorStop(0, dark ? "rgba(69, 226, 201, 0.22)" : "rgba(0, 122, 109, 0.16)");
        areaGrad.addColorStop(1, dark ? "rgba(69, 226, 201, 0.0)" : "rgba(0, 122, 109, 0.0)");
        ctx.fillStyle = areaGrad;
        for (const seg of segs) {
          if (seg.length < 2) continue;
          ctx.beginPath();
          ctx.moveTo(x(seg[0].time), bottom);
          for (const pt of seg) ctx.lineTo(x(pt.time), y(pt.value));
          ctx.lineTo(x(seg.at(-1)!.time), bottom);
          ctx.closePath();
          ctx.fill();
        }
      }
    }

    // Draw strokes (secondary first, primary on top)
    for (const { points, style } of [...plots].reverse()) {
      const segs = segmentsFor(points);
      const isSecondary = style === "secondary";
      const color = isSecondary ? secondary : isResidual ? (dark ? "#f5b870" : "#b85d12") : primary;
      ctx.strokeStyle = color;
      ctx.lineWidth = isSecondary ? 1.55 : 2.15;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.setLineDash(isSecondary ? [5, 4] : []);
      for (const seg of segs) {
        ctx.beginPath();
        seg.forEach((pt, idx) => {
          const px = x(pt.time);
          const py = y(pt.value);
          if (idx === 0) {
            ctx.moveTo(px, py);
            if (seg.length === 1) ctx.lineTo(px + 0.1, py);
          } else {
            ctx.lineTo(px, py);
          }
        });
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // Luminous terminal dot on latest observed point
      if (!isSecondary && segs.length > 0 && hover === undefined) {
        const lastPt = segs.at(-1)?.at(-1);
        if (lastPt && lastPt.time >= start && lastPt.time <= end) {
          const lx = x(lastPt.time);
          const ly = y(lastPt.value);
          const dotColor = isResidual ? (lastPt.value >= 0 ? surgePos : surgeNeg) : primary;
          ctx.fillStyle = dark ? "rgba(69, 226, 201, 0.25)" : "rgba(0, 122, 109, 0.2)";
          ctx.beginPath();
          ctx.arc(lx, ly, 6.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = dotColor;
          ctx.strokeStyle = dark ? "#0a1723" : "#ffffff";
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(lx, ly, 3.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    // Upcoming High / Low tide extrema markers inside the chart window
    if (tides?.length && plots[0]?.key === "level") {
      let lastLabelX = -999;
      ctx.font = "600 9.5px ui-monospace, monospace";
      for (const ev of tides) {
        if (ev.time < start || ev.time > end) continue;
        const ex = x(ev.time);
        const ey = y(ev.value);
        ctx.fillStyle = secondary;
        ctx.strokeStyle = dark ? "#0b1824" : "#ffffff";
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(ex, ey - 4.2);
        ctx.lineTo(ex + 4.2, ey);
        ctx.lineTo(ex, ey + 4.2);
        ctx.lineTo(ex - 4.2, ey);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();

        if (ex - lastLabelX >= 68 && ex > bounds.left + 28 && ex < right - 28) {
          lastLabelX = ex;
          const text = `${ev.kind} ${ev.value.toFixed(2)}`;
          const tw = ctx.measureText(text).width + 8;
          const lx = clamp(ex, bounds.left + tw / 2 + 4, right - tw / 2 - 4);
          const ty =
            ev.kind === "H" ? Math.max(bounds.top + 11, ey - 15) : Math.min(bottom - 10, ey + 14);
          ctx.fillStyle = dark ? "rgba(11, 24, 36, 0.84)" : "rgba(255, 255, 255, 0.88)";
          ctx.beginPath();
          ctx.roundRect(lx - tw / 2, ty - 7.5, tw, 15, 4);
          ctx.fill();
          ctx.fillStyle = dark ? "#bcd4ff" : "#264aa8";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(text, lx, ty + 0.3);
        }
      }
    }

    // Hover crosshair & point rings
    if (hover !== undefined && !drag) {
      const hx = x(hover);
      ctx.strokeStyle = dark ? "rgba(196, 232, 240, 0.42)" : "rgba(22, 74, 92, 0.36)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, bounds.top);
      ctx.lineTo(hx, bottom);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const { points, style } of plots) {
        const pt = closest(points, hover, maxGap / 2);
        if (!pt) continue;
        const color =
          style === "secondary"
            ? secondary
            : isResidual
              ? pt.value >= 0
                ? surgePos
                : surgeNeg
              : primary;
        ctx.fillStyle = color;
        ctx.strokeStyle = dark ? "#091521" : "#ffffff";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(x(pt.time), y(pt.value), 4.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.restore();

    // Top NOW · Forecast pill outside clip so it never collides with curve
    if (now > start && now < end) {
      const nx = x(now);
      const pill = "NOW · 预报";
      ctx.font = "600 9px ui-monospace, monospace";
      const pw = ctx.measureText(pill).width + 10;
      const px = clamp(nx - pw / 2, bounds.left + 2, right - pw - 2);
      ctx.fillStyle = dark ? "rgba(24, 42, 68, 0.94)" : "rgba(232, 240, 255, 0.96)";
      ctx.strokeStyle = dark ? "rgba(132, 171, 255, 0.45)" : "rgba(58, 99, 196, 0.32)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(px, 3, pw, 15, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = dark ? "#b4cdff" : "#2b52b0";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(pill, px + pw / 2, 10.8);
    }
  });

  const fromPointer = (xPos: number) =>
    Math.round(
      (start +
        clamp((xPos - bounds.left) / Math.max(1, canvas.width - bounds.left - bounds.right), 0, 1) *
          (end - start)) /
        minutes,
    ) * minutes;

  const formatTime = end - start > 25 * 3_600_000 ? utcShort : utcTime;
  const hoverDate = hover !== undefined && formatTime(hover);
  const hovered =
    hover === undefined
      ? []
      : plots.map((plot) => ({
          key: plot.key,
          style: plot.style,
          point: closest(plot.points, hover, maxGap / 2),
        }));
  const hoverLevel = hovered.find((item) => item.key === "level")?.point;
  const hoverPred = hovered.find((item) => item.key === "prediction")?.point;
  const liveDelta =
    hoverLevel && hoverPred && Math.abs(hoverLevel.time - hoverPred.time) <= 6 * minutes
      ? hoverLevel.value - hoverPred.value
      : undefined;

  const hoverLeftPx =
    hover !== undefined && canvas.width > 0 ? cursorX(canvas.width, hover) : undefined;
  const tooltipOnLeft =
    hoverLeftPx !== undefined && canvas.width > 0 && hoverLeftPx > canvas.width * 0.58;

  return (
    <div className="coastal-plot">
      <div className="coastal-plot-stage">
        <canvas
          ref={canvas.ref}
          tabIndex={0}
          aria-label="时间序列"
          aria-describedby={id}
          onKeyDown={(event) => {
            if (event.key === "Escape" && (brush || hover !== undefined)) {
              event.preventDefault();
              setHover(undefined);
              onBrush(null);
            }
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const value = hover ?? now;
            const step = Math.max(6 * minutes, (end - start) / 60);
            const target = clamp(value + (event.key === "ArrowLeft" ? -step : step), start, end);
            setHover(target);
            if (event.shiftKey) {
              const anchor = brush && value === brush[0] ? brush[1] : (brush?.[0] ?? value);
              onBrush(target >= anchor ? [anchor, target] : [target, anchor]);
            }
          }}
          onPointerDown={(event) => {
            if (event.button !== 0 || pointer.current) return;
            const { x: px } = pointerPosition(event);
            if (px < bounds.left || px > canvas.width - bounds.right) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            pointer.current = { id: event.pointerId, start: fromPointer(px), x: px, moved: false };
          }}
          onPointerMove={(event) => {
            const { x: px } = pointerPosition(event);
            const t = fromPointer(px);
            const current = pointer.current;
            if (current && current.id !== event.pointerId) return;
            setHover(px >= bounds.left && px <= canvas.width - bounds.right ? t : undefined);
            if (!current || (!current.moved && Math.abs(px - current.x) < 8)) return;
            current.moved = true;
            setDrag([Math.min(t, current.start), Math.max(t, current.start)]);
          }}
          onPointerUp={(event) => {
            const current = pointer.current;
            if (!current || current.id !== event.pointerId) return;
            const t = fromPointer(pointerPosition(event).x);
            if (current.moved && t !== current.start)
              onBrush([Math.min(t, current.start), Math.max(t, current.start)]);
            pointer.current = null;
            setDrag(null);
          }}
          onLostPointerCapture={() => {
            pointer.current = null;
            setDrag(null);
          }}
          onPointerLeave={() => setHover(undefined)}
          onBlur={() => setHover(undefined)}
        />
        {hoverDate && !drag && hoverLeftPx !== undefined && (
          <div
            className={`coastal-plot-hud ${tooltipOnLeft ? "align-left" : "align-right"}`}
            style={{
              left: tooltipOnLeft
                ? Math.max(bounds.left + 6, hoverLeftPx - 12)
                : Math.min(Math.max(bounds.left + 6, canvas.width - 178), hoverLeftPx + 12),
            }}
            aria-hidden="true"
          >
            <div className="hud-time">{hoverDate} UTC</div>
            {hovered.map(({ key, style, point }) => (
              <div className="hud-row" key={key} data-series={style || "primary"}>
                <span>
                  <i />
                  {metrics[key].label}
                </span>
                <b>
                  {point ? displayValue(key, point.value) : "—"}
                  {point?.quality === "p" ? " · 初步" : point?.quality === "v" ? " · 核验" : ""}
                </b>
              </div>
            ))}
            {liveDelta !== undefined && (
              <div className="hud-row hud-delta" data-sign={liveDelta >= 0 ? "pos" : "neg"}>
                <span>实测 − 预报</span>
                <b>
                  {liveDelta >= 0 ? "+" : ""}
                  {liveDelta.toFixed(2)} m
                </b>
              </div>
            )}
          </div>
        )}
      </div>
      <div className="coastal-plot-footer" id={id}>
        {hoverDate && !drag ? (
          <>
            <span>{hoverDate} UTC</span>
            {hovered.map(({ key, point }) => (
              <span key={key}>
                {metrics[key].label} <b>{point ? displayValue(key, point.value) : "—"}</b>
                {point && point.time !== hover && <small>{formatTime(point.time)}</small>}
                {point?.quality === "p" && <small>初步</small>}
              </span>
            ))}
          </>
        ) : (
          <>
            <span>UTC</span>
            <span>拖动曲线框选时段，方向键逐点巡检</span>
          </>
        )}
      </div>
    </div>
  );
}
