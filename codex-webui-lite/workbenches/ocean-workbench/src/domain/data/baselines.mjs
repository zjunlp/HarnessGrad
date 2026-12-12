/**
 * Honest baseline datasets for all 5 oceanography workspaces.
 * Always explicitly tagged `sourceMode: "baseline"` whenever live NOAA/MCP feeds are offline or unpolled.
 */

export const BASINS = [
  {
    id: "us-east",
    name: "美国东岸 · 北大西洋",
    bounds: { minLon: -77, maxLon: -67, minLat: 36, maxLat: 44.5 },
    coastline: [
      [-76.4, 36.5], [-75.9, 37.2], [-75.4, 38.0], [-74.8, 39.0],
      [-74.1, 40.4], [-73.2, 40.8], [-71.8, 41.2], [-70.6, 41.7],
      [-70.1, 42.1], [-71.0, 42.4], [-70.7, 43.1], [-69.8, 43.8], [-68.2, 44.3],
    ],
  },
  {
    id: "gulf",
    name: "墨西哥湾 · 风暴潮高发区",
    bounds: { minLon: -98, maxLon: -81, minLat: 24, maxLat: 31 },
    coastline: [
      [-97.2, 26.0], [-96.8, 28.0], [-95.0, 29.2], [-93.2, 29.7],
      [-90.2, 29.4], [-89.1, 30.2], [-87.2, 30.3], [-85.2, 29.8],
      [-83.8, 29.6], [-82.7, 28.0], [-81.8, 25.8], [-80.8, 25.1],
    ],
  },
  {
    id: "east-china",
    name: "东海沿岸 · 舟山/长江口",
    bounds: { minLon: 119.5, maxLon: 125.5, minLat: 27.5, maxLat: 32.5 },
    coastline: [
      [120.5, 27.8], [121.1, 28.5], [121.6, 29.2], [121.9, 29.9],
      [121.4, 30.6], [121.8, 31.1], [121.2, 31.8], [120.7, 32.3],
    ],
  },
];

export const BASELINE_STATIONS = [
  { id: "8443970", name: "Boston Harbor", zhName: "波士顿港", network: "tide", basin: "us-east", region: "MA", lat: 42.354, lon: -71.05, datum: "MLLW", minorFloodM: 3.756 },
  { id: "8518750", name: "The Battery, NY", zhName: "纽约炮台公园", network: "tide", basin: "us-east", region: "NY", lat: 40.7, lon: -74.014, datum: "MLLW", minorFloodM: 2.18 },
  { id: "8534720", name: "Atlantic City", zhName: "大西洋城", network: "tide", basin: "us-east", region: "NJ", lat: 39.355, lon: -74.418, datum: "MLLW", minorFloodM: 1.83 },
  { id: "44013", name: "Boston 16 NM East", zhName: "波士顿外海浮标 44013", network: "buoy", basin: "us-east", region: "NDBC", lat: 42.346, lon: -70.651, datum: "—", minorFloodM: null },
  { id: "44025", name: "Long Island 30 NM S", zhName: "长岛近海浮标 44025", network: "buoy", basin: "us-east", region: "NDBC", lat: 40.251, lon: -73.164, datum: "—", minorFloodM: null },
  { id: "8771450", name: "Galveston Pier 21", zhName: "加尔维斯顿 21 号码头", network: "tide", basin: "gulf", region: "TX", lat: 29.31, lon: -94.793, datum: "MLLW", minorFloodM: 1.25 },
  { id: "8729108", name: "Panama City", zhName: "巴拿马城验潮站", network: "tide", basin: "gulf", region: "FL", lat: 30.152, lon: -85.667, datum: "MLLW", minorFloodM: 0.96 },
  { id: "42035", name: "Galveston 22 NM E", zhName: "加尔维斯顿浮标 42035", network: "buoy", basin: "gulf", region: "NDBC", lat: 29.232, lon: -94.413, datum: "—", minorFloodM: null },
  { id: "42039", name: "Pensacola 115 NM SSE", zhName: "墨西哥湾深海浮标 42039", network: "buoy", basin: "gulf", region: "NDBC", lat: 28.787, lon: -86.007, datum: "—", minorFloodM: null },
  { id: "DH-301", name: "Zhoushan Dinghai", zhName: "舟山定海验潮站", network: "tide", basin: "east-china", region: "ZJ", lat: 30.01, lon: 122.11, datum: "85国家高程", minorFloodM: 3.45 },
  { id: "ECS-B04", name: "East China Sea Buoy 04", zhName: "东海舟山外海浮标 B04", network: "buoy", basin: "east-china", region: "ECS", lat: 30.18, lon: 123.02, datum: "—", minorFloodM: null },
];

