/**
 * Pure oceanography, geodesy, vertical-datum, label-relaxation, and diff utilities.
 * Zero DOM or host dependencies — unit-testable directly in Node.
 */

export function haversineKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function cardinalDirection(deg) {
  if (!Number.isFinite(deg)) return { code: "—", label: "未知" };
  const dirs = [
    ["N", "北风"],
    ["NE", "东北风"],
    ["E", "东风"],
    ["SE", "东南风"],
    ["S", "南风"],
    ["SW", "西南风"],
    ["W", "西风"],
    ["NW", "西北风"],
  ];
  const norm = ((deg % 360) + 360) % 360;
  const idx = Math.round(norm / 45) % 8;
  return { code: dirs[idx][0], label: dirs[idx][1], deg: Math.round(norm) };
}

export function beaufortScale(windMs) {
  if (!Number.isFinite(windMs)) return { force: 0, label: "无数据", tone: "neutral" };
  const table = [
    [0.3, 0, "0级 无风", "ok"],
    [1.6, 1, "1级 软风", "ok"],
    [3.4, 2, "2级 轻风", "ok"],
    [5.5, 3, "3级 微风", "ok"],
    [8.0, 4, "4级 和风", "ok"],
    [10.8, 5, "5级 清风", "sea"],
    [13.9, 6, "6级 强风", "warn"],
    [17.2, 7, "7级 疾风", "warn"],
    [20.8, 8, "8级 大风", "warn"],
    [24.5, 9, "9级 烈风", "danger"],
    [28.5, 10, "10级 狂风", "danger"],
    [32.7, 11, "11级 暴风", "danger"],
    [Infinity, 12, "12级 飓风", "danger"],
  ];
  for (const [limit, force, label, tone] of table) {
    if (windMs < limit) return { force, label, tone };
  }
  return { force: 12, label: "12级 飓风", tone: "danger" };
}

export function douglasWaveScale(waveM) {
  if (!Number.isFinite(waveM)) return { code: 0, label: "无浪高数据", tone: "neutral" };
  const table = [
    [0.1, 1, "1级 微浪", "ok"],
    [0.5, 2, "2级 轻浪", "ok"],
    [1.25, 3, "3级 小浪", "sea"],
    [2.5, 4, "4级 中浪", "warn"],
    [4.0, 5, "5级 大浪", "warn"],
    [6.0, 6, "6级 巨浪", "danger"],
    [9.0, 7, "7级 狂浪", "danger"],
    [Infinity, 8, "8级 怒涛", "danger"],
  ];
  for (const [limit, code, label, tone] of table) {
    if (waveM <= limit) return { code, label, tone };
  }
  return { code: 8, label: "8级 怒涛", tone: "danger" };
}

/**
 * UNESCO 1981 one-atmosphere seawater density anomaly sigma-t (kg/m^3 - 1000).
 */
export function sigmaT(tempC, salinityPsu) {
  const t = Number(tempC);
  const s = Number(salinityPsu);
  if (!Number.isFinite(t) || !Number.isFinite(s)) return null;
  const rhoW =
    999.842594 +
    6.793952e-2 * t -
    9.09529e-3 * t * t +
    1.001685e-4 * t ** 3 -
    1.120083e-6 * t ** 4 +
    6.536332e-9 * t ** 5;
  const a =
    8.24493e-1 -
    4.0899e-3 * t +
    7.6438e-5 * t * t -
    8.2467e-7 * t ** 3 +
    5.3875e-9 * t ** 4;
  const b = -5.72466e-3 + 1.0227e-4 * t - 1.6546e-6 * t * t;
  const c = 4.8314e-4;
  const rho = rhoW + a * s + b * Math.pow(Math.max(0, s), 1.5) + c * s * s;
  return Number((rho - 1000).toFixed(2));
}

export function analyzeArgoProfile(levels) {
  if (!Array.isArray(levels) || !levels.length) {
    return { mixedLayerDepthM: null, thermoclineDepthM: null, maxGradCPer100m: null, enriched: [] };
  }
  const sorted = levels
    .filter((p) => Number.isFinite(p.depth) && Number.isFinite(p.temp) && Number.isFinite(p.salinity))
    .slice()
    .sort((a, b) => a.depth - b.depth);
  const enriched = sorted.map((p) => ({ ...p, sigmaT: sigmaT(p.temp, p.salinity) }));
  const surfaceT = enriched[0]?.temp ?? null;
  let mixedLayerDepthM = null;
  if (surfaceT !== null) {
    const found = enriched.find((p) => Math.abs(p.temp - surfaceT) >= 0.5 && p.depth >= 10);
    mixedLayerDepthM = found ? found.depth : enriched[enriched.length - 1].depth;
  }
  let thermoclineDepthM = null;
  let maxGrad = 0;
  for (let i = 1; i < enriched.length; i++) {
    const dz = enriched[i].depth - enriched[i - 1].depth;
    if (dz <= 0) continue;
    const grad = Math.abs((enriched[i].temp - enriched[i - 1].temp) / dz) * 100;
    if (grad > maxGrad) {
      maxGrad = grad;
      thermoclineDepthM = Math.round((enriched[i].depth + enriched[i - 1].depth) / 2);
    }
  }
  return {
    mixedLayerDepthM,
    thermoclineDepthM,
    maxGradCPer100m: maxGrad ? Number(maxGrad.toFixed(2)) : null,
    surfaceTemp: enriched[0]?.temp ?? null,
    surfaceSalinity: enriched[0]?.salinity ?? null,
    bottomDepthM: enriched[enriched.length - 1]?.depth ?? null,
    enriched,
  };
}

