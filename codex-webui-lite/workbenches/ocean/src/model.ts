import type { CoastalReadings, Feed, Sample, SeriesKey, Station } from "./data-types";

export const metrics: Record<SeriesKey, { label: string; unit: string; digits: number }> = {
  level: { label: "实测潮位", unit: "m", digits: 2 },
  prediction: { label: "天文潮预报", unit: "m", digits: 2 },
  residual: { label: "实测减预报", unit: "m", digits: 2 },
  wave: { label: "有效浪高", unit: "m", digits: 2 },
  period: { label: "主导波周期", unit: "s", digits: 1 },
  wind: { label: "风速", unit: "m/s", digits: 1 },
  gust: { label: "阵风", unit: "m/s", digits: 1 },
  direction: { label: "来风方向", unit: "°T", digits: 0 },
  water: { label: "水温", unit: "°C", digits: 1 },
  air: { label: "气温", unit: "°C", digits: 1 },
  pressure: { label: "气压", unit: "hPa", digits: 1 },
};

export const utcTime = (time: number) => new Date(time).toISOString().slice(11, 16);
export const utcShort = (time: number) =>
  new Date(time).toISOString().slice(5, 16).replace("-", "/").replace("T", " ");
export const utcIso = (time: number) => new Date(time).toISOString();
export const displayValue = (key: SeriesKey, value: number) =>
  `${value.toFixed(metrics[key].digits)} ${metrics[key].unit}`;

export type TimeWindow = [number, number];

export function residual(level: Feed | undefined, prediction: Feed | undefined): Sample[] {
  if (!level || !prediction) return [];
  const byTime = new Map(prediction.points.map((point) => [point.time, point.value]));
  return level.points.flatMap((point) => {
    const expected = byTime.get(point.time);
    return expected === undefined ? [] : [{ ...point, value: point.value - expected }];
  });
}

export function within(points: Sample[], window: TimeWindow) {
  return points.filter(({ time }) => time >= window[0] && time <= window[1]);
}

export function closest(points: Sample[], target: number, tolerance = Infinity) {
  if (!points.length) return undefined;
  let left = 0;
  let right = points.length - 1;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (points[middle].time < target) left = middle + 1;
    else right = middle;
  }
  const next = points[left];
  const previous = points[left - 1];
  const nearest =
    previous && Math.abs(previous.time - target) < Math.abs(next.time - target) ? previous : next;
  return Math.abs(nearest.time - target) <= tolerance ? nearest : undefined;
}

export function searchStations(stations: Station[], query: string) {
  const text = query.trim().toLocaleLowerCase();
  if (!text) return [];
  const words = text.split(/[\s,]+/).filter(Boolean);
  return stations
    .filter((station) =>
      words.every((word) =>
        `${station.name} ${station.region} ${station.id}`.toLowerCase().includes(word),
      ),
    )
    .sort((a, b) => {
      const rank = (station: Station) =>
        station.id === text ? 0 : station.name.toLowerCase().startsWith(text) ? 1 : 2;
      return rank(a) - rank(b) || a.name.localeCompare(b.name);
    })
    .slice(0, 8);
}

function rowsFor(data: CoastalReadings, keys: SeriesKey[]) {
  return keys.flatMap<{ key: SeriesKey; sample: Sample; source: string }>((key) => {
    if (key === "residual") {
      const feed = data.feeds.level;
      const prediction = data.feeds.prediction;
      return residual(feed, prediction).map((sample) => ({
        key,
        sample,
        source: `${feed?.url || ""} | ${prediction?.url || ""}`,
      }));
    }
    const feed = data.feeds[key];
    return (feed?.points || []).map((sample) => ({ key, sample, source: feed?.url || "" }));
  });
}

const cell = (value: string | number | undefined) =>
  `"${String(value ?? "").replaceAll('"', '""')}"`;

export function coastalCsv(data: CoastalReadings, keys: SeriesKey[], window: TimeWindow) {
  const rows = rowsFor(data, keys)
    .filter(({ sample }) => sample.time >= window[0] && sample.time <= window[1])
    .sort((a, b) => a.sample.time - b.sample.time || a.key.localeCompare(b.key));
  return (
    [
      "station_id,network,ts_utc,metric,value,unit,datum,quality,flags,source",
      ...rows.map(({ key, sample, source }) =>
        [
          data.station,
          data.network,
          utcIso(sample.time),
          key,
          Number(sample.value.toFixed(4)),
          metrics[key].unit,
          key === "level" || key === "prediction" ? "MLLW" : "",
          sample.quality,
          sample.flags,
          source,
        ]
          .map(cell)
          .join(","),
      ),
    ].join("\r\n") + "\r\n"
  );
}

