"""Generate and verify domain-workbench.v1 packages from a Domain Agent Profile."""
from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from .profile import default_webui_root

_VERSION_RE = re.compile(r'^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$')


def _sidebar_script(webui_root: Path) -> Path:
    script = webui_root / 'skills' / 'codex-workbench-sidebar' / 'scripts' / 'sidebar.ts'
    if not script.is_file():
        raise FileNotFoundError(f'codex-workbench-sidebar generator not found: {script}')
    return script


def _node_env() -> dict[str, str]:
    import os
    return dict(os.environ)


def _run_sidebar_cli(webui_root: Path, args: list[str], *, timeout: int = 180) -> subprocess.CompletedProcess[str]:
    script = _sidebar_script(webui_root)
    cmd = ['node', '--import', 'tsx', str(script), *args]
    proc = subprocess.run(
        cmd,
        cwd=str(webui_root),
        env=_node_env(),
        capture_output=True,
        text=True,
        encoding='utf-8',
        errors='replace',
        timeout=timeout,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or '').strip()
        raise RuntimeError(f'sidebar.ts {args[0]} failed (exit {proc.returncode}): {detail}')
    return proc


def verify_workbench(package_dir: Path, *, webui_root: Path | None = None) -> dict:
    """Verify a domain-workbench.v1 package using the real codex-webui-lite installer."""
    webui = Path(webui_root).resolve() if webui_root else default_webui_root()
    package_dir = Path(package_dir).resolve()
    proc = _run_sidebar_cli(webui, ['verify', str(package_dir)])
    manifest = json.loads((package_dir / 'plugin.json').read_text(encoding='utf-8'))
    return {
        'verified': True,
        'package_dir': str(package_dir),
        'key': f"{manifest['id']}@{manifest['version']}",
        'id': manifest['id'],
        'version': manifest['version'],
        'title': manifest['title'],
        'output': (proc.stdout or '').strip(),
    }


def build_scaffold_interface(profile: dict, *, version: str = '0.1.0') -> dict:
    """Derive a domain-workbench.v1 authoring spec from an inspected Domain Agent Profile."""
    if not _VERSION_RE.fullmatch(version):
        raise ValueError(f'Invalid semantic version: {version}')

    rec = profile['recommendation']
    prefix = rec['tool_prefix']
    title = rec['title']
    goal = (profile.get('run') or {}).get('goal') or f'Interactive workspace for {title}'
    skills = profile.get('skills') or []
    mcps = profile.get('mcp_servers') or []

    inspect_tool = f'{prefix}_inspect_workspace'
    upsert_tool = f'{prefix}_upsert_record'
    remove_tool = f'{prefix}_remove_record'

    tools = [
        {
            'name': inspect_tool,
            'description': (
                f'Inspect the live {title} sidebar workspace, including the current revision, '
                'selected item, workspace records, subscribed MCP results, and structured artifacts.'
            ),
            'access': 'read',
            'inputSchema': {
                'type': 'object',
                'additionalProperties': False,
                'properties': {
                    'scope': {'type': 'string', 'enum': ['selection', 'workspace']},
                    'recordId': {'type': 'string', 'maxLength': 120},
                    'limit': {'type': 'integer', 'minimum': 1, 'maximum': 30},
                },
            },
        },
        {
            'name': upsert_tool,
            'description': (
                f'Create or update a structured domain record in the live {title} sidebar workspace '
                'following the session approval mode. Pass expectedRevision from the latest inspection.'
            ),
            'access': 'confirm',
            'inputSchema': {
                'type': 'object',
                'additionalProperties': False,
                'properties': {
                    'expectedRevision': {'type': 'integer', 'minimum': 0},
                    'summary': {'type': 'string', 'minLength': 1, 'maxLength': 240},
                    'record': {
                        'type': 'object',
                        'additionalProperties': False,
                        'properties': {
                            'id': {'type': 'string', 'minLength': 1, 'maxLength': 80},
                            'title': {'type': 'string', 'minLength': 1, 'maxLength': 160},
                            'kind': {'type': 'string', 'maxLength': 64},
                            'status': {'type': 'string', 'maxLength': 64},
                            'notes': {'type': 'string', 'maxLength': 2000},
                            'metrics': {'type': 'object', 'additionalProperties': True},
                            'tags': {
                                'type': 'array',
                                'maxItems': 12,
                                'items': {'type': 'string', 'maxLength': 48},
                            },
                        },
                        'required': ['id', 'title'],
                    },
                },
                'required': ['expectedRevision', 'summary', 'record'],
            },
        },
        {
            'name': remove_tool,
            'description': (
                f'Remove a domain record by ID from the live {title} sidebar workspace '
                'following the session approval mode. Pass expectedRevision from the latest inspection.'
            ),
            'access': 'confirm',
            'inputSchema': {
                'type': 'object',
                'additionalProperties': False,
                'properties': {
                    'expectedRevision': {'type': 'integer', 'minimum': 0},
                    'summary': {'type': 'string', 'minLength': 1, 'maxLength': 240},
                    'recordId': {'type': 'string', 'minLength': 1, 'maxLength': 80},
                },
                'required': ['expectedRevision', 'summary', 'recordId'],
            },
        },
    ]

    skill_names = ', '.join(item['name'] for item in skills[:8]) or 'none'
    mcp_names = ', '.join(item['name'] for item in mcps[:8]) or 'none'
    tool_instructions = (
        f'You are paired with the {title} right-hand domain workbench. '
        f'Domain goal: {goal[:400]}. '
        f'Installed domain skills: {skill_names}. Connected MCP servers: {mcp_names}. '
        f'Before editing the sidebar, call {inspect_tool} to read the current selection and revision. '
        f'Use {upsert_tool} or {remove_tool} with expectedRevision to update workspace records. '
        'When presenting structured summaries or tables in your final reply, you may also include a '
        'fenced ```domain-artifact or ```domain-table JSON block so the sidebar renders it directly.'
    )[:3900]

    spec: dict = {
        'id': rec['workbench_id'],
        'version': version,
        'title': title,
        'permissions': list(rec['permissions']),
        'artifacts': list(rec['artifacts']),
        'tools': tools,
        'toolInstructions': tool_instructions,
    }
    if rec['results']:
        spec['results'] = list(rec['results'])
    return spec


