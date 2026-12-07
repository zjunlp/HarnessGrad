import {
  ArrowDownRight,
  ArrowUpRight,
  Compass,
  Minus,
  ShieldAlert,
  Waves,
  Wind,
} from "lucide-react";
import type { CoastalReadings, SeriesKey } from "./data-types";
import {
  beaufortScale,
  cardinalDirection,
  douglasWaveScale,
  formatCountdown,
  tidePhaseSummary,
  utcShort,
} from "./model";

export function TideStageGauge({ data }: { data: CoastalReadings }) {
  const summary = tidePhaseSummary(data);
  if (!summary) return null;

  const span = Math.max(0.25, summary.rangeMax - summary.rangeMin);
  const pct = (value: number) =>
    Math.max(2, Math.min(98, ((value - summary.rangeMin) / span) * 100));

  const phaseMeta =
    summary.phase === "flood"
      ? { label: "涨潮 · FLOOD", icon: ArrowUpRight, tone: "rising" }
      : summary.phase === "ebb"
        ? { label: "落潮 · EBB", icon: ArrowDownRight, tone: "falling" }
        : { label: "平潮 · SLACK", icon: Minus, tone: "slack" };
  const PhaseIcon = phaseMeta.icon;

  const currentLevel = summary.observed?.value ?? summary.predicted?.value;
  const threshold = data.threshold?.minor;

  return (
    <section className="ocean-instrument tide-stage-card" aria-label="潮汐相位与水位标尺">
      <div className="tide-stage-top">
        <div className="tide-phase-cluster">
          <span className="tide-phase-badge" data-tone={phaseMeta.tone}>
            <PhaseIcon size={13} aria-hidden="true" />
            {phaseMeta.label}
          </span>
          {summary.ratePerHour !== null && (
            <span className="tide-rate-chip">
              变化率{" "}
              <b>
                {summary.ratePerHour >= 0 ? "+" : ""}
                {summary.ratePerHour.toFixed(2)} m/h
              </b>
            </span>
          )}
          {summary.nextEvent && (
            <span className="tide-countdown-chip">
              距下次{summary.nextEvent.kind === "H" ? "高潮" : "低潮"}{" "}
              <b>{formatCountdown(summary.nextEvent.inMs)}</b>
            </span>
          )}
        </div>
        {summary.floodClearance !== undefined && summary.floodState && (
          <span className="tide-flood-chip" data-state={summary.floodState}>
            {summary.floodState !== "safe" && <ShieldAlert size={13} aria-hidden="true" />}
            {summary.floodClearance > 0
              ? `距轻度淹水 +${summary.floodClearance.toFixed(2)} m`
              : `超轻度淹水阈值 ${Math.abs(summary.floodClearance).toFixed(2)} m`}
          </span>
        )}
      </div>

      <div className="tide-ruler-wrap" aria-label="水位基准标尺">
        <div className="tide-ruler-track">
          {currentLevel !== undefined && (
            <div className="tide-ruler-fill" style={{ width: `${pct(currentLevel)}%` }} />
          )}
          {threshold !== undefined && (
            <div
              className="tide-ruler-hazard"
              style={{ left: `${pct(threshold)}%` }}
              title={`NOAA 轻度淹水阈值 ${threshold.toFixed(2)} m MLLW`}
            />
          )}
          <span
            className="tide-ruler-tick datum"
            style={{ left: `${pct(0)}%` }}
            title="MLLW 基准面 0.00 m"
          />
          {summary.nextLow && (
            <span
              className="tide-ruler-tick extrema"
              style={{ left: `${pct(summary.nextLow.value)}%` }}
              title={`下次低潮 ${summary.nextLow.value.toFixed(2)} m (${utcShort(summary.nextLow.time)} UTC)`}
            />
          )}
          {summary.nextHigh && (
            <span
              className="tide-ruler-tick extrema"
              style={{ left: `${pct(summary.nextHigh.value)}%` }}
              title={`下次高潮 ${summary.nextHigh.value.toFixed(2)} m (${utcShort(summary.nextHigh.time)} UTC)`}
            />
          )}
          {summary.predicted && (
            <span
              className="tide-ruler-pred"
              style={{ left: `${pct(summary.predicted.value)}%` }}
              title={`天文潮预报 ${summary.predicted.value.toFixed(2)} m`}
            />
          )}
          {currentLevel !== undefined && (
            <span
              className="tide-ruler-now"
              style={{ left: `${pct(currentLevel)}%` }}
              title={`当前水位 ${currentLevel.toFixed(2)} m MLLW`}
            />
          )}
        </div>
        <div className="tide-ruler-legend">
          <span>MLLW 0.00 m</span>
          {summary.nextLow && <span>低潮 {summary.nextLow.value.toFixed(2)} m</span>}
          {summary.nextHigh && <span>高潮 {summary.nextHigh.value.toFixed(2)} m</span>}
          {threshold !== undefined && (
            <span className="is-hazard">轻度淹水 {threshold.toFixed(2)} m</span>
          )}
        </div>
      </div>
    </section>
  );
}

