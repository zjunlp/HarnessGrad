---
name: codex-workbench-sidebar
description: Engineer a complete, commercial-grade, foolproof domain-workbench.v1 frontend for codex-webui-lite from any HarnessGrad Step 1 domain agent (multi-plugin MCP suite, skill pack, or native editor). Covers full capability mapping, domain-native visual primitives, honest live/cached/baseline hydration, dynamic context-aware Co-Pilot actions, shared-state command-registry Agent tools with HITL previews, and mandatory multi-tab headless-browser visual QA iteration.
---

# Codex Workbench Sidebar — Production Domain Agent Frontend Forge

Transform a complete Step 1 HarnessGrad domain agent into a **complete, directly usable, commercial-grade `domain-workbench.v1` interactive workbench** coupled bidirectionally to Codex inside `codex-webui-lite`.

> **Core Standard — Full Harness = Full Workbench (Never Ship a Toy Demo)**
> If the Step 1 Harness equips 15 MCP servers and 2 domain skills, reducing it to a 1-chart CSV viewer with a single hardcoded "Ask Agent to Diagnose" button is a **failure**. Every verified capability in the Step 1 agent must have a clean, cohesive, interactive home in the workbench, feel effortless to a first-time user within 3 seconds, and operate on a single shared state engine with the Agent.

---

## Non-Negotiable Production Guardrails

1. **100% Capability Coverage (Zero Orphan Plugins)**:
   - Audit EVERY installed Skill, helper script, MCP server, and host `data:read` provider in `agent-profile.json`.
   - Group them into **2–6 focused domain workspaces (tabs)** (or 1 focused multi-panel instrument for single-skill harnesses) so every Step 1 capability maps explicitly to a live visual module and/or Agent tool. Never leave capabilities stranded in a dead list, and never invent fake features unsupported by real code/tools.
2. **Ban the Single Hardcoded Button — Build a Context-Aware Co-Pilot Dock**:
   - NEVER place a second chat `<textarea>` inside the sidebar (the host already owns the composer).
   - NEVER rely on a single static "Diagnose" button. Instead, render a compact **Context-Aware Co-Pilot Strip** whose 2–4 one-click actions **dynamically update** based on the active tab, currently selected domain object (station, anomaly, cyclone node, profile depth, config error), and live diagnostic state—prefilling crisp, editable, grounded prompts into the host composer via `bridge.insertDraft(...)` with exact IDs, coordinates/timestamps, units, and `revision`.
3. **Clear 3-Tier Human-Agent Division of Labor (HITL)**:
   - **Tier 0 — Local Exploration (`0 LLM tokens`)**: Hover crosshairs, map pan/pin click, KPI quick-filter clicks, time/depth scrubbing, datum/unit conversion, local QC exclusion toggles, real-time config rule validation, CSV/JSON upload & export. Instant response, never round-tripping through the LLM.
   - **Tier 1 — Selection-to-Agent Grounding**: Clicking any map pin, chart point, anomaly card, storm node, depth marker, or red validation rule updates an inline spotlight inspector + contextual Agent actions.
   - **Tier 2 — Shared State Engine + Command Registry + Mandatory HITL**: Expose clean bidirectional dynamic tools (`agent-tools:expose` + `followsSessionApproval: true`). For multi-capability agents (`>= 3` skills/MCPs), use a **Command-Registry / Multi-Module Tool Architecture** (as in `workbenches/cadcraft`, `workbenches/blender`, and `workbenches/ocean-workbench`):
     - `*_list_capabilities` (`read`) — discover all modules, loaded datasets, stations/layers, and supported operations/schemas on turn 1;
     - `*_inspect_workspace` (`read`) — inspect active tab, selection, live telemetry, diagnostics, subscribed MCP results, and current `revision`;
     - Scoped `confirm` mutation tools (focus/navigate, QC mutate, config patch with **line-by-line Diff preview**, overlay publish) — always checking `expectedRevision`, showing a clear visual preview/diff when confirmation is required, and flashing an Agent-update banner + auto-switching to the updated tab on commit.