def _render_domain_css() -> str:
    return """\
:root {
  --bg: #f6f7f9;
  --surface: #ffffff;
  --surface-muted: #f0f2f6;
  --border: #dcdfe6;
  --text: #18202c;
  --muted: #5a6578;
  --accent: #2563eb;
  --accent-soft: #e8f0fe;
  --ok: #15803d;
  --ok-soft: #dcfce7;
  --warn: #b45309;
  --warn-soft: #fef3c7;
  --danger: #b91c1c;
  --danger-soft: #fee2e2;
  --radius: 10px;
}

:root[data-theme="dark"] {
  --bg: #11161f;
  --surface: #18202d;
  --surface-muted: #1f2938;
  --border: #2c384b;
  --text: #edf2f7;
  --muted: #98a6bc;
  --accent: #60a5fa;
  --accent-soft: #1b2f4d;
  --ok: #4ade80;
  --ok-soft: #133122;
  --warn: #fbbf24;
  --warn-soft: #382a10;
  --danger: #f87171;
  --danger-soft: #3a181c;
}

* { box-sizing: border-box; }
html, body, #workbench {
  margin: 0;
  height: 100%;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  line-height: 1.45;
}

.dw-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

.dw-header {
  padding: 12px 14px 10px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dw-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.dw-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.dw-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.dw-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: var(--surface-muted);
  color: var(--muted);
  border: 1px solid var(--border);
}

.dw-badge--ok { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
.dw-badge--warn { background: var(--warn-soft); color: var(--warn); border-color: transparent; }

.dw-goal {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  overflow-wrap: anywhere;
}

.dw-tabs {
  display: flex;
  gap: 4px;
  padding: 8px 14px 0;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
}

.dw-tab {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-weight: 500;
  padding: 6px 10px 8px;
  border-bottom: 2px solid transparent;
  cursor: pointer;
  white-space: nowrap;
}

.dw-tab[aria-selected="true"] {
  color: var(--accent);
  border-bottom-color: var(--accent);
}

.dw-body {
  flex: 1;
  overflow-y: auto;
  padding: 12px 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dw-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dw-card--confirm {
  border-color: var(--warn);
  background: var(--warn-soft);
}

.dw-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.dw-section-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.dw-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dw-btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: 7px;
  padding: 5px 10px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.dw-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.dw-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.dw-btn--primary { background: var(--accent); color: #fff; border-color: var(--accent); }
.dw-btn--primary:hover:not(:disabled) { filter: brightness(1.06); color: #fff; }
.dw-btn--danger { color: var(--danger); border-color: var(--danger); background: var(--danger-soft); }

.dw-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dw-record {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 9px 10px;
  background: var(--surface-muted);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dw-record[data-selected="true"] {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.dw-record-meta {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--muted);
}

.dw-form {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dw-input, .dw-textarea {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg);
  color: var(--text);
  padding: 6px 8px;
  font: inherit;
}

.dw-pre {
  margin: 0;
  padding: 8px;
  border-radius: 7px;
  background: var(--bg);
  border: 1px solid var(--border);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 240px;
  overflow-y: auto;
}

.dw-table-wrap { overflow-x: auto; }
.dw-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.dw-table th, .dw-table td {
  border: 1px solid var(--border);
  padding: 5px 7px;
  text-align: left;
  vertical-align: top;
}
.dw-table th { background: var(--surface-muted); font-weight: 600; }

.dw-muted { color: var(--muted); font-size: 12px; margin: 0; }
.dw-toast {
  font-size: 11px;
  color: var(--accent);
}
"""


