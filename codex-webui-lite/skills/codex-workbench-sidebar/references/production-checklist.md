# Production QA Gates & Anti-Pattern Redlines

A `domain-workbench.v1` package is **NOT** production-ready merely because Vite compiled it. Sign-off requires passing **all 5 gates**.

## Gate 1 — Full Step 1 Capability Coverage
- [ ] Every Skill and MCP server present in `agent-profile.json` is mapped to an interactive workspace module, visual primitive, or live subscribed result consumer.
- [ ] All installed MCP servers are subscribed in `plugin.json` (`results: [{ server, tool: "*" }]`, up to 32 servers).
- [ ] Multi-capability harnesses (`>= 4` capabilities) expose a Command-Registry tool (`*_list_capabilities`) + module inspection (`*_inspect_*`) + scoped revision-checked mutation/overlay tools (`access: "confirm"` + `followsSessionApproval: true`).

## Gate 2 — Foolproof UX & Dynamic Co-Pilot Grounding
- [ ] Zero blank screen on cold start (hydrates real `bridge.read(...)` data when available, or explicitly labeled `基线快照 (baseline)` with 1-click live refresh).
- [ ] Primary domain visualization is visible above the fold at `460×820`.
- [ ] Contextual Co-Pilot Strip dynamically updates its 2–4 one-click actions as the user switches tabs or selects stations/anomalies/nodes/config errors (NEVER a single static hardcoded button).
- [ ] Every mutating Agent tool displays a clear visual preview (and line Diff for config/code edits) before committing when confirmation is required, checks `expectedRevision`, and flashes an Agent-update notice when committed.

## Gate 3 — Multi-Tab Headless Browser QA (`sidebar.ts qa --strict`)
Run:
```bash
node --import tsx skills/codex-workbench-sidebar/scripts/sidebar.ts qa <package-dir> --strict --out <qa-dir>
```
Verify:
- [ ] `status === "pass"`, `hardFailures.length === 0`, `warnings.length === 0`.
- [ ] `handshake.ready === true` and `handshake.toolsReady === true`.
- [ ] Zero `pageErrors`, zero `consoleErrors`, zero `networkErrors`.
- [ ] Every `[role="tab"]` tab renders cleanly with `horizontalOverflowPx === 0`, `clippedControls.length === 0`, `tinyControls.length === 0`, `svgTextOverlaps.length === 0`, and `jargonLeaks.length === 0`.
- [ ] Exploratory clicks trigger real visual/DOM updates and capture valid grounded draft prompts (`draftsCaptured.length >= 1`).
- [ ] Every `access: "read"` tool succeeds over the live `MessageChannel`.

## Gate 4 — Mandatory Visual Inspection of Every Tab Screenshot
Open and visually inspect EVERY PNG saved in `<qa-dir>/`:
- `01-narrow-light.png` (460px default sidebar, light)
- `02-narrow-dark.png` (460px default sidebar, dark — verify crisp contrast!)
- `03-wide-light.png` (760px expanded sidebar, light)
- `04-scrolled-light.png` (lower section at 460px)
- `05-after-clicks.png` (post-interaction state)
- `tab-01-*.png` … `tab-NN-*.png` (EVERY workspace tab!)

Check every image for visual harmony, clean alignment, zero text collisions, crisp chart/map rendering, and zero cramped/broken controls. Iterate until spotless.

## Gate 5 — Domain Accuracy & Resilience Tests
- [ ] Numerical/structural parity tests pass against any Step 1 reference scripts (e.g., `inspect_levels.py`).
- [ ] Messy real-world inputs (BOM, `#` comments, `;` delimiters, blank lines, invalid parameter edits) produce gentle inline notices and NEVER crash or blank the UI.

---

## Anti-Pattern Redlines (Immediate Rejection)

| Anti-Pattern | Why It Fails Production Standards | Required Fix |
| :--- | :--- | :--- |
| Shrinking a multi-plugin Step 1 agent into a single-chart mini demo | Ignores 80%+ of the Step 1 agent's actual capabilities | Map all capability clusters into focused multi-module workspaces |
| One static hardcoded "Ask Agent to Diagnose" button | Feels like a toy mockup; ignores user selection & active view | Build a Context-Aware Co-Pilot Dock that adapts to active tab + selected object + live issues |
| Putting a second chat `<textarea>` inside the sidebar | Duplicates host composer and wastes precious 460px space | Use contextual 1-click `bridge.insertDraft(...)` action chips |
| Disguising static demo fixtures as "Live Telemetry" | Misleads scientific/operations users | Always show an honest `实时 / 缓存 / 基线快照` pill + 1-click refresh |
| Stopping after `vite build` without inspecting every tab screenshot | Leaves crushed tabs, overlapping SVG text, misaligned drawers, or dead dark mode | Mandatory `sidebar.ts qa --strict` + visual inspection of EVERY tab PNG |
| Leaking `rev 1`, `expectedRevision`, `NaN`, `**markdown**`, or `$\LaTeX$` in UI copy | Exposes developer internals to end users | Keep `revision` internal / in tool payloads; render clean domain copy & Unicode math |
| Hand-coding 6-point fake coastline polylines or fake radial-gradient satellite ovals | Looks amateurish and loses real geospatial context | Use real `leaflet` + host `map.tiles` proxy (`Esri World Ocean / CARTO / Satellite`) with bundled Natural Earth vector fallback, and real `satellite.goes` imagery |