export function buildBaselineReadings(station, hours = 24) {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const start = now - hours * 3600_000;
  const seed = [...station.id].reduce((acc, ch) => acc + ch.charCodeAt(0), 0);

  if (station.network === "buoy") {
    const stepMs = 30 * 60_000;
    const count = Math.floor((now - start) / stepMs) + 1;
    const wave = [];
    const period = [];
    const wind = [];
    const direction = [];
    const water = [];
    const pressure = [];
    for (let i = 0; i < count; i++) {
      const time = start + i * stepMs;
      const tHr = i * 0.5;
      const phase = (seed % 7) * 0.6;
      const wv = Number((1.35 + 0.55 * Math.sin(tHr / 4.2 + phase) + 0.15 * Math.cos(tHr / 1.7)).toFixed(2));
      const pd = Number((7.2 + 1.4 * Math.sin(tHr / 5.5 + phase)).toFixed(1));
      const wd = Number((8.4 + 3.2 * Math.sin(tHr / 3.8 + phase)).toFixed(1));
      const dir = Math.round((55 + 32 * Math.sin(tHr / 6 + phase) + 360) % 360);
      const wt = Number((station.basin === "gulf" ? 21.8 : station.basin === "east-china" ? 15.2 : 9.6 + 0.3 * Math.sin(tHr / 8)).toFixed(1));
      const pr = Number((1014.2 - 3.6 * Math.sin(tHr / 6.5 + phase)).toFixed(1));
      wave.push({ time, value: Math.max(0.2, wv) });
      period.push({ time, value: Math.max(3, pd) });
      wind.push({ time, value: Math.max(0.5, wd) });
      direction.push({ time, value: dir });
      water.push({ time, value: wt });
      pressure.push({ time, value: pr });
    }
    return {
      station: station.id,
      network: "buoy",
      start,
      now,
      fetchedAt: now,
      cached: false,
      sourceMode: "baseline",
      feeds: {
        wave: { state: "ok", url: "baseline://ndbc", points: wave },
        period: { state: "ok", url: "baseline://ndbc", points: period },
        wind: { state: "ok", url: "baseline://ndbc", points: wind },
        direction: { state: "ok", url: "baseline://ndbc", points: direction },
        water: { state: "ok", url: "baseline://ndbc", points: water },
        pressure: { state: "ok", url: "baseline://ndbc", points: pressure },
      },
    };
  }

  const stepMs = 12 * 60_000;
  const count = Math.floor((now - start) / stepMs) + 1;
  const amp = station.basin === "gulf" ? 0.34 : station.basin === "east-china" ? 1.38 : 1.46;
  const mean = station.basin === "gulf" ? 0.31 : station.basin === "east-china" ? 1.72 : 1.56;
  const phase = (seed % 11) * 0.45;
  const level = [];
  const prediction = [];
  for (let i = 0; i < count; i++) {
    const time = start + i * stepMs;
    const hr = i * 0.2;
    const astro = mean + amp * Math.sin((2 * Math.PI * hr) / 12.42 + phase) + 0.18 * amp * Math.cos((2 * Math.PI * hr) / 23.93);
    const surge = 0.22 * Math.exp(-(((hr - hours * 0.68) / 4.2) ** 2)) + 0.04 * Math.sin(hr * 0.8);
    prediction.push({ time, value: Number(astro.toFixed(3)) });
    level.push({ time, value: Number((astro + surge).toFixed(3)), quality: "p" });
  }
  const tides = [];
  for (let i = 1; i < prediction.length - 1; i++) {
    const prev = prediction[i - 1].value;
    const cur = prediction[i].value;
    const next = prediction[i + 1].value;
    if (cur > prev && cur >= next) tides.push({ time: prediction[i].time, value: cur, kind: "H" });
    else if (cur < prev && cur <= next) tides.push({ time: prediction[i].time, value: cur, kind: "L" });
  }
  return {
    station: station.id,
    network: "tide",
    start,
    now,
    fetchedAt: now,
    cached: false,
    sourceMode: "baseline",
    feeds: {
      level: { state: "ok", url: "baseline://coops", points: level },
      prediction: { state: "ok", url: "baseline://coops", points: prediction },
    },
    tides,
    threshold: station.minorFloodM ? { minor: station.minorFloodM, url: "baseline://mdapi" } : undefined,
  };
}

