import {
  Activity,
  ArrowDownToLine,
  ArrowUpRight,
  ChartNoAxesCombined,
  Compass,
  Database,
  MapPin,
  RefreshCw,
  Sparkles,
  Waves,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  CoastalCatalog,
  CoastalReadings,
  Network,
  Sample,
  SeriesKey,
  Station,
} from "./data-types";
import { bindOcean, getObservations, type AgentResult } from "./host";
import CoastalChart, { type Plot } from "./CoastalChart";
import CoastalMap from "./CoastalMap";
import { MarineWindCompass, TideStageGauge } from "./OceanInstruments";
import StationSearch from "./StationSearch";
import {
  coastalCsv,
  coastalDraft,
  coastalQuickDraft,
  displayValue,
  metrics,
  nearbyStations,
  residual,
  utcShort,
  within,
  type TimeWindow,
} from "./model";
import "./coastal.css";

const HOUR = 3_600_000;
const coastalRanges = [24, 72, 168] as const;
const FEATURED_IDS: Record<Network, string[]> = {
  tide: ["8443970", "9414290", "8518750", "8724580", "1612340"],
  buoy: ["44013", "46026", "41009", "46042", "42040"],
};

const getField = (value: unknown, key: string) =>
  value && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

function downloadFile(name: string, value: string, type: string) {
  const url = URL.createObjectURL(new Blob([value], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function useData<T>(url: string, revision: number, allowRefresh = false) {
  const [value, setValue] = useState<{ url: string; data?: T; error?: boolean }>();
  const [pending, setPending] = useState(false);
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (!url) return;
    const cancel = new AbortController();
    setPending(true);
    const refreshed = allowRefresh && revision !== lastRevision.current;
    lastRevision.current = revision;
    void getObservations<T>(refreshed ? `${url}&refresh=1` : url, cancel.signal)
      .then((data) => {
        if (!cancel.signal.aborted) setValue({ url, data });
      })
      .catch(() => {
        if (!cancel.signal.aborted)
          setValue((previous) => ({
            url,
            error: true,
            data: previous?.url === url ? previous.data : undefined,
          }));
      })
      .finally(() => {
        if (!cancel.signal.aborted) setPending(false);
      });
    return () => cancel.abort();
  }, [url, revision, allowRefresh]);
  const current = value?.url === url ? value : undefined;
  return {
    data: current?.data,
    error: current?.error,
    loading: Boolean(url && (!current || pending)),
  };
}

const tideKeys = ["level", "prediction"] as const;
const weatherKeys = ["wind", "water", "air", "pressure"] as const;
const buoyKeys = ["wave", "period", "wind", "water", "air", "pressure"] as const;

function Status({ children, action }: { children: ReactNode; action?: () => void }) {
  return (
    <div className="coastal-status" role="status">
      <span>{children}</span>
      {action && (
        <button type="button" onClick={action}>
          重试
        </button>
      )}
    </div>
  );
}

function MetricCard({
  label,
  tone,
  children,
  foot,
}: {
  label: string;
  tone?: "accent" | "surge" | "setdown";
  children: ReactNode;
  foot?: ReactNode;
}) {
  return (
    <div className="coastal-metric" data-tone={tone}>
      <span>{label}</span>
      <strong>{children}</strong>
      {foot && <small>{foot}</small>}
    </div>
  );
}

function MetricValue({ type, point }: { type: SeriesKey; point: Sample | undefined }) {
  if (!point) return <>—</>;
  return (
    <>
      {point.value.toFixed(metrics[type].digits)} <small>{metrics[type].unit}</small>
    </>
  );
}

function timeLabel(sample: Sample | undefined, now: number, verified = false) {
  if (!sample) return "暂无读数";
  const age = now - sample.time;
  return `${utcShort(sample.time)} UTC${verified ? (sample.quality === "p" ? " · 初步" : sample.quality === "v" ? " · 已核验" : "") : ""}${age > 2 * HOUR ? " · 数据滞后" : ""}`;
}

function ObservationSummary({ data, weather }: { data: CoastalReadings; weather: boolean }) {
  const latest = (key: SeriesKey) => data.feeds[key]?.points.at(-1);
  if (data.network === "buoy" || weather) {
    const display: SeriesKey[] =
      data.network === "buoy"
        ? ["wave", "period", "wind", "water"]
        : ["wind", "water", "air", "pressure"];
    const wind = latest("wind");
    const direction = latest("direction");
    const recentWind = wind && direction?.time === wind.time ? direction.value : undefined;
    return (
      <div className="coastal-metrics">
        {display
          .filter((key) => data.feeds[key]?.state === "ok")
          .map((key, index) => (
            <MetricCard
              label={metrics[key].label}
              tone={index === 0 ? "accent" : undefined}
              foot={
                key === "wind" && recentWind !== undefined
                  ? `${timeLabel(wind, data.now)} · 来向 ${Math.round(recentWind)}°T`
                  : timeLabel(latest(key), data.now)
              }
              key={key}
            >
              <MetricValue type={key} point={latest(key)} />
            </MetricCard>
          ))}
      </div>
    );
  }
  const high = data.tides?.find((event) => event.kind === "H" && event.time >= data.now);
  const low = data.tides?.find((event) => event.kind === "L" && event.time >= data.now);
  const observed = latest("level");
  const paired = residual(data.feeds.level, data.feeds.prediction).at(-1);
  const currentResidual = paired?.time === observed?.time ? paired : undefined;
  const residualTone =
    currentResidual && currentResidual.value >= 0.15
      ? "surge"
      : currentResidual && currentResidual.value <= -0.15
        ? "setdown"
        : undefined;

  return (
    <div className="coastal-metrics">
      <MetricCard label="最新实测" tone="accent" foot={timeLabel(observed, data.now, true)}>
        <MetricValue type="level" point={observed} />
      </MetricCard>
      <MetricCard
        label="实测减预报"
        tone={residualTone}
        foot={currentResidual ? "与同一时刻天文潮相比" : "暂无同一时刻的实测与预报"}
      >
        {currentResidual ? (
          <>
            {currentResidual.value >= 0 ? "+" : ""}
            {currentResidual.value.toFixed(2)} <small>m</small>
          </>
        ) : (
          "—"
        )}
      </MetricCard>
      <MetricCard label="下一次高潮" foot={high ? `${utcShort(high.time)} UTC · 预报` : "暂无预报"}>
        <MetricValue type="prediction" point={high} />
      </MetricCard>
      <MetricCard label="下一次低潮" foot={low ? `${utcShort(low.time)} UTC · 预报` : "暂无预报"}>
        <MetricValue type="prediction" point={low} />
      </MetricCard>
    </div>
  );
}

type ChartSnapshot = { window: TimeWindow; metric?: SeriesKey; samples: Sample[]; count: number; unit?: string };
function Readings({
  snapshot,
  data,
  weather,
  station,
  disabled,
  insertDraft,
}: {
  snapshot: { current: ChartSnapshot | undefined };
  data: CoastalReadings;
  weather: boolean;
  station: Station;
  disabled: boolean;
  insertDraft: (text: string) => Promise<boolean>;
}) {
  const tide = data.network === "tide" && !weather;
  const [metric, setMetric] = useState<SeriesKey>(
    tide ? "level" : data.network === "buoy" ? "wave" : "wind",
  );
  const [threshold, setThreshold] = useState(false);
  const [brush, setBrush] = useState<TimeWindow | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const available: SeriesKey[] = (
    tide ? tideKeys : data.network === "buoy" ? buoyKeys : weatherKeys
  ).filter((key) => data.feeds[key]?.points.length);
  const difference = useMemo(
    () => residual(data.feeds.level, data.feeds.prediction),
    [data.feeds.level, data.feeds.prediction],
  );
  const chartMetric = tide ? metric : available.includes(metric) ? metric : available[0];
  let plots: Plot[] = [];
  if (tide && chartMetric === "residual") plots = [{ key: "residual", points: difference }];
  else if (tide) {
    plots = tideKeys.flatMap((key) => {
      const points = data.feeds[key]?.points;
      return points?.length
        ? [{ key, points, ...(key === "prediction" && { style: "secondary" as const }) }]
        : [];
    });
  } else if (chartMetric) {
    plots = [{ key: chartMetric, points: data.feeds[chartMetric]?.points || [] }];
    if (chartMetric === "wind" && data.feeds.gust?.points.length)
      plots.push({ key: "gust", points: data.feeds.gust.points, style: "secondary" });
  }
  const outlook = tide && chartMetric === "level" && Boolean(data.feeds.prediction?.points.length);
  const end = outlook ? data.now + 12 * HOUR : data.now;
  const period: TimeWindow = [data.start, end];
  const selection = brush || period;
  const primary = plots[0];
  const selectedPoints = primary ? within(primary.points, selection) : [];
  useEffect(() => {
    snapshot.current = { window: selection, metric: primary?.key, samples: selectedPoints.slice(-96),
      count: selectedPoints.length, unit: primary && metrics[primary.key].unit };
    return () => { snapshot.current = undefined; };
  });
  const selectedValues = selectedPoints.map(({ value }) => value);
  const keys: SeriesKey[] = plots.map(({ key }) => key);
  const hasRows = plots.some(({ points }) => within(points, selection).length > 0);
  const stationUrl =
    data.network === "tide"
      ? `https://tidesandcurrents.noaa.gov/stationhome.html?id=${station.id}`
      : `https://www.ndbc.noaa.gov/station_page.php?station=${station.id.toLowerCase()}`;
  const missing = (tide ? tideKeys : data.network === "buoy" ? buoyKeys : weatherKeys).filter(
    (key) => data.feeds[key]?.state === "empty",
  );
  const failed = (tide ? tideKeys : data.network === "buoy" ? buoyKeys : weatherKeys).filter(
    (key) => data.feeds[key]?.state === "unavailable",
  );

  const sendDraft = async (text: string, label = "已填入对话输入框") => {
    if (await insertDraft(text)) setDraftNote(label);
  };

  return (
    <>
      <ObservationSummary data={data} weather={weather} />
      {tide ? <TideStageGauge data={data} /> : <MarineWindCompass data={data} />}

      <section className="coastal-analysis" aria-label="观测曲线">
        <div className="coastal-analysis-header">
          <div>
            <h3>
              {tide
                ? chartMetric === "residual"
                  ? "潮位差（风暴增减水）"
                  : "潮位走势"
                : chartMetric
                  ? metrics[chartMetric].label
                  : "观测走势"}
            </h3>
            <span>
              {tide
                ? chartMetric === "residual"
                  ? "同一时刻实测潮位 − 天文潮预报 · 橙色为增水，蓝色为减水"
                  : `米 · MLLW${outlook ? " · 含未来 12 小时天文潮预报" : ""}`
                : chartMetric
                  ? `单位 ${metrics[chartMetric].unit}`
                  : "暂无数据"}
            </span>
          </div>
          {tide ? (
            difference.length > 0 && (
              <div className="coastal-segments" aria-label="潮位曲线类型">
                <button
                  type="button"
                  aria-pressed={metric !== "residual"}
                  onClick={() => {
                    setMetric("level");
                    setBrush(null);
                  }}
                >
                  潮位
                </button>
                <button
                  type="button"
                  aria-pressed={metric === "residual"}
                  onClick={() => {
                    setMetric("residual");
                    setBrush(null);
                  }}
                >
                  潮位差
                </button>
              </div>
            )
          ) : available.length > 1 ? (
            <select
              className="coastal-metric-select"
              aria-label="曲线指标"
              value={chartMetric}
              onChange={(event) => {
                setMetric(event.target.value as SeriesKey);
                setBrush(null);
              }}
            >
              {available.map((key) => (
                <option key={key} value={key}>
                  {metrics[key].label}
                </option>
              ))}
            </select>
          ) : null}
        </div>
        {primary ? (
          <>
            <div className="coastal-legend">
              {plots.map(({ key, style }) => (
                <span key={key} data-series={key === "residual" ? "residual" : style || "primary"}>
                  <i />
                  {metrics[key].label}
                </span>
              ))}
              {data.threshold && tide && chartMetric === "level" && (
                <label className="coastal-threshold-toggle">
                  <input
                    type="checkbox"
                    checked={threshold}
                    onChange={(event) => setThreshold(event.target.checked)}
                  />{" "}
                  NOAA 轻度淹水阈值（{data.threshold.minor.toFixed(2)} m）
                </label>
              )}
            </div>
            <CoastalChart
              key={chartMetric}
              plots={plots}
              window={period}
              brush={brush}
              onBrush={(value) => {
                setBrush(value);
                setDraftNote("");
              }}
              threshold={
                threshold && tide && chartMetric === "level" ? data.threshold?.minor : undefined
              }
              tides={tide ? data.tides : undefined}
              now={data.now}
              maxGap={tide ? 18 * 60_000 : data.network === "buoy" ? 2 * HOUR : 3 * HOUR}
            />
            {brush && (
              <div className="coastal-brush" role="status">
                <span>
                  <b>
                    {utcShort(brush[0])} – {utcShort(brush[1])} UTC
                  </b>
                  {selectedValues.length > 0 && primary
                    ? ` · ${selectedValues.length} 点 · ${displayValue(primary.key, Math.min(...selectedValues))} 至 ${displayValue(primary.key, Math.max(...selectedValues))}`
                    : " · 当前序列无观测点"}
                </span>
                <button type="button" onClick={() => setBrush(null)}>
                  清除选择
                </button>
              </div>
            )}
          </>
        ) : (
          <Status>这个时段没有可画出的读数。可以切换时间范围或查看其他站点。</Status>
        )}
      </section>

      <div className="coastal-quick-asks" aria-label="海洋专项提问">
        <span className="coastal-quick-label">
          <Sparkles size={12} aria-hidden="true" />
          快捷分析
        </span>
        {tide ? (
          <>
            <button
              type="button"
              disabled={disabled || !hasRows}
              onClick={() =>
                void sendDraft(
                  coastalQuickDraft(data, station, keys, selection, "anomaly"),
                  "已填入潮位差诊断草稿",
                )
              }
            >
              潮位差诊断
            </button>
            {data.threshold && (
              <button
                type="button"
                disabled={disabled || !hasRows}
                onClick={() =>
                  void sendDraft(
                    coastalQuickDraft(data, station, keys, selection, "flood"),
                    "已填入淹水风险评估草稿",
                  )
                }
              >
                淹水风险评估
              </button>
            )}
          </>
        ) : (
          <button
            type="button"
            disabled={disabled || !hasRows}
            onClick={() =>
              void sendDraft(
                coastalQuickDraft(data, station, keys, selection, "seastate"),
                "已填入海况解读草稿",
              )
            }
          >
            风浪与海况解读
          </button>
        )}
      </div>

      <div className="coastal-actions">
        <details className="coastal-evidence">
          <summary>
            <Database size={14} aria-hidden="true" />
            数据与来源
          </summary>
          <div>
            <p>
              {data.cached ? "缓存获取于" : "实时获取于"} {utcShort(data.fetchedAt)} UTC
            </p>
            {tide && (
              <p>
                MLLW
                为该站平均较低低潮面。初步数据可能修订。潮位差仅采用时间严格一致的实测与预报配对。
              </p>
            )}
            {missing.length > 0 && (
              <p>该时段无数据 · {missing.map((key) => metrics[key].label).join("、")}</p>
            )}
            {failed.length > 0 && (
              <p>来源暂时不可用 · {failed.map((key) => metrics[key].label).join("、")}</p>
            )}
            <a href={stationUrl} target="_blank" rel="noreferrer">
              NOAA 站点原页 <ArrowUpRight size={13} />
            </a>
            {data.network === "buoy" && data.feeds.wave?.url && (
              <a href={data.feeds.wave.url} target="_blank" rel="noreferrer">
                NDBC 原始文本 <ArrowUpRight size={13} />
              </a>
            )}
            {data.network === "tide" &&
              Object.entries(data.feeds).map(([key, feed]) => (
                <a key={key} href={feed.url} target="_blank" rel="noreferrer">
                  {metrics[key as SeriesKey].label}原始数据 <ArrowUpRight size={13} />
                </a>
              ))}
            {data.tideSource && (
              <a href={data.tideSource} target="_blank" rel="noreferrer">
                高潮与低潮原始数据 <ArrowUpRight size={13} />
              </a>
            )}
            {data.threshold && (
              <a href={data.threshold.url} target="_blank" rel="noreferrer">
                轻度淹水阈值 {data.threshold.minor.toFixed(2)} m MLLW <ArrowUpRight size={13} />
              </a>
            )}
          </div>
        </details>
        <button
          className="coastal-export"
          type="button"
          disabled={!hasRows}
          onClick={() =>
            downloadFile(
              `noaa-${station.id}-${chartMetric}.csv`,
              coastalCsv(data, keys, selection),
              "text/csv;charset=utf-8",
            )
          }
        >
          <ArrowDownToLine size={15} /> CSV
        </button>
        <button
          className="coastal-ask"
          type="button"
          disabled={disabled || !hasRows}
          onClick={() => void sendDraft(coastalDraft(data, station, keys, selection))}
        >
          <ArrowUpRight size={15} />问 Agent
        </button>
      </div>
      {draftNote && (
        <p className="coastal-draft-status" role="status">
          {draftNote}
        </p>
      )}
    </>
  );
}

export default function CoastalWorkbench({
  item,
  insertDraft,
  disabled,
}: {
  item?: AgentResult;
  insertDraft: (text: string) => Promise<boolean>;
  disabled: boolean;
}) {
  const [network, setNetwork] = useState<Network>("tide");
  const [selection, setSelection] = useState<Partial<Record<Network, Station>>>({});
  const selected = selection[network];
  const [hours, setHours] = useState<number>(24);
  const [weather, setWeather] = useState(false);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [readingRevision, setReadingRevision] = useState(0);
  const handledItem = useRef<string | undefined>(undefined);
  const tideCatalog = useData<CoastalCatalog>(
    network === "tide" || selected ? "stations?network=tide" : "",
    catalogRevision,
  );
  const buoyCatalog = useData<CoastalCatalog>(
    network === "buoy" || selected ? "stations?network=buoy" : "",
    catalogRevision,
  );
  const catalog = network === "tide" ? tideCatalog : buoyCatalog;
  const otherCatalog = network === "tide" ? buoyCatalog : tideCatalog;
  const stations = catalog.data?.stations ?? [];
  const nearby = nearbyStations(selected, stations, 80).slice(0, 3);
  const crossing = nearbyStations(selected, otherCatalog.data?.stations || [], 150)[0];
  const featured = useMemo(() => {
    const byId = new Map(stations.map((station) => [station.id, station]));
    const matched = FEATURED_IDS[network]
      .map((id) => byId.get(id))
      .filter((entry): entry is Station => Boolean(entry));
    return matched.length ? matched : stations.slice(0, 4);
  }, [network, stations]);

  const dataUrl = selected
    ? `readings?${new URLSearchParams({
        network,
        station: selected.id,
        hours: String(hours),
        product: weather ? "weather" : "main",
      })}`
    : "";
  const readings = useData<CoastalReadings>(dataUrl, readingRevision, true);
  const snapshot = useRef<ChartSnapshot | undefined>(undefined);
  const refreshCatalog = () => setCatalogRevision((value) => value + 1);
  const refreshReadings = () => setReadingRevision((value) => value + 1);
  const choose = (station: Station | undefined, target = network) => {
    setSelection((previous) => ({ ...previous, [target]: station }));
    setNetwork(target);
    setWeather(false);
  };

  useEffect(() => bindOcean((tool, args) => {
    if (tool === "ocean_inspect") {
      const query = String(args.query ?? "").trim().toLowerCase();
      return { network, hours, weather, selected, catalogLoading: catalog.loading, catalogError: !!catalog.error,
        stations: stations.filter(s => (s.id + " " + s.name).toLowerCase().includes(query)).slice(0, 20),
        loading: readings.loading, unavailable: !!readings.error, cached: readings.data?.cached,
        fetchedAt: readings.data?.fetchedAt, chart: readings.data && snapshot.current };
    }
    if (tool !== "ocean_view") throw new Error("未知观测操作");
    const station = stations.find(s => s.id === args.stationId);
    if (!station) throw new Error("当前网络中没有此站点，请先查询目录");
    if (args.hours !== undefined) {
      if (!coastalRanges.some(range => range === args.hours)) throw new Error("无效时间范围");
      setHours(args.hours);
    }
    choose(station);
    return { requested: station.id, hours: args.hours ?? hours, network };
  }));

  useEffect(() => {
    if (!item || handledItem.current === item.id || network !== "tide" || !catalog.data) return;
    handledItem.current = item.id;
    const payload = item.data;
    const direct = getField(payload, "stationId");
    const candidate = getField(payload, "stations");
    const id =
      typeof direct === "string"
        ? direct
        : Array.isArray(candidate) && candidate.length === 1
          ? (getField(candidate[0], "stationId") ?? getField(candidate[0], "id"))
          : undefined;
    const station = catalog.data.stations.find((entry) => entry.id === id);
    if (station) {
      setSelection((previous) => ({ ...previous, tide: station }));
      setWeather(false);
    }
  }, [catalog.data, item, network]);

  return (
    <div className="coastal-workspace">
      <div className="coastal-toolbar">
        <div className="coastal-network coastal-segments" aria-label="观测网络">
          <button
            type="button"
            aria-pressed={network === "tide"}
            onClick={() => {
              if (network !== "tide") {
                setNetwork("tide");
                setWeather(false);
              }
            }}
          >
            <Activity size={15} />
            潮位站
          </button>
          <button
            type="button"
            aria-pressed={network === "buoy"}
            onClick={() => {
              if (network !== "buoy") {
                setNetwork("buoy");
                setWeather(false);
              }
            }}
          >
            <Waves size={15} />
            浮标
          </button>
        </div>
        <StationSearch
          key={network}
          stations={stations}
          selected={selected}
          onSelect={choose}
          onClear={() => choose(undefined)}
        />
      </div>

      <div className="coastal-map-group">
        <div className="coastal-map-shell">
          <CoastalMap
            key={network}
            stations={stations}
            selected={selected}
            crossing={crossing}
            network={network}
            onSelect={choose}
          />
          <div className="coastal-map-meta">
            <span>
              <i data-network={network} />
              {network === "tide" ? "NOAA CO-OPS · 沿岸潮位网" : "NOAA NDBC · 海上浮标网"}
            </span>
            <span className="coastal-map-count">
              {catalog.data
                ? `${stations.length} 站点在线`
                : catalog.error
                  ? "目录暂不可用"
                  : "正在同步目录…"}
            </span>
          </div>
        </div>
        {catalog.error && (
          <Status action={refreshCatalog}>
            {catalog.data
              ? "站点目录更新失败，正在显示上次取得的目录。"
              : "暂时无法加载 NOAA 站点。"}
          </Status>
        )}
        {selected && (nearby.length > 0 || crossing) && (
          <div className="coastal-nearby">
            {crossing && (
              <button
                className="coastal-crossing"
                type="button"
                onClick={() => choose(crossing.station, network === "tide" ? "buoy" : "tide")}
              >
                {network === "tide" ? <Waves size={15} /> : <Activity size={15} />}
                <span>
                  {network === "tide" ? "联动附近浮标" : "联动附近潮位站"}{" "}
                  <small>
                    {crossing.station.id} · {Math.round(crossing.km)} km
                  </small>
                </span>
                <ArrowUpRight size={14} />
              </button>
            )}
            {nearby.length > 0 && (
              <details>
                <summary>附近{network === "tide" ? "潮位站" : "浮标"}</summary>
                <ul>
                  {nearby.map(({ station, km }) => (
                    <li key={station.id}>
                      <button type="button" onClick={() => choose(station)}>
                        <span>{station.name}</span>
                        <small>{Math.round(km)} km</small>
                      </button>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
      </div>

      {!selected ? (
        <div className="coastal-empty">
          <div className="coastal-empty-head">
            <span className="coastal-empty-emblem">
              <Compass size={22} />
            </span>
            <div>
              <h3>选择一个{network === "tide" ? "近岸潮位站" : "海上气象浮标"}</h3>
              <p>
                {network === "tide"
                  ? "点击海图标点、滚轮缩放或搜索站名，查看六分钟实测潮位、天文潮差与轻度淹水余量。"
                  : "点击海图菱形浮标或搜索编号，查看实时有效浪高、主导波周期、风向罗盘与表层水温。"}
              </p>
            </div>
          </div>
          {featured.length > 0 && (
            <div className="coastal-featured" aria-label="代表观测站">
              <span>快速直达</span>
              <div>
                {featured.map((station) => (
                  <button key={station.id} type="button" onClick={() => choose(station)}>
                    <MapPin size={12} aria-hidden="true" />
                    <b>{station.name}</b>
                    <small>{station.region || station.id}</small>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <section className="coastal-station" aria-label={selected.name}>
          <div className="coastal-station-header">
            <div>
              <div className="coastal-station-title-row">
                <h3>{selected.name}</h3>
                {readings.data && (
                  <span
                    className="coastal-source-badge"
                    data-mode={readings.data.cached ? "cached" : "live"}
                  >
                    <i />
                    {readings.data.cached ? "NOAA 缓存" : "NOAA 实时"}
                  </span>
                )}
              </div>
              <p>
                <MapPin size={12.5} />
                {[
                  selected.region,
                  selected.id,
                  `${coordinate(selected.lat, "N", "S")} ${coordinate(selected.lon, "E", "W")}`,
                  network === "tide" && !weather ? "MLLW" : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
            <div className="coastal-station-tools">
              <div className="coastal-segments" aria-label="时间范围">
                {coastalRanges.map((range, index) => (
                  <button
                    type="button"
                    key={range}
                    aria-pressed={hours === range}
                    onClick={() => setHours(range)}
                  >
                    {["24 小时", "3 天", "7 天"][index]}
                  </button>
                ))}
              </div>
              <button
                className={`coastal-refresh${readings.loading ? " is-spinning" : ""}`}
                type="button"
                aria-label="刷新 NOAA 数据"
                title="刷新 NOAA 数据"
                disabled={readings.loading}
                onClick={refreshReadings}
              >
                <RefreshCw size={15} />
              </button>
            </div>
          </div>
          {network === "tide" && (
            <nav className="coastal-tabs" aria-label="站点数据">
              <button type="button" aria-pressed={!weather} onClick={() => setWeather(false)}>
                <ChartNoAxesCombined size={15} /> 潮位与增水
              </button>
              <button type="button" aria-pressed={weather} onClick={() => setWeather(true)}>
                <Compass size={15} /> 水温与风场
              </button>
            </nav>
          )}
          {readings.error && (
            <Status action={refreshReadings}>
              {readings.data ? "刷新暂时失败，正在显示上次读数。" : "暂时无法从 NOAA 取得观测。"}
            </Status>
          )}
          {readings.data &&
            readings.data.cached &&
            Date.now() - readings.data.fetchedAt > 5 * 60_000 &&
            !readings.error && (
              <Status>
                NOAA 更新暂有延迟。缓存获取于 {utcShort(readings.data.fetchedAt)} UTC。
              </Status>
            )}
          {readings.data ? (
            <Readings
              key={dataUrl}
              snapshot={snapshot}
              data={readings.data}
              station={selected}
              weather={weather}
              disabled={disabled}
              insertDraft={insertDraft}
            />
          ) : readings.loading && !readings.error ? (
            <div className="coastal-loading" role="status">
              <i />
              正在获取{weather ? "本站传感器读数" : " NOAA 海洋观测"}…
            </div>
          ) : null}
        </section>
      )}
    </div>
  );
}

const coordinate = (value: number, positive: string, negative: string) =>
  `${Math.abs(value).toFixed(3)}°${value >= 0 ? positive : negative}`;
