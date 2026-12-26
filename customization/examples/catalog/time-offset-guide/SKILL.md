---
name: time-offset-guide
description: Look up how explicit UTC offsets and unknown offsets affect comparisons between timestamped records.
---

Read [the offset guide](references/offsets.md) before aligning records from different clocks. Apply the user's timestamp convention first. Preserve raw timestamp strings for traceability. Use a calendar-aware datetime library for arithmetic and report unresolved assumptions.