export const BASELINE_STORMS = [
  {
    id: "AL092026",
    name: "飓风 HELENE-SIM (大西洋-墨西哥湾典型过程)",
    basin: "gulf",
    advisory: "NHC 基线演练 #18",
    stofsSummary: {
      targetStation: "加尔维斯顿 21 号码头 (8771450)",
      peakSurgeM: 1.84,
      rmseM: 0.14,
      biasM: "+0.06",
      floodMarginM: -0.59,
    },
    track: [
      { id: "N1", time: "12-09 00Z", lat: 24.4, lon: -85.4, windKt: 55, pressureHpa: 992, cat: "TS", move: "NW 11kt" },
      { id: "N2", time: "12-09 12Z", lat: 25.6, lon: -87.0, windKt: 72, pressureHpa: 981, cat: "Cat 1", move: "NW 12kt" },
      { id: "N3", time: "12-10 00Z", lat: 26.8, lon: -89.1, windKt: 92, pressureHpa: 966, cat: "Cat 2", move: "WNW 13kt" },
      { id: "N4", time: "12-10 12Z", lat: 27.9, lon: -91.3, windKt: 112, pressureHpa: 949, cat: "Cat 3", move: "NW 14kt" },
      { id: "N5", time: "12-11 00Z", lat: 28.9, lon: -93.4, windKt: 120, pressureHpa: 942, cat: "Cat 4", move: "NNW 15kt" },
      { id: "N6", time: "12-11 12Z", lat: 29.5, lon: -94.6, windKt: 98, pressureHpa: 958, cat: "Cat 3", move: "N 12kt" },
    ],
  },
  {
    id: "WP142026",
    name: "台风 舟山近海北上过程 (东海基线演练)",
    basin: "east-china",
    advisory: "东海风暴潮基线 #12",
    stofsSummary: {
      targetStation: "舟山定海验潮站 (DH-301)",
      peakSurgeM: 1.42,
      rmseM: 0.11,
      biasM: "+0.04",
      floodMarginM: -0.32,
    },
    track: [
      { id: "W1", time: "12-09 06Z", lat: 27.9, lon: 124.7, windKt: 62, pressureHpa: 986, cat: "TS", move: "NW 10kt" },
      { id: "W2", time: "12-09 18Z", lat: 28.6, lon: 123.8, windKt: 78, pressureHpa: 974, cat: "Cat 1", move: "NW 11kt" },
      { id: "W3", time: "12-10 06Z", lat: 29.4, lon: 122.9, windKt: 96, pressureHpa: 960, cat: "Cat 2", move: "NNW 12kt" },
      { id: "W4", time: "12-10 18Z", lat: 30.2, lon: 122.3, windKt: 105, pressureHpa: 954, cat: "Cat 3", move: "N 13kt" },
      { id: "W5", time: "12-11 06Z", lat: 31.3, lon: 122.0, windKt: 76, pressureHpa: 975, cat: "Cat 1", move: "NNE 15kt" },
    ],
  },
];

export const GOES_BANDS = [
  { id: "Band13", name: "Band 13 · 清洁红外 (10.3 μm)", summary: "识别深对流云顶亮温与台风眼墙结构", unit: "°C", peakRange: "-78°C ~ +28°C" },
  { id: "GeoColor", name: "GeoColor · 真彩合成", summary: "日间真彩云系与夜间低云/地表红外融合", unit: "RGB", peakRange: "多光谱" },
  { id: "Band08", name: "Band 08 · 高层水汽 (6.2 μm)", summary: "追踪副热带高压引导气流与干空气卷入", unit: "°C", peakRange: "-62°C ~ -12°C" },
  { id: "Band02", name: "Band 02 · 红光可见光 (0.64 μm)", summary: "0.5 km 高分辨率螺旋雨带与低层中心定位", unit: "Albedo", peakRange: "0 – 100%" },
];

