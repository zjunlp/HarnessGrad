import {
  HOUR,
  coastalRanges,
  type CoastalCatalog,
  type CoastalReadings,
  type Feed,
  type Network,
  type Sample,
  type Station,
  type TideEvent,
} from "./coastal-contract.js";
const coops = "https://api.tidesandcurrents.noaa.gov";
const ndbc = "https://www.ndbc.noaa.gov";
const gaugePattern = /^\d{7}$/;
const buoyPattern = /^[A-Z0-9]{3,8}$/;
const noData =
  /no data (was|were|found|available)|no predictions|station does not offer|not available for this station|unsupported datum|datum is not supported/i;

export function validStation(network: Network, id: string) {
  return (network === "tide" ? gaugePattern : buoyPattern).test(id);
}

const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const number = (value: unknown) => {
  if (typeof value === "string" && /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim()))
    value = Number(value);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
};
const date = (value: unknown) =>
  typeof value === "string" && /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(value)
    ? Date.parse(value.replace(" ", "T") + ":00Z")
    : NaN;
const sort = <T extends Sample>(rows: T[]) =>
  [...new Map(rows.map((row) => [row.time, row])).values()].sort((a, b) => a.time - b.time);

export function parseCoopsData(data: unknown, valueField = "v"): Feed["points"] {
  const envelope = fields(data);
  return sort(
    array(envelope.data ?? envelope.predictions).flatMap((row) => {
      const payload = fields(row);
      const time = date(payload.t);
      const value = number(payload[valueField]);
      if (!Number.isFinite(time) || value === null) return [];
      return [
        {
          time,
          value,
          ...(payload.q === "p" || payload.q === "v" ? { quality: payload.q } : {}),
          ...(typeof payload.f === "string" ? { flags: payload.f.slice(0, 35) } : {}),
        },
      ];
    }),
  );
}

export function parseBuoyData(input: string, start: number, end: number): CoastalReadings["feeds"] {
  const [header, units, ...lines] = input.trim().split(/\r?\n/);
  const columns = header?.split(/\s+/) || [];
  if (!columns[0]?.startsWith("#YY") || !units?.startsWith("#"))
    throw new Error("Invalid NDBC feed");
  const keys = {
    wave: "WVHT",
    period: "DPD",
    wind: "WSPD",
    gust: "GST",
    direction: "WDIR",
    water: "WTMP",
    air: "ATMP",
    pressure: "PRES",
  } as const;
  const entries = Object.entries(keys).map(([key, column]) => ({
    key: key as keyof typeof keys,
    index: columns.indexOf(column),
    points: [] as Sample[],
  }));
  for (const line of lines) {
    const cells = line.trim().split(/\s+/);
    if (!/^\d{4}$/.test(cells[0]) || cells.slice(1, 5).some((cell) => !/^\d\d$/.test(cell)))
      continue;
    const time = date(`${cells[0]}-${cells[1]}-${cells[2]} ${cells[3]}:${cells[4]}`);
    if (!Number.isFinite(time) || time < start || time > end) continue;
    for (const entry of entries) {
      const value = number(cells[entry.index]);
      if (value === null || (entry.key === "period" && value <= 0)) continue;
      entry.points.push({ time, value });
    }
  }
  return Object.fromEntries(
    entries.map(({ key, points }) => [
      key,
      { points: sort(points), state: points.length ? "ok" : "empty", url: "" },
    ]),
  );
}

export function parseMinorThreshold(data: unknown) {
  const station = fields(array(fields(data).stations)[0]);
  const datums = fields(station.datums);
  const lowerLow = array(datums.datums)
    .map(fields)
    .find((datum) => datum.name === "MLLW");
  const zero = number(lowerLow?.value);
  const minor = number(fields(station.floodlevels).nos_minor);
  if (datums.units !== "meters" || zero === null || minor === null) return undefined;
  // MDAPI flood elevations and tidal datums are both given above Station Datum.
  return Math.round((minor - zero) * 1000) / 1000;
}

type Timed<T> = { data: T; fetchedAt: number; cached: boolean };

