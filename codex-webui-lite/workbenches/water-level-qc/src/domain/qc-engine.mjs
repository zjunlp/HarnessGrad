/**
 * Oceanographic tide-gauge CSV quality-control engine.
 * - Preserves exact field-for-field parity with Step 1's `inspect_levels.py`.
 * - Adds resilient real-world CSV handling (delimiter detection, # preamble lines, trailing blank lines).
 * - Adds oceanographic signal diagnostics: M2/K1 harmonic astronomical tide fit, non-tidal residual/surge,
 *   rate-of-change (dh/dt), flat-line sensor lock detection, tidal phase/range, and IOOS QARTOD QC flags.
 */

const ISO_WITH_OFFSET_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/;

const M2_OMEGA = (2 * Math.PI) / (12.4206012 * 3600); // Principal lunar semidiurnal (rad/s)
const K1_OMEGA = (2 * Math.PI) / (23.9344696 * 3600); // Luni-solar diurnal (rad/s)

function detectDelimiter(headerLine) {
  const candidates = [",", "\t", ";"];
  let best = ",";
  let bestCount = 0;
  for (const delim of candidates) {
    const count = headerLine.split(delim).length - 1;
    if (count > bestCount) {
      bestCount = count;
      best = delim;
    }
  }
  return best;
}

export function parseCsvMatrix(text, { strict = false } = {}) {
  const clean = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let body = clean;
  const preambleLines = [];

  if (!strict) {
    const rawLines = clean.split(/\r?\n/);
    let startIdx = 0;
    while (startIdx < rawLines.length) {
      const trimmed = rawLines[startIdx].trim();
      if (!trimmed || trimmed.startsWith("#")) {
        if (trimmed) preambleLines.push(trimmed);
        startIdx += 1;
      } else {
        break;
      }
    }
    let endIdx = rawLines.length;
    while (endIdx > startIdx && !rawLines[endIdx - 1].trim()) {
      endIdx -= 1;
    }
    body = rawLines.slice(startIdx, endIdx).join("\n");
  }

  if (!body.trim()) return { rows: [], delimiter: ",", preambleLines };
  const firstLine = body.split(/\r?\n/, 1)[0] || "";
  const delimiter = strict ? "," : detectDelimiter(firstLine);

  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  let i = 0;

  while (i < body.length) {
    const ch = body[i];
    if (inQuotes) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          cell += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        cell += ch;
        i += 1;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      i += 1;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
      i += 1;
    } else if (ch === "\r") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i += body[i + 1] === "\n" ? 2 : 1;
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i += 1;
    } else {
      cell += ch;
      i += 1;
    }
  }
  if (inQuotes) {
    if (strict) throw new Error("CSV contains an unterminated quoted field.");
    row.push(cell);
    rows.push(row);
  } else if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return { rows, delimiter, preambleLines };
}

export function parseIsoUtc(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = ISO_WITH_OFFSET_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const fracRaw = match[7] || "";
  const millis = fracRaw ? Number(fracRaw.slice(0, 3).padEnd(3, "0")) : 0;
  const tz = match[8];

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }

  let offsetMinutes = 0;
  if (tz !== "Z") {
    const sign = tz[0] === "+" ? 1 : -1;
    const digits = tz.slice(1).replace(":", "");
    const oh = Number(digits.slice(0, 2));
    const om = Number(digits.slice(2, 4));
    if (oh > 23 || om > 59) return null;
    offsetMinutes = sign * (oh * 60 + om);
  }
  const epochMs = probe.getTime() - offsetMinutes * 60_000;
  return Number.isFinite(epochMs) ? epochMs : null;
}

export function formatUtcIso(epochMs) {
  const iso = new Date(epochMs).toISOString();
  return iso.endsWith(".000Z") ? iso.slice(0, -5) + "Z" : iso;
}

export function formatDuration(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) {
    const mins = seconds / 60;
    return Number.isInteger(mins) ? `${mins}m` : `${mins.toFixed(1)}m`;
  }
  return `${(seconds / 3600).toFixed(2)}h`;
}