export function MarineWindCompass({ data }: { data: CoastalReadings }) {
  const latest = (key: SeriesKey) => data.feeds[key]?.points.at(-1);
  const wind = latest("wind");
  const gust = latest("gust");
  const direction = latest("direction");
  const wave = latest("wave");
  const period = latest("period");
  const water = latest("water");
  const air = latest("air");
  const pressure = latest("pressure");

  if (!wind && !wave && !water && !pressure) return null;

  const windDir = direction ? cardinalDirection(direction.value) : null;
  const beaufort = wind ? beaufortScale(wind.value) : null;
  const douglas = wave ? douglasWaveScale(wave.value) : null;
  const tempDelta = water && air ? water.value - air.value : null;

  return (
    <section className="ocean-instrument marine-compass-card" aria-label="海况与风向罗盘仪">
      <div className="compass-dial-box" aria-hidden="true">
        <svg viewBox="0 0 112 112" className="compass-svg">
          <circle cx="56" cy="56" r="49" className="compass-ring-outer" />
          <circle cx="56" cy="56" r="38" className="compass-ring-inner" />
          {Array.from({ length: 36 }, (_, index) => {
            const angle = index * 10;
            const major = angle % 90 === 0;
            const mid = angle % 30 === 0;
            const r1 = major ? 41 : mid ? 43.5 : 46;
            const rad = ((angle - 90) * Math.PI) / 180;
            return (
              <line
                key={angle}
                x1={56 + Math.cos(rad) * r1}
                y1={56 + Math.sin(rad) * r1}
                x2={56 + Math.cos(rad) * 49}
                y2={56 + Math.sin(rad) * 49}
                className={major ? "compass-tick major" : "compass-tick"}
              />
            );
          })}
          <text x="56" y="18" textAnchor="middle" className="compass-cardinal north">
            N
          </text>
          <text x="95" y="59.5" textAnchor="middle" className="compass-cardinal">
            E
          </text>
          <text x="56" y="102" textAnchor="middle" className="compass-cardinal">
            S
          </text>
          <text x="17" y="59.5" textAnchor="middle" className="compass-cardinal">
            W
          </text>
          {windDir && (
            <g transform={`rotate(${windDir.degrees} 56 56)`}>
              <path d="M56 11 L60.5 22 L56 19.5 L51.5 22 Z" className="compass-arrow" />
              <line x1="56" y1="20" x2="56" y2="30" className="compass-stem" />
            </g>
          )}
          <text x="56" y="54" textAnchor="middle" className="compass-speed-num">
            {wind ? wind.value.toFixed(1) : wave ? wave.value.toFixed(2) : "—"}
          </text>
          <text x="56" y="67" textAnchor="middle" className="compass-speed-unit">
            {wind ? "m/s" : wave ? "m 浪高" : "无风速"}
          </text>
        </svg>
      </div>

      <div className="marine-state-readout">
        <div className="marine-state-head">
          <span className="marine-instrument-title">
            <Compass size={13} aria-hidden="true" />
            实时海况与风场仪
          </span>
          {windDir && (
            <span className="marine-bearing-pill">
              来向 {windDir.code} · {String(windDir.degrees).padStart(3, "0")}°T（{windDir.label}）
            </span>
          )}
        </div>
        <div className="marine-state-grid">
          {beaufort && wind && (
            <div className="marine-pill-stat">
              <span>
                <Wind size={12} aria-hidden="true" /> 蒲福风级
              </span>
              <strong>
                {beaufort.force} 级 · {beaufort.label}
              </strong>
              <small>
                {beaufort.knots.toFixed(1)} kt
                {gust ? ` · 阵风 ${gust.value.toFixed(1)} m/s` : ""}
              </small>
            </div>
          )}
          {douglas && wave && (
            <div className="marine-pill-stat">
              <span>
                <Waves size={12} aria-hidden="true" /> 道格拉斯海况
              </span>
              <strong>
                {douglas.code} 级 · {douglas.label}
              </strong>
              <small>
                有效浪高 {wave.value.toFixed(2)} m
                {period ? ` · 周期 ${period.value.toFixed(1)} s` : ""}
              </small>
            </div>
          )}
          {pressure && (
            <div className="marine-pill-stat">
              <span>海平面气压</span>
              <strong>{pressure.value.toFixed(1)} hPa</strong>
              <small>
                {pressure.value < 1005
                  ? "低压槽偏强"
                  : pressure.value > 1020
                    ? "高压稳定"
                    : "常态气压"}
              </small>
            </div>
          )}
          {tempDelta !== null && water && air && (
            <div className="marine-pill-stat">
              <span>海气温差</span>
              <strong>
                {tempDelta >= 0 ? "+" : ""}
                {tempDelta.toFixed(1)} °C
              </strong>
              <small>
                水温 {water.value.toFixed(1)}° / 气温 {air.value.toFixed(1)}°
              </small>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
