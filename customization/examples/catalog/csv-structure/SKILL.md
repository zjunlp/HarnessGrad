---
name: csv-structure
description: Check a UTF-8 comma-separated file for inconsistent record widths, blank column names and duplicate headers.
---

Run `python3 .agents/skills/csv-structure/scripts/inspect.py input.csv` with the actual input path. The file must have a header row. The command prints a JSON summary. It treats quoted line breaks as part of the same record and counts blank records as width mismatches. Column names are compared exactly. Check the exit status before using the summary. Invalid CSV syntax or an unreadable file does not establish a quality defect in its data.
