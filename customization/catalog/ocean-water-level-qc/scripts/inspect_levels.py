"""Report quality issues in one supplied water-level series."""

import argparse
from collections import defaultdict
import csv
from datetime import datetime, timezone
import json
from math import isfinite
from pathlib import Path


def parse_time(value):
    normalized = value.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    timestamp = datetime.fromisoformat(normalized)
    if timestamp.utcoffset() is None:
        raise ValueError("timestamp needs an explicit UTC offset")
    return timestamp.astimezone(timezone.utc)


def timestamp_label(timestamp):
    return timestamp.isoformat().replace("+00:00", "Z")


def inspect(path, time_column, level_column, gap_threshold):
    records = defaultdict(list)
    issues = defaultdict(list)
    previous = None
    row_count = 0
    with path.open(encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source, strict=True)
        headers = reader.fieldnames
        if not headers or len(set(headers)) != len(headers) or any(not field.strip() for field in headers):
            raise ValueError("CSV requires a header with distinct, nonempty column names")
        if time_column == level_column or not {time_column, level_column}.issubset(headers):
            raise ValueError("choose distinct timestamp and level columns from the CSV header")
        for row_count, row in enumerate(reader, start=1):
            if None in row or None in row.values():
                issues["invalid_row_width"].append(row_count)
                continue
            try:
                timestamp = parse_time(row[time_column])
            except (ValueError, OverflowError):
                issues["invalid_timestamp"].append(row_count)
                timestamp = None
            value = row[level_column].strip()
            try:
                level = float(value) if value else None
                if level is not None and not isfinite(level):
                    raise ValueError("non-finite level")
            except (ValueError, OverflowError):
                issues["invalid_level"].append(row_count)
                level = None
            if not value:
                issues["missing_level"].append(row_count)
            if timestamp is not None:
                records[timestamp].append((row_count, level))
                if previous is not None and timestamp < previous:
                    issues["out_of_order_timestamp"].append(row_count)
                previous = timestamp

    ordered = sorted(records)
    duplicates = []
    for timestamp in ordered:
        group = records[timestamp]
        if len(group) > 1:
            duplicates.append({
                "timestamp": timestamp_label(timestamp),
                "records": [number for number, _ in group],
                "conflicting_levels": len({level for _, level in group if level is not None}) > 1,
            })
    largest_interval = None
    gaps = []
    for left, right in zip(ordered, ordered[1:]):
        seconds = (right - left).total_seconds()
        largest_interval = max(largest_interval or 0, seconds)
        if gap_threshold is not None and seconds > gap_threshold:
            gaps.append({
                "from": timestamp_label(left),
                "to": timestamp_label(right),
                "seconds": seconds,
            })
    return {
        "rows": row_count,
        "finite_observations": sum(level is not None for group in records.values() for _, level in group),
        "timestamp_count": len(ordered),
        "start_utc": timestamp_label(ordered[0]) if ordered else None,
        "end_utc": timestamp_label(ordered[-1]) if ordered else None,
        "issues_by_record": dict(issues),
        "duplicate_timestamps": duplicates,
        "largest_interval_seconds": largest_interval,
        "gap_threshold_seconds": gap_threshold,
        "gaps_over_threshold": gaps if gap_threshold is not None else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv", type=Path, help="UTF-8 CSV with one water-level series")
    parser.add_argument("--time-column", required=True)
    parser.add_argument("--level-column", required=True)
    parser.add_argument("--gap-threshold-seconds", type=float)
    args = parser.parse_args()
    gap_threshold = args.gap_threshold_seconds
    if gap_threshold is not None and (not isfinite(gap_threshold) or gap_threshold <= 0):
        parser.error("--gap-threshold-seconds must be positive and finite")
    try:
        report = inspect(args.csv, args.time_column, args.level_column, gap_threshold)
    except (OSError, UnicodeError, ValueError, csv.Error) as exc:
        parser.error(str(exc))
    print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
