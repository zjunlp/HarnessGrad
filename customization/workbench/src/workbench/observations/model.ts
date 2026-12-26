import { getField, type ToolItem } from "../result";

export type Station = {
  id: string;
  name: string;
  latitude: number | null;
  longitude: number | null;
};
export type Observation = {
  stationId: string;
  time: number;
  waterLevelM: number | null;
  quality: string;
  datum: string;
};
export type TimeRange = [number, number];
export type ObservationData = { stations: Station[]; records: Observation[]; source: string };

function text(value: unknown, max = 120) {
  return typeof value === "string" && value.trim() && value.length <= max ? value.trim() : "";
}

function number(value: unknown, limit: number) {
  const parsed =
    typeof value === "string" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
      ? Number(value)
      : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && Math.abs(parsed) <= limit
    ? parsed
    : null;
}

export function readObservations(data: unknown): ObservationData | null {
  const observations = getField(data, "observations");
  if (!Array.isArray(observations)) return null;
  const stations = new Map<string, Station>();
  const declared = getField(data, "stations");
  for (const row of Array.isArray(declared) ? declared : []) {
    const id = text(getField(row, "stationId"));
    if (!id) continue;
    stations.set(id, {
      id,
      name: text(getField(row, "name")) || id,
      latitude: number(getField(row, "latitude"), 90),
      longitude: number(getField(row, "longitude"), 180),
    });
  }
  const records = new Map<string, Observation>();
  const defaultDatum = text(getField(data, "datum")) || "Unspecified";
  for (const row of observations) {
    const stationId = text(getField(row, "stationId"));
    const observedAt = text(getField(row, "observedAt"));
    const time = /(?:Z|[+-]\d{2}:\d{2})$/i.test(observedAt) ? Date.parse(observedAt) : NaN;
    if (!stationId || !Number.isFinite(time)) continue;
    if (!stations.has(stationId))
      stations.set(stationId, {
        id: stationId,
        name: text(getField(row, "stationName")) || stationId,
        latitude: number(getField(row, "latitude"), 90),
        longitude: number(getField(row, "longitude"), 180),
      });
    const waterLevelM = number(getField(row, "waterLevelM"), 100_000);
    const datum = text(getField(row, "datum")) || defaultDatum;
    records.set(JSON.stringify([stationId, time, datum]), {
      time,
      stationId,
      waterLevelM,
      quality: waterLevelM === null ? "Missing" : text(getField(row, "quality")) || "Reported",
      datum,
    });
  }
  return {
    stations: [...stations.values()],
    records: [...records.values()].sort((a, b) => a.time - b.time),
    source: text(getField(data, "source"), 200),
  };
}

export function filterObservations(records: Observation[], stations: string[], range: TimeRange) {
  const ids = new Set(stations);
  return records.filter(
    (row) => ids.has(row.stationId) && row.time >= range[0] && row.time <= range[1],
  );
}

export function selectionPrompt(
  item: ToolItem,
  stations: string[],
  range: TimeRange,
  records: Observation[],
) {
  const start = new Date(range[0]).toISOString();
  const end = new Date(range[1]).toISOString();
  const facts = records
    .slice(0, 16)
    .map(
      (row) =>
        `${new Date(row.time).toISOString()} | ${row.stationId} | ${row.waterLevelM ?? "missing"} | ${row.datum} | ${row.quality}`,
    );
  return [
    "Explain the water-level observations in this selection. Check coverage, missing values, and vertical datums before drawing conclusions.",
    `Stations ${stations.join(", ")} · ${start} to ${end}\nSource ${item.workbenchResult.server} / ${item.workbenchResult.tool} · result ${item.id}`,
    [
      `${facts.length} of ${records.length} selected records`,
      "Time (UTC) | Station | Level (m) | Datum | Quality",
      ...facts,
    ].join("\n"),
  ].join("\n\n");
}

function csvField(value: string | number | null) {
  if (value === null) return "";
  if (typeof value === "number") return String(value);
  const safe = /^\s*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function observationsCsv(records: Observation[], source: string, resultId: string) {
  const header = "station_id,observed_at_utc,water_level_m,quality,datum,source,result_id";
  return [
    header,
    ...records.map((row) =>
      [
        row.stationId,
        new Date(row.time).toISOString(),
        row.waterLevelM,
        row.quality,
        row.datum,
        source,
        resultId,
      ]
        .map(csvField)
        .join(","),
    ),
  ].join("\r\n");
}

const dateTime = new Intl.DateTimeFormat("en", {
  timeZone: "UTC",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export const formatUtc = (time: number) => dateTime.format(time);

export const seriesColors = ["#60bdff", "#efab69", "#59cbb2", "#c7a6fa", "#f18f9c", "#b9d878"];
export const lightSeriesColors = ["#1765a9", "#a34d12", "#10735f", "#784eb1", "#a52859", "#4a7423"];
