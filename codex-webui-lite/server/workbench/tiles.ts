/**
 * Secure, allowlisted, cached proxy for real Web Mercator map tiles and NOAA GOES satellite imagery.
 * Enables sandboxed domain-workbench.v1 iframes (which keep strict `img-src 'self'` CSP)
 * to render commercial-grade real geographic maps & live satellite products without relaxing CSP.
 */

const TILE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const SATELLITE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_TILE_CACHE = 512;
const MAX_SAT_CACHE = 32;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
const FETCH_TIMEOUT_MS = 8_000;

export type MapTileStyle = "ocean" | "ocean-ref" | "light" | "dark" | "satellite";
export type GoesSector = "taw" | "ga" | "eus" | "tpw";
export type GoesBand = "GEOCOLOR" | "13" | "08" | "02";

export type CachedImage = {
  body: Buffer;
  contentType: string;
  fetchedAt: number;
};

const GOES_SECTOR_SPECS: Record<GoesSector, { sat: "GOES19" | "GOES18"; size: string }> = {
  taw: { sat: "GOES19", size: "900x540.jpg" },
  ga: { sat: "GOES19", size: "1000x1000.jpg" },
  eus: { sat: "GOES19", size: "1000x1000.jpg" },
  tpw: { sat: "GOES18", size: "900x540.jpg" },
};

const GOES_BANDS = new Set<string>(["GEOCOLOR", "13", "08", "02"]);

export function resolveTileUrl(style: string, z: number, x: number, y: number): string | null {
  if (!Number.isInteger(z) || z < 0 || z > 14) return null;
  const maxIndex = 1 << z;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= maxIndex || y >= maxIndex) {
    return null;
  }
  switch (style) {
    case "ocean":
      return `https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Base/MapServer/tile/${z}/${y}/${x}`;
    case "ocean-ref":
      return `https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Reference/MapServer/tile/${z}/${y}/${x}`;
    case "light":
      return `https://a.basemaps.cartocdn.com/rastertiles/voyager/${z}/${x}/${y}.png`;
    case "dark":
      return `https://a.basemaps.cartocdn.com/dark_all/${z}/${x}/${y}.png`;
    case "satellite":
      return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
    default:
      return null;
  }
}

export function resolveGoesUrl(sector: string, band: string): string | null {
  const sec = GOES_SECTOR_SPECS[sector as GoesSector];
  const upperBand = band.toUpperCase();
  if (!sec || !GOES_BANDS.has(upperBand)) return null;
  return `https://cdn.star.nesdis.noaa.gov/${sec.sat}/ABI/SECTOR/${sector}/${upperBand}/${sec.size}`;
}

class ImageLruCache {
  private readonly store = new Map<string, CachedImage>();
  private readonly pending = new Map<string, Promise<CachedImage>>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
  ) {}

  async getOrFetch(key: string, url: string): Promise<CachedImage> {
    const now = Date.now();
    const hit = this.store.get(key);
    if (hit && now - hit.fetchedAt < this.ttlMs) {
      this.store.delete(key);
      this.store.set(key, hit);
      return hit;
    }
    const inflight = this.pending.get(key);
    if (inflight) return inflight;

    const task = fetchBoundedImage(url)
      .then((image) => {
        if (this.store.size >= this.maxEntries) {
          const oldest = this.store.keys().next().value;
          if (oldest !== undefined) this.store.delete(oldest);
        }
        this.store.set(key, image);
        return image;
      })
      .finally(() => {
        this.pending.delete(key);
      });
    this.pending.set(key, task);
    return task;
  }
}

async function fetchBoundedImage(url: string): Promise<CachedImage> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      "User-Agent": "codex-webui-lite/1.0 (domain-workbench map proxy)",
      Accept: "image/png,image/jpeg,image/webp,image/*;q=0.8",
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Upstream tile/imagery returned HTTP ${response.status}`);
  }
  const contentType = (response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  if (!contentType.startsWith("image/")) {
    await response.body?.cancel();
    throw new Error(`Unexpected upstream content-type: ${contentType || "unknown"}`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty upstream image body");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_IMAGE_BYTES) {
      await reader.cancel();
      throw new Error("Upstream image exceeded safety size limit");
    }
    chunks.push(value);
  }
  return {
    body: Buffer.concat(chunks),
    contentType,
    fetchedAt: Date.now(),
  };
}

const tileCache = new ImageLruCache(TILE_TTL_MS, MAX_TILE_CACHE);
const satCache = new ImageLruCache(SATELLITE_TTL_MS, MAX_SAT_CACHE);

export async function fetchMapTile(style: string, z: number, x: number, y: number): Promise<CachedImage> {
  const url = resolveTileUrl(style, z, x, y);
  if (!url) throw new Error("Invalid tile coordinates or style");
  return tileCache.getOrFetch(`${style}/${z}/${x}/${y}`, url);
}

export async function fetchGoesImage(sector: string, band: string): Promise<CachedImage> {
  const url = resolveGoesUrl(sector, band);
  if (!url) throw new Error("Invalid GOES sector or band");
  return satCache.getOrFetch(`${sector}/${band.toUpperCase()}`, url);
}
