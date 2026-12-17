"""Report structural counts without disclosing cell values or modifying input."""

import csv
import json
import sys


def inspect(stream):
    reader = csv.reader(stream, strict=True)
    header = next(reader, None)
    if not header:
        raise ValueError("missing header")
    records = mismatches = 0
    for row in reader:
        records += 1
        mismatches += len(row) != len(header)
    return {
        "columns": len(header),
        "blank_headers": sum(not field.strip() for field in header),
        "duplicate_headers": len(header) - len(set(header)),
        "records": records,
        "width_mismatches": mismatches,
    }


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Expected one CSV file path")
    try:
        with open(sys.argv[1], encoding="utf-8-sig", newline="") as stream:
            print(json.dumps(inspect(stream)))
    except (OSError, ValueError, csv.Error):
        sys.exit("Cannot read a UTF-8 CSV file with a header row")
