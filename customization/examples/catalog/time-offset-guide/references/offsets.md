# Comparing timestamps

For a clock time with an explicit numeric offset, subtract the signed offset to obtain UTC. Carry the calendar date through the conversion. For example, 2026-01-01T01:10:00+02:00 and 2025-12-31T23:10:00Z describe the same instant.

| Input convention | What can be inferred |
| --- | --- |
| Z or +00:00 | The clock uses UTC. |
| Positive offset | The displayed clock is ahead of UTC. |
| Negative nonzero offset | The displayed clock is behind UTC. |
| -00:00 in RFC 3339 | The UTC instant is known, but the local offset is unknown. Preserve this distinction when the source offset matters. |
| No offset or timezone | The instant is ambiguous unless the data provider supplies a clock convention. |

Never infer a regional time zone from a fixed offset alone. For regional time zones, obtain the correct rule for each date. Ask for clarification when a local clock time occurs twice or never occurs during a daylight saving transition. Compare instants before rounding to a reporting interval.