export function coastalDraft(
  data: CoastalReadings,
  station: Station,
  keys: SeriesKey[],
  window: TimeWindow,
) {
  const rows = rowsFor(data, keys).filter(
    ({ sample }) => sample.time >= window[0] && sample.time <= window[1],
  );
  const summary = keys.flatMap((key) => {
    const samples = rows.filter((row) => row.key === key).map(({ sample }) => sample);
    if (!samples.length) return [];
    const latest = samples.at(-1)!;
    const low = Math.min(...samples.map((sample) => sample.value));
    const high = Math.max(...samples.map((sample) => sample.value));
    return `- ${metrics[key].label}（${key}）${samples.length} 点，范围 ${displayValue(key, low)} 至 ${displayValue(key, high)}，最后一点 ${utcIso(latest.time)} ${displayValue(key, latest.value)}${latest.quality === "p" ? "（初步）" : ""}`;
  });
  const sources = [
    ...new Set(
      keys
        .flatMap((key) =>
          key === "residual"
            ? [data.feeds.level?.url, data.feeds.prediction?.url]
            : [data.feeds[key]?.url],
        )
        .filter(Boolean),
    ),
  ];
  const isTidal =
    keys.includes("level") || keys.includes("prediction") || keys.includes("residual");
  return [
    "请解读这段 NOAA 海洋观测，指出值得关注的变化、缺测和数据限制，给出可复核的依据。",
    `${station.name} · ${data.network === "tide" ? "NOAA CO-OPS" : "NOAA NDBC"} ${station.id} · ${station.lat}, ${station.lon}`,
    `${utcIso(window[0])} 至 ${utcIso(window[1])}${isTidal ? " · 潮位基准 MLLW" : ""}`,
    ...summary,
    ...sources.map((url) => `- ${url}`),
  ].join("\n");
}

export function nearbyStations(
  selected: Station | undefined,
  stations: Station[],
  maximumKm: number,
) {
  if (!selected) return [];
  const radians = Math.PI / 180;
  return stations
    .flatMap((station) => {
      if (station.id === selected.id) return [];
      const latitude = Math.sin(((station.lat - selected.lat) * radians) / 2) ** 2;
      const longitude = Math.sin(((station.lon - selected.lon) * radians) / 2) ** 2;
      const haversine =
        latitude + longitude * Math.cos(selected.lat * radians) * Math.cos(station.lat * radians);
      const km = 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(haversine)));
      return km <= maximumKm ? [{ station, km }] : [];
    })
    .sort((a, b) => a.km - b.km);
}

const COMPASS_16 = [
  ["N", "北"],
  ["NNE", "东北偏北"],
  ["NE", "东北"],
  ["ENE", "东北偏东"],
  ["E", "东"],
  ["ESE", "东南偏东"],
  ["SE", "东南"],
  ["SSE", "东南偏南"],
  ["S", "南"],
  ["SSW", "西南偏南"],
  ["SW", "西南"],
  ["WSW", "西南偏西"],
  ["W", "西"],
  ["WNW", "西北偏西"],
  ["NW", "西北"],
  ["NNW", "西北偏北"],
] as const;

export function cardinalDirection(degrees: number) {
  const normalized = ((degrees % 360) + 360) % 360;
  const index = Math.round(normalized / 22.5) % 16;
  const [code, label] = COMPASS_16[index];
  return { code, label, degrees: Math.round(normalized) };
}

const BEAUFORT_THRESHOLDS: [number, number, string][] = [
  [0.3, 0, "静风"],
  [1.6, 1, "软风"],
  [3.4, 2, "轻风"],
  [5.5, 3, "微风"],
  [8.0, 4, "和风"],
  [10.8, 5, "清风"],
  [13.9, 6, "强风"],
  [17.2, 7, "疾风"],
  [20.8, 8, "大风"],
  [24.5, 9, "烈风"],
  [28.5, 10, "狂风"],
  [32.7, 11, "暴风"],
];

export function beaufortScale(speedMs: number) {
  const knots = speedMs * 1.943844;
  for (const [limit, force, label] of BEAUFORT_THRESHOLDS) {
    if (speedMs < limit) return { force, label, knots };
  }
  return { force: 12, label: "飓风", knots };
}

const DOUGLAS_THRESHOLDS: [number, number, string][] = [
  [0.01, 0, "无浪"],
  [0.1, 1, "微纹"],
  [0.5, 2, "微浪"],
  [1.25, 3, "轻浪"],
  [2.5, 4, "中浪"],
  [4.0, 5, "大浪"],
  [6.0, 6, "巨浪"],
  [9.0, 7, "狂浪"],
  [14.0, 8, "狂涛"],
];

