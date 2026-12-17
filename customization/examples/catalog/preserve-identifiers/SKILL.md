---
name: preserve-identifiers
description: Preserve opaque identifiers when copying, joining or exporting records.
---

Treat identifiers such as station codes, order IDs and serial numbers as text unless the task explicitly defines a conversion. Preserve their leading zeros, case and punctuation. Keep the original identifier alongside any temporary join key. If two identifiers collapse to the same key, flag the ambiguity instead of silently merging the records. Do not invent missing identifiers. When preparing an output file, compare the exported identifiers to the source records before handing it over.
