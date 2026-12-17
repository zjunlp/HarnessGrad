---
name: ocean-water-level-qc
description: Inspect a supplied CSV of tide gauge or coastal water levels for missing readings, invalid timestamps, conflicting duplicates, and sampling gaps.
---

# Water level quality check

Use this skill for a single station and series at a time. Identify the timestamp and level columns, measurement units, tidal or vertical datum, and any source quality flags. Report missing units or datum as unknown. For mixed stations, instruments, units, or datums, check each series separately.

Run the helper with Python 3.7 or newer and the path to the installed skill's script. The CSV should use UTF-8, with ISO 8601 timestamps carrying an explicit UTC offset. If the source documents a timezone for naive times, make a derived copy with explicit offsets and retain the original. Resolve ambiguous local times from source metadata or flag them.

```sh
python3 /path/to/ocean-water-level-qc/scripts/inspect_levels.py observations.csv \
  --time-column observed_at --level-column water_level
```

Add `--gap-threshold-seconds` when the data specification or the user defines a maximum acceptable interval. Gap calculations use unique, parseable timestamps, including records with missing levels. Without a threshold, describe the largest interval and keep the expected cadence unknown.

Report malformed records and duplicate or conflicting readings separately. Report indices count records starting at 1 after the header. Preserve source quality flags when examining flagged rows. Keep actual observations separate from any requested interpolation or correction, and explain which records were excluded from subsequent statistics.

Before comparing levels across files, confirm matching datum and units or obtain a specified conversion with documented provenance. The helper performs timestamp, numeric, and sampling checks using the supplied file and Python's standard library.
