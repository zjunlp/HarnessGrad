export type Network = "tide" | "buoy";
export type Station = { id: string; name: string; region: string; lat: number; lon: number };
export type SeriesKey =
  | "level"
  | "prediction"
  | "residual"
  | "wave"
  | "period"
  | "wind"
  | "gust"
  | "direction"
  | "water"
  | "air"
  | "pressure";
export type Sample = { time: number; value: number; quality?: "p" | "v"; flags?: string };
export type Feed = { points: Sample[]; state: "ok" | "empty" | "unavailable"; url: string };
export type TideEvent = Sample & { kind: "H" | "L" };
export type CoastalCatalog = { stations: Station[]; fetchedAt: number; cached: boolean };
export type CoastalReadings = {
  station: string;
  network: Network;
  start: number;
  now: number;
  fetchedAt: number;
  cached: boolean;
  feeds: Partial<Record<SeriesKey, Feed>>;
  tides?: TideEvent[];
  tideSource?: string;
  threshold?: { minor: number; url: string };
};

export const HOUR = 3_600_000;
export const coastalRanges = [24, 72, 168] as const;