4. **Honest Cold-Start Hydration (Zero Blank Screens, Zero Fake "Live" Badges)**:
   - Open directly to rich, domain-authentic data: attempt real host `bridge.read(...)` endpoints when declared (`data:read`), and gracefully hydrate an explicitly labeled **`基线快照 (baseline)`** when offline or unconfigured—with a 1-click **刷新实时数据** action.
   - Always render an honest data freshness pill (`实时 (live)` / `缓存 (cached)` / `基线快照 (baseline)`). Never disguise static demo data as live telemetry.
5. **Domain-Native Commercial Visual Primitives & Real Data APIs (Zero Fake Schematic Drawings)**:
   - Match every domain data modality to its commercial interactive visual primitive defined in [references/visual-primitives.md](references/visual-primitives.md) (Real Leaflet Slippy Maps, Dual-Track Hydrographs + Residuals, Wind/Wave Compass Roses, Cyclone Tracks + Dual-Axis Intensity, Live Satellite Imagery, Vertical Depth Profiles & T-S Diagrams, Collision-Free Staggered Vertical Datum Rulers, Syntax Config Editors + Red/Amber/Green Rule Checklists).
   - **NEVER fake real-world geography or imagery with crude hand-drawn SVGs** (such as 6-point hand-sketched coastline polylines or synthetic radial-gradient cloud blobs). Use real installed libraries (`leaflet` is pre-installed in `codex-webui-lite`) backed by the host's CSP-safe cached proxies (`reads: ["map.tiles"]` → Esri World Ocean / Satellite / CARTO Voyager & Dark Matter; `reads: ["satellite.goes"]` → live NOAA GOES-19/18 imagery; `reads: ["coastal.stations", "coastal.readings"]` → real NOAA station catalogs & readings), with real bundled vector fallbacks (e.g. Natural Earth GeoJSON) underneath for offline resilience.
6. **Foolproof "傻瓜式" UX & Dual-Theme Craft**:
   - **3-second first-click affordance**: primary visual instrument above the fold; compact 1–2 row header; secondary parameters collapsed into an aligned drawer; KPI cards directly clickable to jump/filter.
   - **Plain domain language**: zero raw developer/protocol jargon (`rev 1`, `expectedRevision`, `payload`, `upsert`, `NaN`, `undefined`, `[object Object]`) and zero unrendered Markdown/LaTeX (`**bold**`, `$\Delta t$`) in visible copy.
   - **460px narrow + 760px wide × Light & Dark polish**: strong contrast in both themes, `tabular-nums`, `flex-shrink: 0` on tabs/cards so controls never crush below `28px`, zero horizontal overflow, zero clipped or overlapping SVG labels, and non-destructive inline error recovery on messy user inputs.

---

## 5-Stage Execution Procedure

### Stage 1 — Full Capability Introspection & Coverage Blueprint
1. Inspect the Step 1 Harness with `harnessgrad customize frontend inspect` (or read `agent-profile.json`, `harness.json`, `AGENTS.md`, `harnessgrad-plugins.json`, all `SKILL.md` files, and helper scripts).
2. Read [references/contract.md](references/contract.md) and check available host `data:read` providers in `codex-webui-lite/server/index.ts`.
3. Draft an explicit **Capability Coverage Matrix** before writing code:
   - Map every installed Skill & MCP server → target Workspace Tab → Visual Primitive → Local Tier-0 controls → Contextual Tier-1 Agent actions → Bidirectional Tier-2 Agent tool.
   - Explicitly note any capability requiring live network/MCP execution vs local browser computation.