export const BASELINE_ARGO_FLOATS = [
  {
    id: "WMO-4903224",
    name: "Argo #4903224 · 墨西哥湾暖涡",
    basin: "gulf",
    lat: 26.8,
    lon: -89.4,
    cycle: 142,
    dateUtc: "2026-12-10T06:00:00Z",
    levels: [
      { depth: 5, temp: 25.4, salinity: 36.12 },
      { depth: 25, temp: 25.3, salinity: 36.14 },
      { depth: 50, temp: 25.1, salinity: 36.18 },
      { depth: 75, temp: 23.6, salinity: 36.32 },
      { depth: 100, temp: 20.8, salinity: 36.48 },
      { depth: 150, temp: 16.9, salinity: 36.22 },
      { depth: 200, temp: 14.2, salinity: 35.84 },
      { depth: 300, temp: 11.4, salinity: 35.42 },
      { depth: 500, temp: 8.1, salinity: 35.02 },
      { depth: 800, temp: 5.9, salinity: 34.91 },
      { depth: 1200, temp: 4.5, salinity: 34.95 },
      { depth: 1600, temp: 4.1, salinity: 34.97 },
    ],
  },
  {
    id: "WMO-2903418",
    name: "Argo #2903418 · 东海黑潮陆坡",
    basin: "east-china",
    lat: 29.2,
    lon: 124.2,
    cycle: 89,
    dateUtc: "2026-12-10T18:00:00Z",
    levels: [
      { depth: 5, temp: 20.6, salinity: 34.35 },
      { depth: 20, temp: 20.5, salinity: 34.38 },
      { depth: 45, temp: 20.1, salinity: 34.44 },
      { depth: 70, temp: 18.2, salinity: 34.62 },
      { depth: 100, temp: 15.9, salinity: 34.72 },
      { depth: 150, temp: 13.8, salinity: 34.64 },
      { depth: 220, temp: 11.9, salinity: 34.48 },
      { depth: 350, temp: 9.6, salinity: 34.35 },
      { depth: 500, temp: 7.4, salinity: 34.31 },
      { depth: 750, temp: 5.2, salinity: 34.38 },
      { depth: 1000, temp: 4.0, salinity: 34.46 },
    ],
  },
  {
    id: "WMO-4903011",
    name: "Argo #4903011 · 西北大西洋陆架坡折",
    basin: "us-east",
    lat: 39.8,
    lon: -70.4,
    cycle: 214,
    dateUtc: "2026-12-11T00:00:00Z",
    levels: [
      { depth: 5, temp: 14.2, salinity: 34.88 },
      { depth: 30, temp: 14.0, salinity: 34.92 },
      { depth: 60, temp: 13.4, salinity: 35.12 },
      { depth: 100, temp: 11.8, salinity: 35.34 },
      { depth: 160, temp: 10.1, salinity: 35.28 },
      { depth: 250, temp: 8.6, salinity: 35.15 },
      { depth: 400, temp: 6.4, salinity: 35.02 },
      { depth: 700, temp: 4.8, salinity: 34.96 },
      { depth: 1000, temp: 4.1, salinity: 34.95 },
      { depth: 1500, temp: 3.7, salinity: 34.94 },
    ],
  },
];

export const BASELINE_MODEL_CONFIGS = {
  adcirc: `ADCIRC Coastal Storm Surge Benchmark ! RUNDES
EastCoast_Mesh_v2 ! RUNID
0 ! NFOVER
0 ! NABOUT
1 ! NSCREEN
0 ! IHOT
2 ! ICS
0 ! IM
1 ! NOLIBF
2 ! NOLIFA
1 ! NOLICA
1 ! NOLICAT
12.0 ! DT
0.0 ! STATIM
0.0 ! REFTIM
5.0 ! RNDAY
6.0 ! DRAMP
8 ! NWS
`,
  schism: `&CORE
  ipre = 0 ! 0=normal run
  ibc = 0 ! 0=baroclinic
  ibtp = 1 ! transport enabled
  rnday = 7.0 ! total run days
  dt = 120.0 ! time step in seconds
  ihot = 0 ! cold start
/
&OPT
  indvel = 1 ! 0=recommended Shapiro interpolation
  nws = 2 ! 2=sflux atmospheric forcing
  ihydraulics = 0 ! hydraulic structures off
/
`,
};

