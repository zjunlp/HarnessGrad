# End-to-End Domain Agent + Domain Frontend Integration

This guide documents the two-step workflow connecting HarnessGrad's **domain agent customization** (`harnessgrad customize workflow`) with **`codex-webui-lite`** right-hand interactive domain workbenches (`domain-workbench.v1`).

## Architecture Overview

1. **Step 1 — Domain Agent Customization (`harnessgrad customize workflow`)**
   - Optimizes a prepared Codex Base Harness on development tasks via plugin changes (`skill`, `mcp`, etc.) and freezes the statistically accepted candidate (`<run-dir>/state.json` with `stage = "frozen"` and `<run-dir>/versions/<adopted>/`).
2. **Step 2 — Domain Frontend Customization & Launch (`harnessgrad customize frontend`)**
   - **`inspect`**: Extracts a public Domain Agent Profile (`harnessgrad.domain-frontend-profile.v1`) from the frozen run or standalone Codex candidate (installed Skills, MCP servers, `AGENTS.md` excerpt, domain goal, public task shapes, and recommended workbench pattern). Private validation prompts, reference answers, and credentials are never included.
   - **`generate`**: Builds and verifies a `domain-workbench.v1` sidebar package through `codex-webui-lite/skills/codex-workbench-sidebar/scripts/sidebar.ts`:
     - `--mode scaffold` (default, deterministic/offline): generates an interactive domain workspace tailored to the candidate's Skills, MCP servers (using per-server `tool: "*"` wildcard subscriptions), structured answer artifacts (`domain-artifact` / `domain-table`), and revision-checked Codex dynamic tools (`read` + `confirm`).
     - `--mode codex`: invokes `codex exec` with `$codex-workbench-sidebar` (`SKILL.md` + `references/contract.md`) and `agent-profile.json` to author a commercial-grade, foolproof domain UI, autonomously running `sidebar.ts qa` to inspect rendered Retina screenshots (460px/760px × light/dark) and exploratory user clicks and iterating until visual, interactive, and `sidebar.ts verify` checks pass cleanly.
   - **`qa`**: Runs the headless-browser visual & interactive QA probe (`sidebar.ts qa`) inside the real sandboxed CSP iframe & `MessageChannel` bridge, verifying handshake, zero runtime errors, layout/overflow/contrast, exploratory clicks, draft insertion, and read-tool roundtrips while saving Retina PNG screenshots + `qa-report.json`.
   - **`prepare`**: Materializes the frozen Codex candidate into an isolated `CODEX_HOME` (`<workspace>/codex-home/`):
     - Stages candidate-owned `AGENTS.md`, `config.toml` (`${HARNESS_ROOT}` expanded), `skills/`, `plugins/`, and `harnessgrad-plugins.json` MCP server declarations;
     - Registers and activates candidate-local Codex marketplaces (`plugins/.harnessgrad-marketplaces/`);
     - Copies non-conflicting user auth/provider settings from `--auth-from` (default `${CODEX_HOME:-~/.codex}`) without modifying the user's original home or leaking secrets into receipts;
     - Installs the generated `domain-workbench.v1` package into `<workspace>/codex-home/web-ui/workbenches/` as the default workbench.
   - **`serve`**: Launches `codex-webui-lite` (`node dist-server/index.js`) bound to the isolated `CODEX_HOME`, `CODEX_WEB_WORKBENCH_DIR`, and `CODEX_BIN`, printing a direct URL `http://127.0.0.1:<port>/?workbench=<id>@<version>`.

## Prerequisites

Build `codex-webui-lite` once before launching a live domain WebUI:

```bash
npm --prefix codex-webui-lite ci
npm --prefix codex-webui-lite run build
```

## CLI Usage

### One-command Two-Step Pipeline

Run Step 1 (or reuse an already-frozen `--run-dir`) and immediately run Step 2:

```bash
python3 -m harnessgrad.cli customize frontend pipeline \
  --run-dir /absolute/path/outside-checkout/domain-run-001 \
  --config /absolute/path/task.json \
  --env-file /absolute/path/HarnessGrad/.env \
  --mode codex \
  --serve
```

To run Step 2 against an already-frozen run (fast deterministic scaffold):

```bash
python3 -m harnessgrad.cli customize frontend pipeline \
  --run-dir /absolute/path/outside-checkout/domain-run-001 \
  --mode scaffold \
  --serve
```

### Step-by-Step Subcommands

```bash
# 1. Inspect the frozen domain agent into a public profile
python3 -m harnessgrad.cli customize frontend inspect \
  --run-dir /absolute/path/domain-run-001 \
  --output /tmp/agent-profile.json

# 2. Generate and verify the domain-workbench.v1 sidebar package
python3 -m harnessgrad.cli customize frontend generate \
  --run-dir /absolute/path/domain-run-001 \
  --output /tmp/domain-run-001-frontend/workbench/my-domain \
  --mode scaffold

# 2.5 (Optional) Run headless-browser visual & interactive QA (Retina screenshots + qa-report.json)
python3 -m harnessgrad.cli customize frontend qa \
  --workbench /tmp/domain-run-001-frontend/workbench/my-domain \
  --out /tmp/domain-run-001-qa --strict

# 3. Materialize isolated CODEX_HOME and install the workbench
python3 -m harnessgrad.cli customize frontend prepare \
  --run-dir /absolute/path/domain-run-001 \
  --workspace /tmp/domain-run-001-frontend \
  --workbench /tmp/domain-run-001-frontend/workbench/my-domain

# 4. Launch codex-webui-lite bound to that isolated domain agent
python3 -m harnessgrad.cli customize frontend serve \
  --workspace /tmp/domain-run-001-frontend
```

Standalone Codex candidate directories work the same way by passing `--candidate /path/to/codex-candidate` instead of `--run-dir`.

## Console Integration

In HarnessGrad Console (`/domain.html`), once a domain run reaches `stage = "frozen"`, open the **Deliverables** (`交付产物`) tab:

- **Step 2: Domain Frontend Workbench** (`DomainFrontendCard`) shows detected Skills, MCP servers, and recommended pattern.
- Select **Fast domain scaffold** or **Codex bespoke sidebar (`$codex-workbench-sidebar`)** and click **Generate workbench**.
- Once ready, click **Launch domain WebUI** to start an isolated loopback `codex-webui-lite` instance and open it directly at `http://127.0.0.1:<port>/?workbench=<id>@<version>`.

Console HTTP endpoints:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/domain/<id>/frontend` | Inspect frozen agent frontend profile, generation state, and live WebUI status |
| `POST /api/domain/<id>/frontend-generate` | Generate `domain-workbench.v1` (`{"mode": "scaffold" \| "codex"}`) and prepare isolated `CODEX_HOME` |
| `POST /api/domain/<id>/frontend-launch` | Launch `codex-webui-lite` bound to `<run>/frontend` on a loopback port |
| `POST /api/domain/<id>/frontend-stop` | Stop the `codex-webui-lite` process owned by this Console run |

## Scope & Current Boundaries

- Native hosting in `codex-webui-lite` requires a **Codex** base harness (`external_adapter = "codex"`). Non-Codex adapters (OpenCode, Hermes, MiniAgent Python tools/hooks) require a separate runtime adapter.
- Generated `results` subscriptions support `{ "server": "<mcp>", "tool": "*" }` for structured MCP results (`structuredContent`) and fenced JSON `artifacts` (`domain-artifact`, `domain-table`). Custom host-side desktop runtimes (such as `runtime:blender`) still require explicit host adapters in `codex-webui-lite/server/`.