export function inferColumns(headers) {
  const lower = headers.map((h) => h.toLowerCase());
  const pick = (patterns, exclude = -1) => {
    for (const pat of patterns) {
      const idx = lower.findIndex((name, i) => i !== exclude && pat.test(name));
      if (idx >= 0) return idx;
    }
    return -1;
  };
  let timeIdx = pick([/^observed_at$/, /^datetime$/, /^timestamp$/, /time|date|utc/]);
  if (timeIdx < 0) timeIdx = 0;
  let levelIdx = pick([/^water_level$/, /^level$/, /^tide$/, /level|height|tide|elev|stage|ssh|value|v$/], timeIdx);
  if (levelIdx < 0) levelIdx = headers.length > 1 ? (timeIdx === 0 ? 1 : 0) : -1;
  const flagIdx = pick([/^quality_flag$/, /^qc_flag$/, /flag|qual|qc|status/], timeIdx);
  return {
    timeColumn: headers[timeIdx] || "",
    levelColumn: levelIdx >= 0 ? headers[levelIdx] : "",
    flagColumn: flagIdx >= 0 && flagIdx !== levelIdx ? headers[flagIdx] : "",
  };
}

function computeStats(values) {
  if (!values.length) return { count: 0, min: null, max: null, mean: null, std: null };
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  const mean = sum / values.length;
  let variance = 0;
  for (const v of values) variance += (v - mean) ** 2;
  return {
    count: values.length,
    min: Number(min.toFixed(4)),
    max: Number(max.toFixed(4)),
    mean: Number(mean.toFixed(4)),
    std: Number(Math.sqrt(variance / values.length).toFixed(4)),
  };
}

function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    const diag = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

/**
 * Fit M2 (+ K1 when span >= 8h) harmonic tide curve to clean observations.
 * Regularized ridge term prevents instability on short coastal windows.
 */
function fitHarmonicTide(cleanChronological, originMs) {
  if (cleanChronological.length < 5) return null;
  const spanSec =
    (cleanChronological[cleanChronological.length - 1].epochMs - cleanChronological[0].epochMs) / 1000;
  const useK1 = spanSec >= 8 * 3600;
  const basis = (tSec) =>
    useK1
      ? [1, Math.cos(M2_OMEGA * tSec), Math.sin(M2_OMEGA * tSec), Math.cos(K1_OMEGA * tSec), Math.sin(K1_OMEGA * tSec)]
      : [1, Math.cos(M2_OMEGA * tSec), Math.sin(M2_OMEGA * tSec)];

  const dim = useK1 ? 5 : 3;
  const AtA = Array.from({ length: dim }, () => Array(dim).fill(0));
  const Atb = Array(dim).fill(0);

  for (const pt of cleanChronological) {
    const tSec = (pt.epochMs - originMs) / 1000;
    const phi = basis(tSec);
    for (let i = 0; i < dim; i++) {
      Atb[i] += phi[i] * pt.level;
      for (let j = 0; j < dim; j++) AtA[i][j] += phi[i] * phi[j];
    }
  }
  // Gentle Tikhonov regularization on harmonic terms only (never bias mean level z0)
  for (let i = 1; i < dim; i++) AtA[i][i] += 1e-2;
  const coeffs = solveLinearSystem(AtA, Atb);
  if (!coeffs || coeffs.some((v) => !Number.isFinite(v))) return null;

  const predict = (epochMs) => {
    const phi = basis((epochMs - originMs) / 1000);
    let y = 0;
    for (let i = 0; i < dim; i++) y += coeffs[i] * phi[i];
    return y;
  };
  return { predict, constituents: useK1 ? ["M2", "K1"] : ["M2"], z0: coeffs[0] };
}