### Stage 2 — Modular Architecture & Visual Design
Organize authored source cleanly under `src/domain/` (never cram a full multi-module workbench into one giant file):
- `src/domain/state.mjs` — unified `DomainStateEngine` (shared state, `revision`, `sourceMode`, `lastAgentChange`, subscriptions, undo/rollback).
- `src/domain/engines/*.mjs` — pure, unit-testable domain computation & parsers (numerical parity with Step 1 scripts, physics/statistics, config rule validators, greedy SVG label relaxation).
- `src/domain/views/*.mjs` — focused interactive view modules (one per workspace tab + SVG/Canvas/Leaflet renderers). **NEVER hand-code 6-point fake coastline polylines or synthetic radial-gradient satellite ovals**: for geospatial/ocean/weather/logistics views, bundle real `leaflet` with host-proxied real map tile APIs (`reads: ["map.tiles"]` → `./tiles/{ocean|ocean-ref|light|dark|satellite}/{z}/{x}/{y}.png`, plus real bundled Natural Earth polygons underneath for offline fallback) and real satellite imagery APIs (`reads: ["satellite.goes"]` → `./satellite/goes/{sector}/{band}.jpg`). Keep Leaflet instances persistent across re-renders so zoom/pan never flickers.
- `src/domain/copilot.mjs` — dynamic context-aware Co-Pilot action generator (adapts to active tab + selection + detected issues).
- `src/domain/tools.mjs` — Command-Registry & multi-module Agent tool handlers (`read` + `confirm` with `prepare`/`preview`/`apply` + `expectedRevision` validation).
- `src/domain/domain.mjs` & `src/domain/styles.css` — shell, segmented tabs, HITL diff/approval dialog, toast/update banner, light/dark tokens.

### Stage 3 — Generate, Build & Verify Package
Run from the `codex-webui-lite` root:
```bash
node --import tsx skills/codex-workbench-sidebar/scripts/sidebar.ts generate \
  <interface.json> <source-dir> <output-dir>
```
On subsequent edits inside `<output-dir>/src/domain/`:
```bash
node --import tsx skills/codex-workbench-sidebar/scripts/sidebar.ts build <output-dir>
```
Confirm `plugin.json` declares `format: "domain-workbench.v1"`, all required `permissions`, full `results` subscriptions (up to 32 MCP servers), `reads` (when using verified host providers), `artifacts`, `tools`, `toolInstructions`, and `followsSessionApproval: true`.

### Stage 4 — Multi-Tab Headless Browser Visual & Interactive QA
**Do NOT stop when `sidebar.ts build` compiles!** Run the real sandboxed-iframe browser QA probe across EVERY SINGLE TAB:
```bash
node --import tsx skills/codex-workbench-sidebar/scripts/sidebar.ts qa <output-dir> --strict --out <qa-dir>
```
What `sidebar.ts qa` automatically verifies:
- Real CSP & opaque sandbox iframe mount + `workbench:ready` + `tools-ready` handshake;
- Zero uncaught JS exceptions, zero `console.error`, zero failed asset requests;
- **Every single `[role="tab"]` workspace visited, measured, and screenshotted** (`tab-01-*.png`, `tab-02-*.png`, ...), PLUS `01-narrow-light.png` (460px), `02-narrow-dark.png` (460px), `03-wide-light.png` (760px), `04-scrolled-light.png`, `05-after-clicks.png`;
- Exploratory user clicks (testing contextual Co-Pilot draft insertion, SVG markers, KPI filters, tab switches, settings drawers);
- Every declared `access: "read"` tool probed over the live `MessageChannel`.

### Stage 5 — Self-Directed Visual Inspection & Refinement Loop
1. Read `<qa-dir>/qa-report.json` AND **visually inspect EVERY SINGLE rendered PNG screenshot** (every tab + narrow light/dark + wide + scrolled + after-clicks).
2. Audit against [references/production-checklist.md](references/production-checklist.md) as a first-time non-expert user:
   - Is every tab rich, legible, visually balanced, and immediately obvious to click?
   - Any cramped labels, overlapping SVG ticks, clipped controls, dull dark-mode contrast, awkward line wraps, or developer jargon?
   - Does clicking around feel smooth, responsive, and unbreakable?
3. Fix every flaw found, run `sidebar.ts build`, re-run `sidebar.ts qa --strict`, and re-inspect the updated PNGs.
4. Repeat naturally until `qa-report.json` passes strictly (`status: "pass"`, 0 `hardFailures`, 0 `warnings`) AND every single tab screenshot genuinely looks like a shipped commercial product.
5. Add unit tests verifying parity with any Step 1 reference scripts, edge-case parser resilience, config/domain engines, and strict `runWorkbenchQa` pass.

---

## Reference Library
- **Bridge, Manifest & Installer Contract**: [references/contract.md](references/contract.md)
- **Data Modality → Commercial Visual Primitive Matrix**: [references/visual-primitives.md](references/visual-primitives.md)
- **Production QA Gates & Anti-Pattern Redlines**: [references/production-checklist.md](references/production-checklist.md)