def _render_domain_mjs(profile: dict, interface_spec: dict) -> str:
    seed = {
        'id': interface_spec['id'],
        'title': interface_spec['title'],
        'toolPrefix': profile['recommendation']['tool_prefix'],
        'pattern': profile['recommendation']['pattern'],
        'goal': (profile.get('run') or {}).get('goal') or '',
        'candidateName': profile['candidate'].get('name') or 'codex',
        'candidateSha': (profile['candidate'].get('sha256') or '')[:12],
        'skills': [
            {'name': s['name'], 'description': s.get('description') or '', 'pluginRef': s.get('plugin_ref')}
            for s in (profile.get('skills') or [])
        ],
        'mcpServers': [
            {'name': m['name'], 'transport': m.get('transport') or 'stdio', 'pluginRef': m.get('plugin_ref')}
            for m in (profile.get('mcp_servers') or [])
        ],
        'quickActions': profile['recommendation'].get('quick_actions') or [],
        'sampleTasks': (profile.get('run') or {}).get('sample_training_tasks') or [],
    }
    seed_json = json.dumps(seed, ensure_ascii=False, indent=2)

    return f"""\
import "./styles.css";

const PROFILE = {seed_json};

const TOOLS = {{
  inspect: `${{PROFILE.toolPrefix}}_inspect_workspace`,
  upsert: `${{PROFILE.toolPrefix}}_upsert_record`,
  remove: `${{PROFILE.toolPrefix}}_remove_record`,
}};

function el(tag, attrs = {{}}, ...children) {{
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {{
    if (value === undefined || value === null || value === false) continue;
    if (key === "className") node.className = value;
    else if (key.startsWith("on") && typeof value === "function")
      node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === "dataset" && typeof value === "object")
      Object.assign(node.dataset, value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }}
  for (const child of children.flat()) {{
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }}
  return node;
}}

function parseCsvRows(text) {{
  const lines = text.split(/\\r?\\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split(",").map((cell) => cell.trim());
  return lines.slice(1, 31).map((line, index) => {{
    const cells = line.split(",").map((cell) => cell.trim());
    const metrics = {{}};
    headers.forEach((h, i) => {{
      if (h) metrics[h] = cells[i] ?? "";
    }});
    return {{
      id: `csv-${{index + 1}}`,
      title: cells[0] || `Row ${{index + 1}}`,
      kind: "imported-csv",
      status: "loaded",
      notes: "",
      metrics,
      tags: ["csv"],
      updatedAt: new Date().toISOString(),
    }};
  }});
}}

export async function createWorkbench(root, bridge) {{
  const state = {{
    revision: 0,
    connected: false,
    draftAvailable: false,
    activeTab: PROFILE.mcpServers.length ? "records" : "workspace",
    selectedId: null,
    records: [],
    mcpResults: [],
    artifacts: [],
    pendingConfirm: null,
    statusMessage: "",
  }};

  let renderScheduled = false;
  function scheduleRender() {{
    if (renderScheduled) return;
    renderScheduled = true;
    queueMicrotask(() => {{
      renderScheduled = false;
      render();
    }});
  }}

  function setStatus(message) {{
    state.statusMessage = message;
    scheduleRender();
  }}

  function selectedRecord() {{
    return state.records.find((item) => item.id === state.selectedId) || null;
  }}

  function upsertRecordLocal(raw) {{
    const next = {{
      id: String(raw.id).trim(),
      title: String(raw.title).trim(),
      kind: raw.kind ? String(raw.kind) : "domain-item",
      status: raw.status ? String(raw.status) : "active",
      notes: raw.notes ? String(raw.notes) : "",
      metrics: raw.metrics && typeof raw.metrics === "object" ? raw.metrics : {{}},
      tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
      updatedAt: new Date().toISOString(),
    }};
    const idx = state.records.findIndex((item) => item.id === next.id);
    const action = idx >= 0 ? "updated" : "created";
    if (idx >= 0) state.records[idx] = next;
    else state.records.unshift(next);
    state.selectedId = next.id;
    state.revision += 1;
    scheduleRender();
    return {{ action, record: next, revision: state.revision }};
  }}

  function removeRecordLocal(recordId) {{
    const idx = state.records.findIndex((item) => item.id === recordId);
    if (idx < 0) throw new Error(`Record not found: ${{recordId}}`);
    state.records.splice(idx, 1);
    if (state.selectedId === recordId) state.selectedId = state.records[0]?.id ?? null;
    state.revision += 1;
    scheduleRender();
    return {{ removedId: recordId, revision: state.revision }};
  }}

  async function sendDraft(text) {{
    const accepted = await bridge.insertDraft(text);
    setStatus(accepted ? "Inserted prompt into chat composer." : "Chat composer is currently unavailable.");
  }}

  function renderConfirmation() {{
    const pending = state.pendingConfirm;
    if (!pending) return null;
    const {{ preview, resolve }} = pending;
    return el(
      "section",
      {{ className: "dw-card dw-card--confirm", role: "alertdialog", "aria-label": "Confirm workspace edit" }},
      el("div", {{ className: "dw-card-head" }},
        el("h3", {{ className: "dw-section-title" }}, `Confirm: ${{preview.summary || preview.operation}}`),
        el("span", {{ className: "dw-badge dw-badge--warn" }}, `rev ${{preview.expectedRevision}}`),
      ),
      el("pre", {{ className: "dw-pre" }}, JSON.stringify(preview.payload, null, 2)),
      el("div", {{ className: "dw-actions" }},
        el("button", {{ className: "dw-btn dw-btn--primary", type: "button", onClick: () => resolve(true) }}, "Approve change"),
        el("button", {{ className: "dw-btn dw-btn--danger", type: "button", onClick: () => resolve(false) }}, "Decline"),
      ),
    );
  }}

  function renderWorkspaceTab() {{
    const frag = [];
    if (PROFILE.quickActions.length) {{
      frag.push(
        el("section", {{ className: "dw-card" }},
          el("h3", {{ className: "dw-section-title" }}, "Domain Quick Actions"),
          el("p", {{ className: "dw-muted" }}, "Prefill the Codex composer with domain actions grounded in the current selection."),
          el("div", {{ className: "dw-actions" }},
            PROFILE.quickActions.map((act) =>
              el("button", {{
                type: "button",
                className: "dw-btn",
                disabled: !state.draftAvailable,
                onClick: () => {{
                  const sel = selectedRecord();
                  const ctx = sel ? `\\nSelected workspace item: ${{sel.id}} (${{sel.title}}), revision=${{state.revision}}.` : "";
                  void sendDraft(`${{act.prompt}}${{ctx}}`);
                }},
              }}, act.label),
            ),
          ),
        ),
      );
    }}

    frag.push(
      el("section", {{ className: "dw-card" }},
        el("h3", {{ className: "dw-section-title" }}, `Installed Skills (${{PROFILE.skills.length}})`),
        PROFILE.skills.length
          ? el("div", {{ className: "dw-list" }},
              PROFILE.skills.map((skill) =>
                el("div", {{ className: "dw-record" }},
                  el("strong", {{}}, skill.name),
                  skill.description ? el("p", {{ className: "dw-muted" }}, skill.description) : null,
                  skill.pluginRef ? el("span", {{ className: "dw-record-meta" }}, skill.pluginRef) : null,
                ),
              ),
            )
          : el("p", {{ className: "dw-muted" }}, "No packaged skills declared in this candidate."),
      ),
    );

    if (PROFILE.mcpServers.length) {{
      frag.push(
        el("section", {{ className: "dw-card" }},
          el("h3", {{ className: "dw-section-title" }}, `Connected MCP Servers (${{PROFILE.mcpServers.length}})`),
          el("div", {{ className: "dw-list" }},
            PROFILE.mcpServers.map((srv) =>
              el("div", {{ className: "dw-record" }},
                el("strong", {{}}, srv.name),
                el("span", {{ className: "dw-record-meta" }}, `${{srv.transport}}${{srv.pluginRef ? " · " + srv.pluginRef : ""}}`),
              ),
            ),
          ),
        ),
      );
    }}
    return frag;
  }}

  function renderRecordsTab() {{
    const titleInput = el("input", {{ className: "dw-input", placeholder: "New record title (e.g. Station 9414290 QC)" }});
    const notesInput = el("textarea", {{ className: "dw-textarea", rows: 2, placeholder: "Optional notes or parameters" }});
    const fileInput = el("input", {{
      type: "file",
      accept: ".json,.csv,application/json,text/csv",
      style: "display:none",
      onChange: async (event) => {{
        const file = event.target.files?.[0];
        if (!file) return;
        const text = await file.text();
        try {{
          if (file.name.toLowerCase().endsWith(".csv")) {{
            const rows = parseCsvRows(text);
            rows.forEach((row) => upsertRecordLocal(row));
            setStatus(`Imported ${{rows.length}} CSV row(s) into workspace.`);
          }} else {{
            const parsed = JSON.parse(text);
            const list = Array.isArray(parsed) ? parsed : [parsed];
            list.slice(0, 30).forEach((item, idx) => {{
              upsertRecordLocal({{
                id: item.id || `import-${{Date.now()}}-${{idx + 1}}`,
                title: item.title || item.name || file.name,
                kind: item.kind || "imported-json",
                status: item.status || "loaded",
                notes: item.notes || "",
                metrics: typeof item === "object" && item ? item : {{ value: item }},
              }});
            }});
            setStatus(`Imported JSON from ${{file.name}}.`);
          }}
        }} catch (err) {{
          setStatus(`Import failed: ${{err instanceof Error ? err.message : String(err)}}`);
        }}
        fileInput.value = "";
      }},
    }});

    const sel = selectedRecord();
    const sections = [
      el("section", {{ className: "dw-card" }},
        el("div", {{ className: "dw-card-head" }},
          el("h3", {{ className: "dw-section-title" }}, `Workspace Objects (${{state.records.length}})`),
          el("div", {{ className: "dw-actions" }},
            el("button", {{ className: "dw-btn", type: "button", onClick: () => fileInput.click() }}, "Import JSON/CSV"),
            fileInput,
          ),
        ),
        el("form", {{
          className: "dw-form",
          onSubmit: (event) => {{
            event.preventDefault();
            const title = titleInput.value.trim();
            if (!title) return;
            const id = `item-${{state.records.length + 1}}`;
            upsertRecordLocal({{ id, title, notes: notesInput.value.trim() }});
            titleInput.value = "";
            notesInput.value = "";
          }},
        }},
          titleInput,
          notesInput,
          el("div", {{ className: "dw-actions" }},
            el("button", {{ className: "dw-btn dw-btn--primary", type: "submit" }}, "Add Object"),
            sel
              ? el("button", {{
                  className: "dw-btn",
                  type: "button",
                  disabled: !state.draftAvailable,
                  onClick: () => void sendDraft(
                    `Inspect workspace object \\`${{sel.id}}\\` (${{sel.title}}, revision=${{state.revision}}) using ${{TOOLS.inspect}} and propose domain updates.`,
                  ),
                }}, `Cite ${{sel.id}} in chat`)
              : null,
          ),
        ),
        state.records.length
          ? el("div", {{ className: "dw-list" }},
              state.records.map((rec) =>
                el("div", {{
                  className: "dw-record",
                  dataset: {{ selected: String(rec.id === state.selectedId) }},
                  onClick: () => {{
                    state.selectedId = rec.id;
                    scheduleRender();
                  }},
                }},
                  el("div", {{ className: "dw-card-head" }},
                    el("strong", {{}}, `${{rec.id}} · ${{rec.title}}`),
                    el("span", {{ className: "dw-badge" }}, rec.status),
                  ),
                  rec.notes ? el("p", {{ className: "dw-muted" }}, rec.notes) : null,
                  el("div", {{ className: "dw-record-meta" }},
                    el("span", {{}}, rec.kind),
                    ...(rec.tags || []).map((tag) => el("span", {{}}, `#${{tag}}`)),
                  ),
                ),
              ),
            )
          : el("p", {{ className: "dw-muted" }}, "No objects yet. Add/import one here or ask Codex to populate the sidebar."),
      ),
    ];

    if (sel) {{
      sections.push(
        el("section", {{ className: "dw-card" }},
          el("div", {{ className: "dw-card-head" }},
            el("h3", {{ className: "dw-section-title" }}, `Selected: ${{sel.id}}`),
            el("button", {{
              className: "dw-btn dw-btn--danger",
              type: "button",
              onClick: () => removeRecordLocal(sel.id),
            }}, "Delete"),
          ),
          el("pre", {{ className: "dw-pre" }}, JSON.stringify(sel, null, 2)),
        ),
      );
    }}
    return sections;
  }}

  function renderLiveFeedTab() {{
    const sections = [];
    sections.push(
      el("section", {{ className: "dw-card" }},
        el("h3", {{ className: "dw-section-title" }}, `Subscribed MCP Results (${{state.mcpResults.length}})`),
        state.mcpResults.length
          ? el("div", {{ className: "dw-list" }},
              state.mcpResults.map((item) =>
                el("div", {{ className: "dw-record" }},
                  el("div", {{ className: "dw-card-head" }},
                    el("strong", {{}}, `${{item.server}} · ${{item.tool}}`),
                    el("button", {{
                      className: "dw-btn",
                      type: "button",
                      disabled: !state.draftAvailable,
                      onClick: () => void sendDraft(
                        `Analyze the latest MCP result from ${{item.server}}.${{item.tool}} (call ${{item.id}}) and summarize actionable findings.`,
                      ),
                    }}, "Follow up"),
                  ),
                  el("pre", {{ className: "dw-pre" }}, JSON.stringify(item.data, null, 2)),
                ),
              ),
            )
          : el("p", {{ className: "dw-muted" }}, "Waiting for structured MCP tool results from Codex turns."),
      ),
    );

    sections.push(
      el("section", {{ className: "dw-card" }},
        el("h3", {{ className: "dw-section-title" }}, `Structured Artifacts (${{state.artifacts.length}})`),
        state.artifacts.length
          ? el("div", {{ className: "dw-list" }},
              state.artifacts.map((art) => {{
                const rows = Array.isArray(art.data)
                  ? art.data
                  : Array.isArray(art.data?.rows)
                    ? art.data.rows
                    : null;
                let content;
                if (rows && rows.length && typeof rows[0] === "object" && rows[0] !== null) {{
                  const cols = Object.keys(rows[0]).slice(0, 8);
                  content = el("div", {{ className: "dw-table-wrap" }},
                    el("table", {{ className: "dw-table" }},
                      el("thead", {{}}, el("tr", {{}}, cols.map((c) => el("th", {{}}, c)))),
                      el("tbody", {{}},
                        rows.slice(0, 25).map((r) =>
                          el("tr", {{}}, cols.map((c) => el("td", {{}}, String(r[c] ?? "")))),
                        ),
                      ),
                    ),
                  );
                }} else {{
                  content = el("pre", {{ className: "dw-pre" }}, JSON.stringify(art.data, null, 2));
                }}
                return el("div", {{ className: "dw-record" }},
                  el("strong", {{}}, `${{art.format}} (${{art.id}})`),
                  content,
                );
              }}),
            )
          : el("p", {{ className: "dw-muted" }}, "Ask Codex to output a ```domain-artifact or ```domain-table JSON block."),
      ),
    );
    return sections;
  }}

  function render() {{
    const tabs = [
      ["records", `Objects (${{state.records.length}})`],
      ["feed", `MCP & Artifacts (${{state.mcpResults.length + state.artifacts.length}})`],
      ["workspace", "Capabilities"],
    ];

    const shell = el("div", {{ className: "dw-shell" }},
      el("header", {{ className: "dw-header" }},
        el("div", {{ className: "dw-title-row" }},
          el("h2", {{ className: "dw-title" }}, PROFILE.title),
          el("div", {{ className: "dw-badges" }},
            el("span", {{ className: state.connected ? "dw-badge dw-badge--ok" : "dw-badge" }},
              state.connected ? "Agent tools connected" : "Standby",
            ),
            el("span", {{ className: "dw-badge" }}, `rev ${{state.revision}}`),
          ),
        ),
        PROFILE.goal ? el("p", {{ className: "dw-goal" }}, PROFILE.goal.slice(0, 240)) : null,
        state.statusMessage ? el("span", {{ className: "dw-toast", role: "status" }}, state.statusMessage) : null,
      ),
      el("nav", {{ className: "dw-tabs", role: "tablist" }},
        tabs.map(([id, label]) =>
          el("button", {{
            type: "button",
            role: "tab",
            className: "dw-tab",
            "aria-selected": String(state.activeTab === id),
            onClick: () => {{
              state.activeTab = id;
              scheduleRender();
            }},
          }}, label),
        ),
      ),
      el("main", {{ className: "dw-body" }},
        renderConfirmation(),
        ...(state.activeTab === "records"
          ? renderRecordsTab()
          : state.activeTab === "feed"
            ? renderLiveFeedTab()
            : renderWorkspaceTab()),
      ),
    );
    root.replaceChildren(shell);
  }}

  render();

  return {{
    tools: {{
      [TOOLS.inspect]: async (args = {{}}) => {{
        const limit = Math.min(30, Math.max(1, Number(args.limit || 20)));
        const direct = args.recordId
          ? state.records.find((item) => item.id === args.recordId) || null
          : null;
        return {{
          domain: PROFILE.title,
          workbenchId: PROFILE.id,
          revision: state.revision,
          selectedId: state.selectedId,
          selectedRecord: direct || selectedRecord(),
          records: args.scope === "selection" ? (selectedRecord() ? [selectedRecord()] : []) : state.records.slice(0, limit),
          totalRecords: state.records.length,
          mcpResults: state.mcpResults.slice(0, 8),
          artifacts: state.artifacts.slice(0, 6),
        }};
      }},
      [TOOLS.upsert]: {{
        async prepare(args) {{
          if (args.expectedRevision !== state.revision) {{
            throw new Error(
              `Stale revision: expected ${{args.expectedRevision}}, current is ${{state.revision}}. Inspect workspace again.`,
            );
          }}
          const existing = state.records.find((item) => item.id === args.record.id) || null;
          return {{
            preview: {{
              operation: existing ? "update_record" : "create_record",
              summary: args.summary,
              expectedRevision: args.expectedRevision,
              payload: {{ before: existing, after: args.record }},
            }},
            async apply() {{
              if (args.expectedRevision !== state.revision) {{
                throw new Error(
                  `Stale revision at commit: expected ${{args.expectedRevision}}, current is ${{state.revision}}.`,
                );
              }}
              return upsertRecordLocal(args.record);
            }},
          }};
        }},
      }},
      [TOOLS.remove]: {{
        async prepare(args) {{
          if (args.expectedRevision !== state.revision) {{
            throw new Error(
              `Stale revision: expected ${{args.expectedRevision}}, current is ${{state.revision}}. Inspect workspace again.`,
            );
          }}
          const existing = state.records.find((item) => item.id === args.recordId);
          if (!existing) throw new Error(`Record not found: ${{args.recordId}}`);
          return {{
            preview: {{
              operation: "remove_record",
              summary: args.summary,
              expectedRevision: args.expectedRevision,
              payload: {{ removing: existing }},
            }},
            async apply() {{
              if (args.expectedRevision !== state.revision) {{
                throw new Error(
                  `Stale revision at commit: expected ${{args.expectedRevision}}, current is ${{state.revision}}.`,
                );
              }}
              return removeRecordLocal(args.recordId);
            }},
          }};
        }},
      }},
    }},
    confirm(preview, {{ signal }}) {{
      return new Promise((resolve) => {{
        const finish = (accepted) => {{
          signal?.removeEventListener("abort", onAbort);
          state.pendingConfirm = null;
          scheduleRender();
          resolve(accepted);
        }};
        const onAbort = () => finish(false);
        signal?.addEventListener("abort", onAbort, {{ once: true }});
        state.pendingConfirm = {{ preview, resolve: finish }};
        scheduleRender();
      }});
    }},
    onContext(context) {{
      state.draftAvailable = context.draftAvailable === true;
      state.mcpResults = Array.isArray(context.results) ? context.results : [];
      state.artifacts = Array.isArray(context.artifacts) ? context.artifacts : [];
      scheduleRender();
    }},
    onConnection(connected) {{
      state.connected = connected === true;
      scheduleRender();
    }},
  }};
}}
"""