export function analyzeWaterLevelCsv(csvText, options = {}) {
  const strict = options.strict === true;
  const { rows: matrix, delimiter, preambleLines } = parseCsvMatrix(csvText, { strict });
  if (!matrix.length) throw new Error("CSV is empty.");

  const rawHeaders = matrix[0];
  const importNotices = [];
  if (preambleLines.length) {
    importNotices.push(`Skipped ${preambleLines.length} comment/metadata preamble line(s).`);
  }
  if (delimiter !== ",") {
    importNotices.push(`Detected delimiter "${delimiter === "\t" ? "TAB" : delimiter}".`);
  }

  let headers;
  if (strict) {
    if (!rawHeaders.length || new Set(rawHeaders).size !== rawHeaders.length || rawHeaders.some((h) => !h.trim())) {
      throw new Error("CSV requires a header with distinct, nonempty column names.");
    }
    headers = rawHeaders;
  } else {
    const seen = new Set();
    headers = rawHeaders.map((raw, idx) => {
      let name = raw.trim();
      if (!name) {
        name = `column_${idx + 1}`;
        importNotices.push(`Named blank header column #${idx + 1} as "${name}".`);
      }
      if (seen.has(name)) {
        let suffix = 2;
        while (seen.has(`${name}_${suffix}`)) suffix += 1;
        importNotices.push(`Renamed duplicate header "${name}" to "${name}_${suffix}".`);
        name = `${name}_${suffix}`;
      }
      seen.add(name);
      return name;
    });
  }

  const inferred = inferColumns(headers);
  const timeColumn = options.timeColumn && headers.includes(options.timeColumn)
    ? options.timeColumn
    : inferred.timeColumn;
  let levelColumn = options.levelColumn && headers.includes(options.levelColumn)
    ? options.levelColumn
    : inferred.levelColumn;
  if (!strict && timeColumn === levelColumn && headers.length > 1) {
    levelColumn = headers.find((h) => h !== timeColumn) || "";
    importNotices.push(`Auto-adjusted level column to "${levelColumn}" to avoid matching time column.`);
  }
  const flagColumn =
    options.flagColumn === "__none__"
      ? ""
      : options.flagColumn && headers.includes(options.flagColumn)
        ? options.flagColumn
        : inferred.flagColumn;

  if (!timeColumn || !levelColumn || timeColumn === levelColumn) {
    throw new Error("Choose distinct timestamp and level columns from the CSV header.");
  }

  let gapThreshold = options.gapThresholdSeconds == null || options.gapThresholdSeconds === ""
    ? null
    : Number(options.gapThresholdSeconds);
  if (gapThreshold !== null && (!Number.isFinite(gapThreshold) || gapThreshold <= 0)) {
    if (strict) throw new Error("gapThresholdSeconds must be a positive finite number or null.");
    importNotices.push("Ignored non-positive gap threshold; gap alerting paused.");
    gapThreshold = null;
  }

  const exclusions = options.exclusions instanceof Map ? options.exclusions : new Map();
  const timeIdx = headers.indexOf(timeColumn);
  const levelIdx = headers.indexOf(levelColumn);
  const flagIdx = flagColumn ? headers.indexOf(flagColumn) : -1;

  const issues = {
    invalid_row_width: [],
    invalid_timestamp: [],
    invalid_level: [],
    missing_level: [],
    out_of_order_timestamp: [],
  };
  const byEpoch = new Map();
  const records = [];
  let previousEpoch = null;

  for (let i = 1; i < matrix.length; i++) {
    const rawRow = matrix[i];
    const recordIndex = i;
    const rowIssues = [];
    if (rawRow.length !== headers.length) {
      issues.invalid_row_width.push(recordIndex);
      rowIssues.push("invalid_row_width");
      records.push({
        recordIndex,
        rawTime: rawRow[timeIdx] ?? "",
        rawLevel: rawRow[levelIdx] ?? "",
        sourceFlag: flagIdx >= 0 ? (rawRow[flagIdx] ?? "").trim() : "",
        epochMs: null,
        timestampUtc: null,
        level: null,
        predictedLevel: null,
        residual: null,
        ratePerHour: null,
        issues: rowIssues,
        qartodFlag: 4,
        qartodTests: ["INVALID_ROW_WIDTH"],
        duplicateGroup: null,
        conflicting: false,
        excluded: exclusions.has(recordIndex),
        exclusion: exclusions.get(recordIndex) || null,
      });
      continue;
    }

    const rawTime = rawRow[timeIdx] ?? "";
    const rawLevel = rawRow[levelIdx] ?? "";
    const sourceFlag = flagIdx >= 0 ? (rawRow[flagIdx] ?? "").trim() : "";

    const epochMs = parseIsoUtc(rawTime);
    if (epochMs === null) {
      issues.invalid_timestamp.push(recordIndex);
      rowIssues.push("invalid_timestamp");
    }

    const trimmedLevel = rawLevel.trim();
    let level = null;
    if (!trimmedLevel) {
      issues.missing_level.push(recordIndex);
      rowIssues.push("missing_level");
    } else {
      const parsed = Number(trimmedLevel);
      if (!Number.isFinite(parsed)) {
        issues.invalid_level.push(recordIndex);
        rowIssues.push("invalid_level");
      } else {
        level = parsed;
      }
    }

    if (epochMs !== null) {
      if (!byEpoch.has(epochMs)) byEpoch.set(epochMs, []);
      byEpoch.get(epochMs).push({ recordIndex, level });
      if (previousEpoch !== null && epochMs < previousEpoch) {
        issues.out_of_order_timestamp.push(recordIndex);
        rowIssues.push("out_of_order_timestamp");
      }
      previousEpoch = epochMs;
    }

    records.push({
      recordIndex,
      rawTime,
      rawLevel,
      sourceFlag,
      epochMs,
      timestampUtc: epochMs !== null ? formatUtcIso(epochMs) : null,
      level,
      predictedLevel: null,
      residual: null,
      ratePerHour: null,
      issues: rowIssues,
      qartodFlag: 1,
      qartodTests: [],
      duplicateGroup: null,
      conflicting: false,
      excluded: exclusions.has(recordIndex),
      exclusion: exclusions.get(recordIndex) || null,
    });
  }

  const orderedEpochs = [...byEpoch.keys()].sort((a, b) => a - b);
  const duplicates = [];
  const dupByRecord = new Map();

  for (const epochMs of orderedEpochs) {
    const group = byEpoch.get(epochMs);
    if (group.length > 1) {
      const distinctFinite = new Set(group.filter((g) => g.level !== null).map((g) => g.level));
      const entry = {
        timestamp: formatUtcIso(epochMs),
        epochMs,
        records: group.map((g) => g.recordIndex),
        conflicting_levels: distinctFinite.size > 1,
      };
      duplicates.push(entry);
      for (const item of group) dupByRecord.set(item.recordIndex, entry);
    }
  }

  for (const rec of records) {
    const dup = dupByRecord.get(rec.recordIndex);
    if (dup) {
      rec.duplicateGroup = dup;
      rec.conflicting = dup.conflicting_levels;
      rec.issues.push(dup.conflicting_levels ? "conflicting_duplicate" : "duplicate_timestamp");
    }
  }

  // Sampling intervals, cadence histogram, and gaps
  let largestInterval = null;
  const gaps = [];
  const intervalCounts = new Map();
  for (let i = 0; i + 1 < orderedEpochs.length; i++) {
    const left = orderedEpochs[i];
    const right = orderedEpochs[i + 1];
    const seconds = (right - left) / 1000;
    largestInterval = largestInterval === null ? seconds : Math.max(largestInterval, seconds);
    const bucket = Math.round(seconds);
    intervalCounts.set(bucket, (intervalCounts.get(bucket) || 0) + 1);
    if (gapThreshold !== null && seconds > gapThreshold) {
      gaps.push({
        id: `gap-${i + 1}`,
        fromEpochMs: left,
        toEpochMs: right,
        from: formatUtcIso(left),
        to: formatUtcIso(right),
        seconds,
      });
    }
  }

  const cadenceHistogram = [...intervalCounts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seconds, count]) => ({ seconds, count, overThreshold: gapThreshold !== null && seconds > gapThreshold }));
  const nominalCadenceSeconds = cadenceHistogram.length
    ? cadenceHistogram.slice().sort((a, b) => b.count - a.count || a.seconds - b.seconds)[0].seconds
    : null;

  // Oceanographic harmonic tide fit + residual + dh/dt + flat-line + QARTOD flags
  const finiteChrono = records
    .filter((r) => r.epochMs !== null && r.level !== null)
    .slice()
    .sort((a, b) => a.epochMs - b.epochMs || a.recordIndex - b.recordIndex);
  const cleanForFit = finiteChrono.filter((r) => !r.excluded && !r.conflicting);
  const harmonic = orderedEpochs.length ? fitHarmonicTide(cleanForFit, orderedEpochs[0]) : null;

  if (harmonic) {
    for (const rec of finiteChrono) {
      const pred = harmonic.predict(rec.epochMs);
      rec.predictedLevel = Number(pred.toFixed(4));
      rec.residual = Number((rec.level - pred).toFixed(4));
    }
  }

  // Compute rate of change (dh/dt) and flat-line runs over chronological unique timestamps
  const cleanUnique = [];
  const seenEpoch = new Set();
  for (const rec of finiteChrono) {
    if (rec.excluded || seenEpoch.has(rec.epochMs)) continue;
    seenEpoch.add(rec.epochMs);
    cleanUnique.push(rec);
  }
  const flatLineIds = new Set();
  let runStart = 0;
  for (let i = 0; i < cleanUnique.length; i++) {
    if (i > 0) {
      const prev = cleanUnique[i - 1];
      const dtHours = (cleanUnique[i].epochMs - prev.epochMs) / 3_600_000;
      if (dtHours > 0) {
        cleanUnique[i].ratePerHour = Number(((cleanUnique[i].level - prev.level) / dtHours).toFixed(3));
      }
      if (Math.abs(cleanUnique[i].level - prev.level) > 1e-6) {
        if (i - runStart >= 3) {
          for (let k = runStart; k < i; k++) flatLineIds.add(cleanUnique[k].recordIndex);
        }
        runStart = i;
      }
    }
  }
  if (cleanUnique.length - runStart >= 3) {
    for (let k = runStart; k < cleanUnique.length; k++) flatLineIds.add(cleanUnique[k].recordIndex);
  }

  const cleanResiduals = cleanForFit.map((r) => r.residual).filter((v) => typeof v === "number");
  const residualStats = computeStats(cleanResiduals);
  const spikeLimit = Math.max(0.35, (residualStats.std || 0) * 3);

  const qartodCounts = { 1: 0, 3: 0, 4: 0, 9: 0 };
  for (const rec of records) {
    if (rec.issues.includes("invalid_row_width")) {
      qartodCounts[4] += 1;
      continue;
    }
    const tests = [];
    let flag = 1;
    const raise = (next, label) => {
      tests.push(label);
      if (next === 4 || (next === 9 && flag !== 4) || (next === 3 && flag === 1)) flag = next;
    };
    if (rec.issues.includes("missing_level")) raise(9, "MISSING_VALUE");
    if (rec.issues.includes("invalid_timestamp")) raise(4, "TIMING_UTC_OFFSET");
    if (rec.issues.includes("invalid_level")) raise(4, "GROSS_SYNTAX");
    if (rec.conflicting) raise(4, "CONFLICTING_DUPLICATE");
    if (rec.level !== null && (rec.level < -10 || rec.level > 25)) raise(4, "GROSS_RANGE");
    if (flatLineIds.has(rec.recordIndex)) {
      rec.issues.push("flat_line_sensor");
      raise(3, "FLAT_LINE");
    }
    if (rec.residual !== null && Math.abs(rec.residual) > spikeLimit && !rec.conflicting) {
      rec.issues.push("surge_or_spike");
      raise(3, "SPIKE_RESIDUAL");
    }
    if (rec.ratePerHour !== null && Math.abs(rec.ratePerHour) > 1.8) {
      raise(3, "RATE_OF_CHANGE");
    }
    if (rec.issues.includes("out_of_order_timestamp")) raise(3, "CHRONOLOGY");
    if (rec.issues.includes("duplicate_timestamp")) raise(3, "DUPLICATE_TIMESTAMP");
    if (/^(S|P|3|4|B|BAD|SUSPECT)$/i.test(rec.sourceFlag)) raise(3, "SOURCE_FLAG_SUSPECT");

    rec.qartodFlag = flag;
    rec.qartodTests = tests;
    qartodCounts[flag] = (qartodCounts[flag] || 0) + 1;
  }

  // Tidal phase & range from latest clean observations
  const rawFiniteLevels = records.filter((r) => r.epochMs !== null && r.level !== null).map((r) => r.level);
  const cleanFiniteLevels = records
    .filter((r) => r.epochMs !== null && r.level !== null && !r.excluded)
    .map((r) => r.level);
  const rawStats = computeStats(rawFiniteLevels);
  const cleanStats = computeStats(cleanFiniteLevels);

  const cleanChronoOnly = finiteChrono.filter((r) => !r.excluded && !r.conflicting);
  let tidalPhase = "unknown";
  let latestLevel = null;
  let latestRatePerHour = null;
  if (cleanChronoOnly.length >= 2) {
    const last = cleanChronoOnly[cleanChronoOnly.length - 1];
    const prev = cleanChronoOnly[cleanChronoOnly.length - 2];
    latestLevel = last.level;
    const dtH = (last.epochMs - prev.epochMs) / 3_600_000;
    if (dtH > 0) {
      latestRatePerHour = Number(((last.level - prev.level) / dtH).toFixed(3));
      if (Math.abs(latestRatePerHour) < 0.08) {
        tidalPhase = cleanStats.mean !== null && last.level >= cleanStats.mean ? "high_slack" : "low_slack";
      } else {
        tidalPhase = latestRatePerHour > 0 ? "flood" : "ebb";
      }
    }
  } else if (cleanChronoOnly.length === 1) {
    latestLevel = cleanChronoOnly[0].level;
  }

  const nonEmptyIssues = {};
  for (const [key, list] of Object.entries(issues)) {
    if (list.length) nonEmptyIssues[key] = list;
  }
  const finiteObservations = [...byEpoch.values()].reduce(
    (acc, group) => acc + group.filter((g) => g.level !== null).length,
    0,
  );

  // Exact inspect_levels.py report shape
  const inspectLevelsReport = {
    rows: records.length,
    finite_observations: finiteObservations,
    timestamp_count: orderedEpochs.length,
    start_utc: orderedEpochs.length ? formatUtcIso(orderedEpochs[0]) : null,
    end_utc: orderedEpochs.length ? formatUtcIso(orderedEpochs[orderedEpochs.length - 1]) : null,
    issues_by_record: nonEmptyIssues,
    duplicate_timestamps: duplicates.map(({ timestamp, records: recs, conflicting_levels }) => ({
      timestamp,
      records: recs,
      conflicting_levels,
    })),
    largest_interval_seconds: largestInterval,
    gap_threshold_seconds: gapThreshold,
    gaps_over_threshold: gapThreshold !== null
      ? gaps.map(({ from, to, seconds }) => ({ from, to, seconds }))
      : null,
  };

  return {
    headers,
    delimiter,
    preambleLines,
    importNotices,
    columns: { timeColumn, levelColumn, flagColumn },
    gapThresholdSeconds: gapThreshold,
    records,
    orderedEpochs,
    duplicates,
    gaps,
    report: inspectLevelsReport,
    rawStats,
    cleanStats,
    oceanography: {
      harmonicFitted: Boolean(harmonic),
      constituents: harmonic?.constituents || [],
      tidalPhase,
      latestLevel,
      latestRatePerHour,
      tidalRange: cleanStats.max !== null && cleanStats.min !== null
        ? Number((cleanStats.max - cleanStats.min).toFixed(4))
        : null,
      observedMsl: cleanStats.mean,
      observedMhw: cleanStats.max,
      observedMlw: cleanStats.min,
      residualStats,
      spikeLimit: Number(spikeLimit.toFixed(3)),
      maxAbsResidual: cleanResiduals.length
        ? Number(Math.max(...cleanResiduals.map((v) => Math.abs(v))).toFixed(4))
        : null,
      qartodCounts,
      nominalCadenceSeconds,
      cadenceHistogram,
    },
    excludedRecords: records
      .filter((r) => r.excluded)
      .map((r) => ({ recordIndex: r.recordIndex, ...r.exclusion })),
  };
}

export function buildCleanCsv(analysis) {
  const header = [
    "record_index",
    "observed_at_utc",
    "water_level",
    "predicted_tide",
    "residual",
    "source_flag",
    "qartod_flag",
    "qc_status",
  ];
  const escapeCell = (value) => {
    const text = value == null ? "" : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [header.join(",")];
  for (const rec of analysis.records) {
    if (rec.excluded || rec.epochMs === null || rec.level === null) continue;
    const status = rec.issues.length ? `kept_with_notice:${rec.issues.join("|")}` : "clean";
    lines.push(
      [
        rec.recordIndex,
        rec.timestampUtc,
        rec.level,
        rec.predictedLevel ?? "",
        rec.residual ?? "",
        rec.sourceFlag,
        rec.qartodFlag,
        status,
      ]
        .map(escapeCell)
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
}