/**
 * Station-indexed vertical datum tables (meters relative to MLLW = 0.000).
 * Real NOAA MDAPI offsets for Boston 8443970, Galveston 8771450, San Francisco 9414290,
 * and nominal reference table for East China Sea Zhoushan (85 National Elevation).
 */
export const VDATUM_STATIONS = [
  {
    id: "8443970",
    name: "波士顿港 (NOAA 8443970)",
    region: "美国东岸 · MA",
    datums: {
      MHHW: 3.131,
      MHW: 2.893,
      MTL: 1.527,
      MSL: 1.503,
      NAVD88: 1.608,
      MLW: 0.161,
      MLLW: 0.0,
    },
  },
  {
    id: "8771450",
    name: "加尔维斯顿湾 (NOAA 8771450)",
    region: "墨西哥湾 · TX",
    datums: {
      MHHW: 0.562,
      MHW: 0.511,
      NAVD88: 0.378,
      MSL: 0.305,
      MTL: 0.296,
      MLW: 0.081,
      MLLW: 0.0,
    },
  },
  {
    id: "9414290",
    name: "旧金山湾 (NOAA 9414290)",
    region: "美国西岸 · CA",
    datums: {
      MHHW: 1.78,
      MHW: 1.594,
      MTL: 0.97,
      MSL: 0.951,
      NAVD88: 0.933,
      MLW: 0.346,
      MLLW: 0.0,
    },
  },
  {
    id: "DH-301",
    name: "舟山定海验潮站 (东海)",
    region: "东海沿岸 · 浙江",
    datums: {
      MHHW: 3.38,
      MHW: 2.94,
      "85国家高程": 1.82,
      MSL: 1.7,
      MTL: 1.68,
      MLW: 0.42,
      MLLW: 0.0,
    },
  },
];

export function convertVerticalDatum(stationId, valueM, fromDatum, toDatum) {
  const station = VDATUM_STATIONS.find((s) => s.id === stationId) || VDATUM_STATIONS[0];
  const fromOff = station.datums[fromDatum];
  const toOff = station.datums[toDatum];
  if (fromOff === undefined || toOff === undefined || !Number.isFinite(Number(valueM))) {
    return null;
  }
  // Elevation above MLLW = valueM + fromOff; elevation above target = aboveMllw - toOff
  const val = Number(valueM);
  const aboveMllw = val + fromOff;
  const converted = aboveMllw - toOff;
  const shift = fromOff - toOff;
  return {
    station,
    input: Number(val.toFixed(3)),
    fromDatum,
    toDatum,
    converted: Number(converted.toFixed(3)),
    shift: Number(shift.toFixed(3)),
    aboveMllw: Number(aboveMllw.toFixed(3)),
  };
}

/**
 * Greedy vertical label collision relaxation so close datum ticks (e.g. MSL vs MTL vs NAVD88)
 * never overlap in SVG vertical rulers. Returns sorted items with { ...item, labelY }.
 */
export function relaxVerticalLabels(items, minY, maxY, minGap = 16) {
  const sorted = items
    .map((item) => ({ ...item, labelY: Math.max(minY, Math.min(maxY, item.y)) }))
    .sort((a, b) => a.y - b.y);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].labelY - sorted[i - 1].labelY < minGap) {
      sorted[i].labelY = sorted[i - 1].labelY + minGap;
    }
  }
  // Pull back inside maxY if pushed past bottom
  if (sorted.length && sorted[sorted.length - 1].labelY > maxY) {
    sorted[sorted.length - 1].labelY = maxY;
    for (let i = sorted.length - 2; i >= 0; i--) {
      if (sorted[i + 1].labelY - sorted[i].labelY < minGap) {
        sorted[i].labelY = Math.max(minY, sorted[i + 1].labelY - minGap);
      }
    }
  }
  return sorted;
}

/**
 * Simple line-by-line unified diff for HITL config patch previews.
 */
export function computeLineDiff(beforeText, afterText) {
  const before = String(beforeText || "").split(/\r?\n/);
  const after = String(afterText || "").split(/\r?\n/);
  const maxLen = Math.max(before.length, after.length);
  const hunks = [];
  for (let i = 0; i < maxLen; i++) {
    const a = before[i];
    const b = after[i];
    if (a === b) continue;
    if (a !== undefined) hunks.push({ kind: "del", line: i + 1, text: a });
    if (b !== undefined) hunks.push({ kind: "add", line: i + 1, text: b });
  }
  return hunks;
}