def qa_workbench(
    package_dir: Path,
    *,
    out_dir: Path | None = None,
    strict: bool = False,
    browser_path: str | None = None,
    webui_root: Path | None = None,
    timeout: int = 120,
) -> dict:
    """Run headless-browser visual & interactive QA on a domain-workbench.v1 package."""
    webui = Path(webui_root).resolve() if webui_root else default_webui_root()
    package_dir = Path(package_dir).resolve()
    args = ['qa', str(package_dir)]
    if out_dir is not None:
        args.extend(['--out', str(Path(out_dir).resolve())])
    if strict:
        args.append('--strict')
    if browser_path:
        args.extend(['--browser', browser_path])
    script = _sidebar_script(webui)
    cmd = ['node', '--import', 'tsx', str(script), *args]
    proc = subprocess.run(
        cmd,
        cwd=str(webui),
        env=_node_env(),
        capture_output=True,
        text=True,
        encoding='utf-8',
        errors='replace',
        timeout=timeout,
    )
    stdout = (proc.stdout or '').strip()
    if stdout:
        try:
            report = json.loads(stdout)
            report['exit_code'] = proc.returncode
            return report
        except json.JSONDecodeError:
            pass
    detail = (proc.stderr or stdout or '').strip()
    raise RuntimeError(f'sidebar.ts qa failed (exit {proc.returncode}): {detail}')