export function douglasWaveScale(waveM: number) {
  for (const [limit, code, label] of DOUGLAS_THRESHOLDS) {
    if (waveM < limit) return { code, label };
  }
  return { code: 9, label: "怒涛" };
}

export function formatCountdown(ms: number) {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (!hours) return `${minutes} 分钟`;
  return minutes ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
}

export type TidePhaseSummary = {
  phase: "flood" | "ebb" | "slack";
  ratePerHour: number | null;
  observed?: Sample;
  predicted?: Sample;
  nextEvent?: { kind: "H" | "L"; time: number; value: number; inMs: number };
  nextHigh?: { time: number; value: number };
  nextLow?: { time: number; value: number };
  rangeMin: number;
  rangeMax: number;
  floodClearance?: number;
  floodState?: "safe" | "watch" | "alert";
};

export function tidePhaseSummary(data: CoastalReadings): TidePhaseSummary | null {
  if (data.network !== "tide") return null;
  const levelPoints = data.feeds.level?.points || [];
  const predPoints = data.feeds.prediction?.points || [];
  const observed = levelPoints.at(-1);
  const referenceSeries = levelPoints.length >= 2 ? levelPoints : predPoints;
  if (!observed && !predPoints.length) return null;

  const anchor = observed ?? closest(predPoints, data.now, 60 * 60_000) ?? predPoints.at(-1)!;
  const predicted = closest(predPoints, anchor.time, 6 * 60_000);
  const earlierTarget = anchor.time - 36 * 60_000;
  const earlier =
    closest(referenceSeries, earlierTarget, 30 * 60_000) ??
    (referenceSeries.length >= 2 ? referenceSeries[referenceSeries.length - 2] : undefined);

  let ratePerHour: number | null = null;
  if (earlier && anchor.time > earlier.time) {
    ratePerHour = ((anchor.value - earlier.value) / (anchor.time - earlier.time)) * 3_600_000;
  }

  const upcoming = (data.tides || []).filter((event) => event.time >= data.now);
  const nextEventRaw = upcoming[0];
  const nextHigh = upcoming.find((event) => event.kind === "H");
  const nextLow = upcoming.find((event) => event.kind === "L");

  const phase: TidePhaseSummary["phase"] =
    ratePerHour !== null
      ? Math.abs(ratePerHour) < 0.03
        ? "slack"
        : ratePerHour > 0
          ? "flood"
          : "ebb"
      : nextEventRaw?.kind === "H"
        ? "flood"
        : nextEventRaw?.kind === "L"
          ? "ebb"
          : "slack";

  const scaleSamples = [
    0,
    anchor.value,
    ...(predicted ? [predicted.value] : []),
    ...(nextHigh ? [nextHigh.value] : []),
    ...(nextLow ? [nextLow.value] : []),
    ...(data.threshold ? [data.threshold.minor] : []),
  ];
  const rangeMin = Math.min(...scaleSamples);
  const rangeMax = Math.max(...scaleSamples, rangeMin + 0.5);

  const floodClearance =
    data.threshold && observed ? data.threshold.minor - observed.value : undefined;
  const floodState: TidePhaseSummary["floodState"] =
    floodClearance === undefined
      ? undefined
      : floodClearance <= 0
        ? "alert"
        : floodClearance <= 0.35
          ? "watch"
          : "safe";

  return {
    phase,
    ratePerHour,
    observed,
    predicted,
    nextEvent: nextEventRaw
      ? {
          kind: nextEventRaw.kind,
          time: nextEventRaw.time,
          value: nextEventRaw.value,
          inMs: Math.max(0, nextEventRaw.time - data.now),
        }
      : undefined,
    nextHigh,
    nextLow,
    rangeMin,
    rangeMax,
    floodClearance,
    floodState,
  };
}

export function coastalQuickDraft(
  data: CoastalReadings,
  station: Station,
  keys: SeriesKey[],
  window: TimeWindow,
  focus: "anomaly" | "flood" | "seastate",
) {
  const lead =
    focus === "flood"
      ? "请基于以下 NOAA 潮位观测与轻度淹水阈值（MLLW），评估接下来 12 小时的近岸高潮淹水风险、风暴增水余量与不确定性。"
      : focus === "seastate"
        ? "请结合以下 NOAA 实测浪高、周期、风速风向与气压数据，评估当前海况等级、涌浪特征及对近岸或海上作业的影响。"
        : "请诊断这段 NOAA 实测与天文潮预报之间的潮位差（增减水）变化，分析可能的天气或气象强迫因素，并核查缺测与数据质量。";
  const base = coastalDraft(data, station, keys, window);
  return `${lead}\n${base.split("\n").slice(1).join("\n")}`;
}
