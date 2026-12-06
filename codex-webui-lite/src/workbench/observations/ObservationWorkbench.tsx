import { useMemo, useState } from "react";
import { ChartNoAxesCombined, Download, MessageSquarePlus } from "lucide-react";
import { downloadFile, type ToolItem } from "../result";
import { StationMap } from "./StationMap";
import { WaterLevelChart } from "./WaterLevelChart";
import {
  filterObservations,
  formatUtc,
  observationsCsv,
  readObservations,
  selectionPrompt,
  type Observation,
  type TimeRange,
} from "./model";

function rowKey(row: Observation) {
  return JSON.stringify([row.stationId, row.time, row.datum]);
}

export default function ObservationWorkbench({
  title,
  item,
  insertDraft,
  disabled,
  demo,
}: {
  title: string;
  item: ToolItem;
  insertDraft: (text: string) => boolean;
  disabled: boolean;
  demo: boolean;
}) {
  const data = useMemo(
    () => readObservations(item.workbenchResult.data),
    [item.workbenchResult.data],
  );
  const [selection, setSelection] = useState<string[] | null>(null);
  const [window, setWindow] = useState<TimeRange | null>(null);
  const [focused, setFocused] = useState<string | null>(null);

  if (!data?.records.length)
    return (
      <div className="domain-empty">
        <h3>{title}</h3>
        <p>
          No valid water-level observations in this result. The viewer expects station IDs and
          timestamps with a timezone.
        </p>
      </div>
    );

  const { stations, records, source } = data;
  const matching = selection?.filter((id) => stations.some((station) => station.id === id));
  const selected =
    matching && (matching.length || !selection?.length) ? matching : [records[0].stationId];
  const domain: TimeRange = [records[0].time, records[records.length - 1].time];
  const range: TimeRange =
    window && window[1] >= domain[0] && window[0] <= domain[1]
      ? [Math.max(window[0], domain[0]), Math.min(window[1], domain[1])]
      : domain;
  const activeStations = stations.filter(({ id }) => selected.includes(id));
  const allForStations = filterObservations(records, selected, domain);
  const filtered = filterObservations(records, selected, range);
  const missing = filtered.filter(({ waterLevelM }) => waterLevelM === null).length;
  const datums = [...new Set(filtered.map(({ datum }) => datum))];
  const evidence = filtered.find((row) => rowKey(row) === focused);
  const pick = (id: string, extend = false) => {
    setSelection(
      extend
        ? selected.includes(id)
          ? selected.filter((value) => value !== id)
          : [...selected, id]
        : [id],
    );
    setFocused(null);
  };
  const changeRange = (next: TimeRange | null) => {
    setWindow(next);
    setFocused(null);
  };

  return (
    <section className="observation-workbench">
      <header className="domain-heading">
        <div className="domain-heading-icon">
          <ChartNoAxesCombined />
        </div>
        <div>
          <h3>{title}</h3>
          <p>
            {demo ? "Simulated readings" : item.command}
            {source ? ` · ${source}` : ""}
          </p>
        </div>
      </header>
      <div className="domain-metrics" aria-label="Selection summary">
        <div>
          <span>Stations selected</span>
          <strong>
            {selected.length} <small>/ {stations.length}</small>
          </strong>
        </div>
        <div>
          <span>Readings in range</span>
          <strong>{filtered.length}</strong>
        </div>
        <div>
          <span>Missing readings</span>
          <strong data-tone={missing ? "warning" : undefined}>{missing}</strong>
        </div>
      </div>
      <div className="observation-panels">
        <StationMap stations={stations} selected={selected} pick={pick} pickArea={setSelection} />
        <WaterLevelChart
          stations={activeStations}
          records={allForStations}
          domain={domain}
          range={range}
          changeRange={changeRange}
        />
      </div>
      <section className="domain-card observation-evidence">
        <div className="domain-panel-heading">
          <div>
            <h3>Source records</h3>
            <small>
              {formatUtc(range[0])} — {formatUtc(range[1])} UTC
            </small>
          </div>
          <div className="domain-toolbar">
            <button
              className="domain-secondary"
              disabled={!filtered.length}
              onClick={() =>
                downloadFile(
                  "selected-observations.csv",
                  observationsCsv(filtered, source || item.command, item.id),
                  "text/csv;charset=utf-8",
                )
              }
            >
              <Download /> <span>CSV</span>
            </button>
            <button
              className="domain-primary"
              disabled={disabled || !filtered.length}
              onClick={() => insertDraft(selectionPrompt(item, selected, range, filtered))}
            >
              <MessageSquarePlus /> <span>Draft analysis</span>
            </button>
          </div>
        </div>
        {datums.length > 1 && (
          <p className="domain-panel-note domain-warning">
            This range includes multiple vertical datums. Check the datum before comparing levels.
          </p>
        )}
        {filtered.length ? (
          <div
            className="workbench-table-scroll"
            tabIndex={0}
            aria-label="Selected observation records"
          >
            <table className="workbench-table">
              <thead>
                <tr>
                  <th>Station</th>
                  <th>Observed UTC</th>
                  <th>Level (m)</th>
                  <th>Quality</th>
                </tr>
              </thead>
              <tbody>
                {filtered.slice(0, 100).map((row) => (
                  <tr key={rowKey(row)} data-selected={focused === rowKey(row)}>
                    <td>
                      <button
                        className="domain-link"
                        aria-label={`Inspect ${row.stationId} at ${formatUtc(row.time)} UTC`}
                        onClick={() => setFocused(rowKey(row))}
                      >
                        {row.stationId}
                      </button>
                    </td>
                    <td>{formatUtc(row.time)}</td>
                    <td>{row.waterLevelM === null ? "—" : Number(row.waterLevelM.toFixed(3))}</td>
                    <td>
                      <span className="domain-quality" data-quality={row.quality.toLowerCase()}>
                        {row.quality}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="domain-empty">
            No records in this selection. Choose a station or adjust the range.
          </p>
        )}
        {filtered.length > 100 && (
          <p className="domain-panel-note">
            Showing the first 100 of {filtered.length} records. CSV includes the full selection.
          </p>
        )}
        {evidence && (
          <dl className="observation-record">
            <div>
              <dt>Station</dt>
              <dd>{evidence.stationId}</dd>
            </div>
            <div>
              <dt>Observed</dt>
              <dd>{new Date(evidence.time).toISOString()}</dd>
            </div>
            <div>
              <dt>Vertical datum</dt>
              <dd>{evidence.datum}</dd>
            </div>
            <div>
              <dt>Tool result</dt>
              <dd>
                {item.command} · {item.id}
              </dd>
            </div>
          </dl>
        )}
      </section>
    </section>
  );
}