def build_codex_generation_prompt(profile: dict, *, output_dir: Path, webui_root: Path, version: str) -> str:
    """Create the prompt driving Codex + $codex-workbench-sidebar for full production UI authoring."""
    skill_dir = webui_root / 'skills' / 'codex-workbench-sidebar'
    skill_path = skill_dir / 'SKILL.md'
    contract_path = skill_dir / 'references' / 'contract.md'
    primitives_path = skill_dir / 'references' / 'visual-primitives.md'
    checklist_path = skill_dir / 'references' / 'production-checklist.md'
    qa_dir = output_dir.parent / f'.{output_dir.name}-qa'
    profile_json = json.dumps(profile, ensure_ascii=False, indent=2)
    return (
        f'Use the skill instructions at {skill_path} and ALL three reference guides:\n'
        f'- Integration contract: {contract_path}\n'
        f'- Visual primitive matrix: {primitives_path}\n'
        f'- Production QA checklist & redlines: {checklist_path}\n\n'
        f'Build a COMPLETE, directly usable, commercial-grade domain-workbench.v1 frontend for this Step 1 '
        f'HarnessGrad domain agent. NEVER ship a toy demo or single-feature mockup.\n\n'
        f'Target output package directory (newly created by sidebar.ts generate): {output_dir}\n'
        f'Visual/interactive QA artifacts directory: {qa_dir}\n'
        f'Package version: {version}\n'
        f'WebUI root (run sidebar.ts from here): {webui_root}\n\n'
        f'Mandatory Production Requirements:\n'
        f'1. 100% Capability Coverage: map EVERY installed Skill, helper script, MCP server, and available host '
        f'`data:read` provider in the Domain Agent Profile below to focused interactive workspace tabs and visual '
        f'primitives (never leave capabilities unused or shrink a multi-plugin agent into one tiny screen).\n'
        f'2. Ban Single Hardcoded Buttons — Build a Context-Aware Co-Pilot Strip: dynamically generate 2-4 '
        f'editable one-click Agent actions tailored to the active tab, current user selection, and live diagnostics '
        f'via `bridge.insertDraft(...)` (never add a duplicate chat textarea).\n'
        f'3. Bidirectional Command-Registry & Shared State Engine: expose composable read/confirm dynamic tools '
        f'(including `*_list_capabilities` and `*_inspect_workspace` for multi-capability agents) backed by one '
        f'shared state engine with `expectedRevision` checks, visual Diff/Preview confirmation cards, and live '
        f'Agent-driven tab switching + update banners.\n'
        f'4. Real Visual Libraries & Host-Proxied APIs (NEVER Fake Schematic Maps/Imagery): use real installed libraries '
        f'(`leaflet` is installed in `codex-webui-lite`) and declared host `reads` proxies (`map.tiles` for live Esri '
        f'Ocean/Satellite/CARTO tiles, `satellite.goes` for live NOAA GOES imagery, `coastal.stations`/`coastal.readings` '
        f'for real NOAA catalogs & telemetry) paired with real bundled vector fallbacks (e.g., Natural Earth polygons) '
        f'for offline resilience. NEVER hand-draw 6-point fake coastlines or synthetic radial-gradient satellite blobs.\n'
        f'5. Honest Cold-Start Hydration & Foolproof UX: open directly to meaningful data (real `bridge.read` '
        f'where available, with an explicitly tagged `基线快照 (baseline)` fallback and 1-click live refresh—zero '
        f'blank screens, zero fake live badges), primary visualization above the fold, clickable KPIs/markers, '
        f'zero developer jargon (`rev`, `expectedRevision`, `NaN`, `undefined`, raw Markdown/LaTeX), and '
        f'non-destructive error recovery on messy inputs.\n'
        f'6. Modular source layout under `src/domain/` (`state.mjs`, `engines/`, `views/`, `copilot.mjs`, `tools.mjs`, '
        f'`domain.mjs`, `styles.css`), generated and compiled via:\n'
        f'   node --import tsx skills/codex-workbench-sidebar/scripts/sidebar.ts generate <spec> <source-dir> {output_dir}\n'
        f'7. Autonomous Multi-Tab Visual & Interactive Self-Iteration (DO NOT stop after the first build):\n'
        f'   - Run: node --import tsx skills/codex-workbench-sidebar/scripts/sidebar.ts qa {output_dir} --strict --out {qa_dir}\n'
        f'   - Read {qa_dir}/qa-report.json AND visually inspect EVERY rendered PNG screenshot (including '
        f'01-narrow-light.png, 02-narrow-dark.png, 03-wide-light.png, 04-scrolled-light.png, 05-after-clicks.png, '
        f'AND every per-tab `tab-*.png`).\n'
        f'   - Critique brutally as a first-time user: fix any visual flaw, label overlap, overflow, weak dark contrast, '
        f'awkward wrap, dead click, or confusing label; rebuild (`sidebar.ts build`) and re-run `sidebar.ts qa --strict`.\n'
        f'   - Keep iterating until `status === "pass"` (0 hardFailures, 0 warnings) AND every tab screenshot looks '
        f'genuinely commercial-grade and effortless to use.\n'
        f'8. If the Step 1 skill ships a reference script, add automated tests asserting exact parity and edge cases.\n\n'
        f'Domain Agent Profile:\n```json\n{profile_json}\n```\n'
    )