export const QC_PRESETS = [
  {
    id: "zhoushan-dinghai",
    label: "东海 · 舟山定海验潮站 (典型异常)",
    metadata: {
      fileName: "zhoushan_dinghai_tide_20261210.csv",
      station: "东海 · 舟山定海验潮站 (DH-301)",
      unit: "m",
      datum: "85国家高程",
      gapThresholdSeconds: 600,
    },
    csv: [
      "observed_at,water_level,quality_flag",
      "2026-12-10T00:00:00Z,0.82,V",
      "2026-12-10T00:06:00Z,0.96,V",
      "2026-12-10T00:12:00Z,1.11,V",
      "2026-12-10T00:18:00Z,1.27,V",
      "2026-12-10T00:24:00Z,1.43,V",
      "2026-12-10T00:30:00Z,,M",
      "2026-12-10T00:36:00Z,1.78,V",
      "2026-12-10T00:42:00Z,1.94,V",
      "2026-12-10T00:48:00Z,2.10,V",
      "2026-12-10T00:48:00Z,3.46,S",
      "2026-12-10T00:54:00Z,2.24,V",
      "2026-12-10T01:00:00Z,2.37,V",
      "2026-12-10T01:06:00Z,2.48,V",
      "2026-12-10T01:12:00Z,2.57,V",
      "2026-12-10T01:18:00Z,2.63,V",
      "2026-12-10T01:24:00Z,2.67,V",
      "2026-12-10T01:30:00Z,2.68,V",
      "2026-12-10T01:36:00Z,2.68,S",
      "2026-12-10T01:42:00Z,2.68,S",
      "2026-12-10T01:48:00Z,2.62,V",
      "2026-12-10T02:00:00Z,2.44,V",
      "2026-12-10T02:06:00Z,,M",
      "2026-12-10T02:12:00Z,2.17,V",
      "2026-12-10T02:24:00Z,1.89,V",
      "2026-12-10T02:18:00Z,2.03,V",
      "2026-12-10T02:30:00Z,1.72,V",
      "2026-12-10T02:36:00Z,1.56,V",
      "2026-12-10T02:42:00Z,1.41,V",
      "2026-12-10T02:48:00Z,1.26,V",
      "2026-12-10T02:54:00Z,1.13,V",
      "2026-12-10T03:00:00Z,1.02,S",
      "2026-12-10T03:06:00Z,0.92,V",
      "2026-12-10T03:12:00Z,0.85,V",
      "2026-12-10T03:18:00Z,0.80,V",
      "2026-12-10T03:24:00Z,0.78,V",
      "2026-12-10T03:30:00Z,0.79,V",
      "2026-12-10T03:36:00Z,0.83,V",
      "2026-12-10T03:42:00Z,0.90,V",
      "2026-12-10T03:48:00Z,0.98,V",
    ].join("\n"),
  },
  {
    id: "boston-8443970",
    label: "NOAA 8443970 · 波士顿港潮位",
    metadata: {
      fileName: "noaa_8443970_boston_mllw.csv",
      station: "NOAA 8443970 · Boston Harbor",
      unit: "m",
      datum: "MLLW",
      gapThresholdSeconds: 600,
    },
    csv: [
      "timestamp,water_level_m,qc_flag",
      "2026-12-10T06:00:00Z,0.42,v",
      "2026-12-10T06:06:00Z,0.54,v",
      "2026-12-10T06:12:00Z,0.68,v",
      "2026-12-10T06:18:00Z,0.83,v",
      "2026-12-10T06:24:00Z,0.99,v",
      "2026-12-10T06:30:00Z,1.17,v",
      "2026-12-10T06:36:00Z,1.36,p",
      "2026-12-10T06:42:00Z,1.56,p",
      "2026-12-10T06:48:00Z,1.76,p",
      "2026-12-10T06:54:00Z,1.95,p",
      "2026-12-10T07:00:00Z,2.14,p",
      "2026-12-10T07:06:00Z,2.31,p",
      "2026-12-10T07:12:00Z,2.47,p",
      "2026-12-10T07:18:00Z,2.61,p",
      "2026-12-10T07:24:00Z,2.72,p",
      "2026-12-10T07:30:00Z,2.81,p",
      "2026-12-10T07:36:00Z,2.86,p",
      "2026-12-10T07:42:00Z,2.89,p",
      "2026-12-10T07:48:00Z,2.88,p",
      "2026-12-10T07:54:00Z,2.84,p",
    ].join("\n"),
  },
];