function timedCache<T>(ttl: number, maximum: number, maxStale: number) {
  const entries = new Map<string, Timed<T>>();
  const pending = new Map<string, Promise<Timed<T>>>();
  return async (key: string, read: () => Promise<T>, fresh = false): Promise<Timed<T>> => {
    const saved = entries.get(key);
    if (saved && Date.now() - saved.fetchedAt < (fresh ? Math.min(30_000, ttl) : ttl))
      return { ...saved, cached: true };
    const ongoing = pending.get(key);
    if (ongoing) return ongoing;
    if (pending.size >= 24) {
      if (saved && Date.now() - saved.fetchedAt < maxStale) return { ...saved, cached: true };
      throw new Error("NOAA request queue is busy");
    }
    const request = Promise.resolve()
      .then(read)
      .then((data) => {
        const result = { data, fetchedAt: Date.now(), cached: false };
        entries.delete(key);
        entries.set(key, result);
        if (entries.size > maximum) entries.delete(entries.keys().next().value!);
        return result;
      })
      .catch((error) => {
        if (saved && Date.now() - saved.fetchedAt < maxStale) return { ...saved, cached: true };
        throw error;
      })
      .finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  };
}

async function retrieve(url: string, limit = 6_000_000) {
  const result = await fetch(url, { signal: AbortSignal.timeout(9000), redirect: "error" });
  if (!result.ok) {
    await result.body?.cancel();
    throw new Error(`NOAA returned HTTP ${result.status}`);
  }
  const reader = result.body?.getReader();
  if (!reader) throw new Error("NOAA returned an empty body");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > limit) {
      await reader.cancel();
      throw new Error("NOAA response exceeds the size limit");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseGauges(payload: unknown): Station[] {
  if (!Array.isArray(fields(payload).stations)) throw new Error("Invalid CO-OPS station catalog");
  return array(fields(payload).stations).flatMap((row) => {
    const record = fields(row);
    const { id, name, state } = record;
    const lat = number(record.lat);
    const lon = number(record.lng);
    if (
      record.tidal !== true ||
      record.greatlakes === true ||
      typeof id !== "string" ||
      !gaugePattern.test(id) ||
      typeof name !== "string" ||
      lat === null ||
      lon === null ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    )
      return [];
    return [{ id, name, region: typeof state === "string" ? state : "", lat, lon }];
  });
}

function decodeXml(value: string) {
  const entities: Record<string, string> = {
    "&amp;": "&",
    "&quot;": '"',
    "&apos;": "'",
    "&lt;": "<",
    "&gt;": ">",
  };
  return value.replace(/&(amp|quot|apos|lt|gt);/g, (entity) => entities[entity]);
}

function parseBuoys(input: string): Station[] {
  const stations: Station[] = [];
  for (const match of input.matchAll(/<station\s+([^<>]+?)\/?>/g)) {
    const row = Object.fromEntries(
      [...match[1].matchAll(/([a-z]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]),
    );
    const lat = number(row.lat);
    const lon = number(row.lon);
    if (
      row.type !== "buoy" ||
      row.met !== "y" ||
      !buoyPattern.test(row.id || "") ||
      lat === null ||
      lon === null ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    )
      continue;
    stations.push({ id: row.id, name: decodeXml(row.name || row.id), region: "", lat, lon });
  }
  if (!stations.length) throw new Error("Invalid NDBC buoy catalog");
  return stations;
}

const cacheCatalog = timedCache<Station[]>(6 * HOUR, 2, 7 * 24 * HOUR);
export async function coastalCatalog(network: Network): Promise<CoastalCatalog> {
  const result = await cacheCatalog(network, async () =>
    network === "tide"
      ? parseGauges(
          JSON.parse(await retrieve(`${coops}/mdapi/prod/webapi/stations.json?type=waterlevels`)),
        )
      : parseBuoys(await retrieve(`${ndbc}/activestations.xml`)),
  );
  return { stations: result.data, fetchedAt: result.fetchedAt, cached: result.cached };
}

function coopsUrl(station: string, product: string, params: Record<string, string>) {
  const query = new URLSearchParams({
    station,
    product,
    application: "CodexWebCoastal",
    time_zone: "gmt",
    units: "metric",
    format: "json",
    ...params,
  });
  return `${coops}/api/prod/datagetter?${query}`;
}

async function coopsFeed(
  url: string,
  valueField?: string,
): Promise<Feed & { events?: TideEvent[] }> {
  try {
    const payload = fields(JSON.parse(await retrieve(url)));
    const error = fields(payload.error).message;
    if (typeof error === "string" && noData.test(error)) return { url, state: "empty", points: [] };
    if (!Array.isArray(payload.data) && !Array.isArray(payload.predictions))
      throw new Error("Invalid CO-OPS feed");
    const points = parseCoopsData(payload, valueField);
    const events = sort(
      array(payload.predictions).flatMap((row): TideEvent[] => {
        const item = fields(row);
        const time = date(item.t);
        const value = number(item.v);
        return (item.type === "H" || item.type === "L") && Number.isFinite(time) && value !== null
          ? [{ time, value, kind: item.type }]
          : [];
      }),
    );
    return {
      url,
      state: points.length ? "ok" : "empty",
      points,
      ...(events.length ? { events } : {}),
    };
  } catch {
    return { url, state: "unavailable", points: [] };
  }
}

const requestDate = (time: number) =>
  new Date(time).toISOString().slice(0, 16).replaceAll("-", "").replace("T", " ");
type Product = "main" | "weather";
type Payload = Omit<CoastalReadings, "cached" | "fetchedAt">;
const cacheReadings = timedCache<Payload>(3 * 60_000, 64, 6 * HOUR);
const cacheThreshold = timedCache<number | undefined>(24 * HOUR, 180, 30 * 24 * HOUR);
async function thresholdAt(station: string) {
  const url = `${coops}/mdapi/prod/webapi/stations/${station}.json?expand=datums,floodlevels&units=metric`;
  const threshold = await cacheThreshold(station, async () =>
    parseMinorThreshold(JSON.parse(await retrieve(url))),
  ).catch(() => undefined);
  return threshold?.data === undefined ? undefined : { minor: threshold.data, url };
}

export async function coastalReadings(
  network: Network,
  station: string,
  hours: number,
  product: Product,
  fresh = false,
): Promise<CoastalReadings> {
  if (
    !validStation(network, station) ||
    !coastalRanges.some((range) => hours === range) ||
    (network === "buoy" && product !== "main")
  ) {
    throw new Error("Invalid NOAA station request");
  }
  const result = await cacheReadings(
    `${network}/${station}/${hours}/${product}`,
    async () => {
      const now = Date.now();
      const start = now - hours * HOUR;
      const common = { station, network, start, now };
      if (network === "buoy") {
        const url = `${ndbc}/data/realtime2/${station.toLowerCase()}.txt`;
        const feeds = parseBuoyData(await retrieve(url), start, now);
        for (const feed of Object.values(feeds)) feed.url = url;
        return { ...common, feeds };
      }
      const bounds = { begin_date: requestDate(start), end_date: requestDate(now) };
      if (product === "weather") {
        const products = [
          ["wind", "wind", "s"],
          ["water", "water_temperature", "v"],
          ["air", "air_temperature", "v"],
          ["pressure", "air_pressure", "v"],
        ] as const;
        const entries = await Promise.all(
          products.map(
            async ([key, name, valueField]) =>
              [
                key,
                await coopsFeed(coopsUrl(station, name, { ...bounds, interval: "h" }), valueField),
              ] as const,
          ),
        );
        if (entries.every(([, feed]) => feed.state === "unavailable"))
          throw new Error("All CO-OPS sensors unavailable");
        return { ...common, feeds: Object.fromEntries(entries) };
      }
      const tidalBounds = { ...bounds, end_date: requestDate(now + 48 * HOUR), datum: "MLLW" };
      const [level, prediction, extrema, threshold] = await Promise.all([
        coopsFeed(coopsUrl(station, "water_level", { ...bounds, datum: "MLLW" })),
        coopsFeed(coopsUrl(station, "predictions", { ...tidalBounds, interval: "6" })),
        coopsFeed(
          coopsUrl(station, "predictions", {
            ...tidalBounds,
            begin_date: requestDate(now),
            interval: "hilo",
          }),
        ),
        thresholdAt(station),
      ]);
      if ([level, prediction, extrema].every((feed) => feed.state === "unavailable"))
        throw new Error("All tidal feeds unavailable");
      return {
        ...common,
        feeds: { level, prediction },
        tides: extrema.events || [],
        tideSource: extrema.url,
        ...(threshold && { threshold }),
      };
    },
    fresh,
  );
  return { ...result.data, fetchedAt: result.fetchedAt, cached: result.cached };
}