def generate_frontend(
    profile: dict,
    output_dir: Path,
    *,
    mode: str = 'scaffold',
    version: str = '0.1.0',
    webui_root: Path | None = None,
    codex_bin: str | None = None,
    codex_timeout_s: int = 900,
    overwrite: bool = False,
) -> dict:
    """Generate, compile, and verify a domain-workbench.v1 package from a Domain Agent Profile."""
    if mode not in ('scaffold', 'codex'):
        raise ValueError(f'Unsupported generation mode: {mode}')

    webui = Path(webui_root).resolve() if webui_root else default_webui_root()
    output_dir = Path(output_dir).resolve()
    if output_dir.exists():
        if not overwrite:
            raise FileExistsError(f'Workbench output directory already exists: {output_dir}')
        shutil.rmtree(output_dir)

    if mode == 'scaffold':
        interface_spec = build_scaffold_interface(profile, version=version)
        with tempfile.TemporaryDirectory(prefix='hg-frontend-gen-') as tmp:
            tmp_path = Path(tmp)
            spec_path = tmp_path / 'interface.json'
            source_dir = tmp_path / 'source'
            source_dir.mkdir()
            spec_path.write_text(json.dumps(interface_spec, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            (source_dir / 'styles.css').write_text(_render_domain_css(), encoding='utf-8')
            (source_dir / 'domain.mjs').write_text(_render_domain_mjs(profile, interface_spec), encoding='utf-8')
            _run_sidebar_cli(webui, ['generate', str(spec_path), str(source_dir), str(output_dir)])
    else:
        binary = codex_bin or shutil.which('codex')
        if not binary:
            raise FileNotFoundError('Codex CLI not found in PATH; pass --codex-bin or use --mode scaffold')
        prompt = build_codex_generation_prompt(profile, output_dir=output_dir, webui_root=webui, version=version)
        with tempfile.TemporaryDirectory(prefix='hg-frontend-codex-') as tmp:
            answer_file = Path(tmp) / 'last_message.txt'
            cmd = [
                binary, 'exec', '--ephemeral', '--skip-git-repo-check',
                '--dangerously-bypass-approvals-and-sandbox',
                '-C', str(webui), '-o', str(answer_file), '-',
            ]
            proc = subprocess.run(
                cmd,
                input=prompt,
                cwd=str(webui),
                capture_output=True,
                text=True,
                encoding='utf-8',
                errors='replace',
                timeout=codex_timeout_s,
            )
            if proc.returncode != 0:
                detail = (proc.stderr or proc.stdout or '').strip()[:2000]
                raise RuntimeError(f'Codex sidebar generation failed (exit {proc.returncode}): {detail}')
            if not (output_dir / 'plugin.json').is_file():
                raise RuntimeError(f'Codex did not produce a workbench package at {output_dir}')

    verification = verify_workbench(output_dir, webui_root=webui)
    return {
        'mode': mode,
        'profile_schema': profile.get('schema'),
        'candidate_sha256': profile['candidate']['sha256'],
        **verification,
    }
