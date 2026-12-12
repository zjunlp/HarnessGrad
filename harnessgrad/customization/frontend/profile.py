"""Extract a rich, safe, public Domain Agent Profile from a frozen run or Codex candidate."""
from __future__ import annotations

from collections import Counter, defaultdict
import json
from pathlib import Path
import re
import tomllib

from harnessgrad.core.source_tree import identity

PROFILE_SCHEMA = 'harnessgrad.domain-frontend-profile.v1'
_SLUG_RE = re.compile(r'[^a-z0-9]+')
_PREFIX_RE = re.compile(r'[^a-z0-9]+')
_FRONTMATTER_RE = re.compile(r'\A---\s*\n(.*?)\n---\s*\n', re.DOTALL)
_SHIPPED_CATALOG = Path(__file__).resolve().parents[2] / 'plugins' / 'catalog.json'


def default_webui_root() -> Path:
    """Locate the bundled codex-webui-lite checkout at the repository root."""
    return Path(__file__).resolve().parents[3] / 'codex-webui-lite'


def _read_json(path: Path) -> object:
    return json.loads(path.read_text(encoding='utf-8'))


def _load_catalog_lookup() -> tuple[dict[str, dict], dict[str, dict]]:
    """Load official plugin catalog metadata indexed by ref and component name."""
    by_ref: dict[str, dict] = {}
    by_name: dict[str, dict] = {}
    if not _SHIPPED_CATALOG.is_file():
        return by_ref, by_name
    try:
        doc = _read_json(_SHIPPED_CATALOG)
    except (OSError, ValueError):
        return by_ref, by_name
    if not isinstance(doc, dict) or not isinstance(doc.get('plugins'), list):
        return by_ref, by_name
    for row in doc['plugins']:
        if not isinstance(row, dict):
            continue
        ref = str(row.get('ref') or '')
        if ref:
            by_ref[ref] = row
        for comp in row.get('components') or ():
            if isinstance(comp, dict) and isinstance(comp.get('name'), str):
                by_name.setdefault(comp['name'], row)
    return by_ref, by_name


def _read_text_excerpt(path: Path, *, max_lines: int = 40, max_chars: int = 2400) -> str:
    if not path.is_file() or path.is_symlink():
        return ''
    raw = path.read_text(encoding='utf-8', errors='replace')
    lines = raw.splitlines()[:max_lines]
    excerpt = '\n'.join(lines).strip()
    return excerpt[:max_chars]


def _parse_skill_summary(skill_md: Path) -> dict[str, object]:
    if not skill_md.is_file() or skill_md.is_symlink():
        return {'description': '', 'excerpt': '', 'headings': []}
    raw = skill_md.read_text(encoding='utf-8', errors='replace')
    description = ''
    body = raw
    match = _FRONTMATTER_RE.match(raw)
    if match:
        body = raw[match.end():]
        for line in match.group(1).splitlines():
            if line.lower().startswith('description:'):
                description = line.split(':', 1)[1].strip().strip('"\'')
                break
    body_lines = [line.strip() for line in body.splitlines() if line.strip()]
    headings = [line.lstrip('#').strip() for line in body_lines if line.startswith('#')][:10]
    if not description:
        for line in body_lines:
            if not line.startswith('#'):
                description = line[:240]
                break
    excerpt = '\n'.join(body_lines[:24])[:1800]
    return {'description': description, 'excerpt': excerpt, 'headings': headings}


def _slugify(value: str, *, fallback: str = 'domain-workbench', limit: int = 48) -> str:
    cleaned = _SLUG_RE.sub('-', (value or '').lower()).strip('-')
    if not cleaned or not cleaned[0].isalnum():
        cleaned = fallback
    return cleaned[:limit].strip('-') or fallback


def _tool_prefix(workbench_id: str) -> str:
    prefix = _PREFIX_RE.sub('_', workbench_id.lower()).strip('_')
    if not prefix or not prefix[0].isalpha():
        prefix = 'domain_' + (prefix or 'agent')
    return prefix[:28].rstrip('_')


def _candidate_from_run(run_dir: Path) -> tuple[Path, dict]:
    state_path = run_dir / 'state.json'
    if not state_path.is_file():
        raise ValueError(f'Domain workflow state not found: {state_path}')
    state = _read_json(state_path)
    if not isinstance(state, dict):
        raise ValueError('Invalid domain workflow state.json')
    current = state.get('current')
    if not isinstance(current, dict) or not isinstance(current.get('path'), str):
        raise ValueError('Domain workflow state has no current Harness path')
    candidate = Path(current['path'])
    if not candidate.is_absolute():
        candidate = (run_dir / candidate).resolve()
    else:
        candidate = candidate.resolve()
    if not candidate.is_dir():
        raise ValueError(f'Adopted Harness directory does not exist: {candidate}')
    return candidate, state


def _catalog_meta(ref: str, name: str, by_ref: dict[str, dict], by_name: dict[str, dict]) -> dict:
    entry = by_ref.get(ref) or by_name.get(name) or {}
    return {
        'description': str(entry.get('description') or ''),
        'domains': list(entry.get('domains') or []),
        'categories': list(entry.get('categories') or []),
        'network': bool(entry.get('network')) if 'network' in entry else None,
        'external_knowledge': bool(entry.get('external_knowledge')) if 'external_knowledge' in entry else None,
    }


def _inspect_candidate_plugins(candidate: Path) -> dict:
    by_ref, by_name = _load_catalog_lookup()
    receipt_path = candidate / 'harnessgrad-plugins.json'
    skills: list[dict] = []
    mcp_servers: list[dict] = []
    static_workbenches: list[dict] = []
    plugins: list[dict] = []

    if receipt_path.is_file() and not receipt_path.is_symlink():
        rows = _read_json(receipt_path)
        if not isinstance(rows, list):
            raise ValueError('Invalid harnessgrad-plugins.json')
        for row in rows:
            if not isinstance(row, dict):
                continue
            ref = str(row.get('ref') or '')
            codex_plugin = row.get('codex_plugin')
            row_meta = _catalog_meta(ref, '', by_ref, by_name)
            plugin_entry = {
                'ref': ref,
                'codex_plugin': codex_plugin,
                'sha256': row.get('sha256'),
                'description': str(row.get('description') or row_meta['description'] or ''),
                'domains': list(row.get('domains') or row_meta['domains'] or []),
                'categories': list(row.get('categories') or row_meta['categories'] or []),
                'components': [],
            }
            for comp in row.get('components', ()):
                if not isinstance(comp, dict):
                    continue
                kind = comp.get('kind')
                name = str(comp.get('name') or '')
                comp_meta = _catalog_meta(ref, name, by_ref, by_name)
                plugin_entry['components'].append({'kind': kind, 'name': name, 'format': comp.get('format')})
                if kind == 'skill':
                    rel_path = str(comp.get('path') or '')
                    skill_dir = candidate / rel_path if rel_path else candidate
                    summary = _parse_skill_summary(skill_dir / 'SKILL.md')
                    scripts = []
                    scripts_dir = skill_dir / 'scripts'
                    if scripts_dir.is_dir() and not scripts_dir.is_symlink():
                        scripts = sorted(p.name for p in scripts_dir.iterdir() if p.is_file())
                    skills.append({
                        'name': name,
                        'plugin_ref': ref,
                        'codex_plugin': codex_plugin,
                        'path': rel_path,
                        'description': str(summary['description'] or comp_meta['description']),
                        'excerpt': str(summary['excerpt']),
                        'headings': list(summary['headings']),
                        'scripts': scripts,
                        'domains': comp_meta['domains'],
                        'categories': comp_meta['categories'],
                    })
                elif kind == 'mcp':
                    cfg = comp.get('config') if isinstance(comp.get('config'), dict) else {}
                    transport = 'http' if 'url' in cfg else 'stdio'
                    mcp_servers.append({
                        'name': name,
                        'plugin_ref': ref,
                        'transport': transport,
                        'command': cfg.get('command'),
                        'url': cfg.get('url'),
                        'env_vars': list(cfg.get('env_vars') or []),
                        'bundled_path': comp.get('path'),
                        'description': str(comp.get('description') or comp_meta['description']),
                        'domains': comp_meta['domains'],
                        'categories': comp_meta['categories'],
                        'network': comp_meta['network'],
                    })
                elif kind == 'workbench':
                    static_workbenches.append({
                        'name': name,
                        'plugin_ref': ref,
                        'path': comp.get('path'),
                        'entrypoint': comp.get('entrypoint', 'index.html'),
                        'format': comp.get('format', 'static-html'),
                    })
            plugins.append(plugin_entry)

    # Also detect standalone candidate-owned skills under skills/*/SKILL.md
    seen_skill_names = {item['name'] for item in skills}
    skills_root = candidate / 'skills'
    if skills_root.is_dir() and not skills_root.is_symlink():
        for child in sorted(skills_root.iterdir()):
            if not child.is_dir() or child.is_symlink() or child.name in seen_skill_names:
                continue
            skill_md = child / 'SKILL.md'
            if not skill_md.is_file():
                continue
            summary = _parse_skill_summary(skill_md)
            comp_meta = _catalog_meta('', child.name, by_ref, by_name)
            scripts = []
            scripts_dir = child / 'scripts'
            if scripts_dir.is_dir() and not scripts_dir.is_symlink():
                scripts = sorted(p.name for p in scripts_dir.iterdir() if p.is_file())
            skills.append({
                'name': child.name,
                'plugin_ref': None,
                'codex_plugin': None,
                'path': str(child.relative_to(candidate)),
                'description': str(summary['description'] or comp_meta['description']),
                'excerpt': str(summary['excerpt']),
                'headings': list(summary['headings']),
                'scripts': scripts,
                'domains': comp_meta['domains'],
                'categories': comp_meta['categories'],
            })

    # Detect manual [mcp_servers.*] entries in candidate config.toml without exposing secrets
    seen_mcp_names = {item['name'] for item in mcp_servers}
    config_toml = candidate / 'config.toml'
    if config_toml.is_file() and not config_toml.is_symlink():
        parsed = tomllib.loads(config_toml.read_text(encoding='utf-8'))
        manual_servers = parsed.get('mcp_servers')
        if isinstance(manual_servers, dict):
            for name, cfg in sorted(manual_servers.items()):
                if name in seen_mcp_names or not isinstance(cfg, dict):
                    continue
                comp_meta = _catalog_meta('', name, by_ref, by_name)
                mcp_servers.append({
                    'name': name,
                    'plugin_ref': None,
                    'transport': 'http' if 'url' in cfg else 'stdio',
                    'command': cfg.get('command'),
                    'url': cfg.get('url'),
                    'env_vars': list(cfg.get('env_vars') or []),
                    'bundled_path': None,
                    'description': comp_meta['description'],
                    'domains': comp_meta['domains'],
                    'categories': comp_meta['categories'],
                    'network': comp_meta['network'],
                })

    return {
        'plugins': plugins,
        'skills': skills,
        'mcp_servers': mcp_servers,
        'static_workbenches': static_workbenches,
    }


def _public_run_context(run_dir: Path, state: dict) -> dict:
    """Extract only public domain metadata; never expose private validation answers or rubrics."""
    config = state.get('config') if isinstance(state.get('config'), dict) else {}
    protocol = config.get('protocol') if isinstance(config.get('protocol'), dict) else {}
    dataset = state.get('dataset') if isinstance(state.get('dataset'), dict) else {}
    train_rows = dataset.get('train') if isinstance(dataset.get('train'), list) else []
    val_rows = dataset.get('validation') if isinstance(dataset.get('validation'), list) else []

    categories: Counter[str] = Counter()
    task_kinds: Counter[str] = Counter()
    sample_tasks: list[dict] = []

    for row in (*train_rows, *val_rows):
        if not isinstance(row, dict):
            continue
        if isinstance(row.get('category'), str) and row['category']:
            categories[row['category']] += 1
        kind = 'file' if 'case' in row else 'multi-turn' if len(row.get('turns') or []) > 1 else 'text'
        task_kinds[kind] += 1

    # Include only public training prompts (never validation prompts/answers or private references)
    for row in train_rows[:6]:
        if not isinstance(row, dict):
            continue
        entry: dict[str, object] = {
            'id': row.get('id'),
            'category': row.get('category'),
            'kind': 'file' if 'case' in row else 'text',
        }
        if 'case' in row and isinstance(row['case'], dict):
            public = row['case'].get('public') if isinstance(row['case'].get('public'), dict) else {}
            entry['prompt'] = str(public.get('goal') or row.get('prompt') or '')[:320]
            outputs = public.get('expected_outputs') or public.get('required_outputs')
            if isinstance(outputs, list):
                entry['expected_outputs'] = [str(item) for item in outputs[:8]]
        else:
            turns = row.get('turns')
            if isinstance(turns, list) and turns and isinstance(turns[0], dict):
                entry['prompt'] = str(turns[0].get('question') or turns[0].get('prompt') or '')[:320]
            else:
                entry['prompt'] = str(row.get('question') or row.get('prompt') or '')[:320]
        sample_tasks.append(entry)

    public_sources = []
    for src in config.get('sources') or ():
        if not isinstance(src, dict):
            continue
        public_sources.append({
            'id': src.get('id'),
            'kind': 'url' if 'url' in src else 'path' if 'path' in src else 'text',
            'url': src.get('url'),
        })

    delivery = state.get('delivery') if isinstance(state.get('delivery'), dict) else {}
    return {
        'run_id': state.get('run_id'),
        'run_dir': str(run_dir.resolve()),
        'stage': state.get('stage'),
        'frozen': state.get('stage') == 'frozen',
        'goal': str(config.get('goal') or ''),
        'protocol': {
            'description': protocol.get('description'),
            'external_knowledge': protocol.get('external_knowledge'),
            'network': protocol.get('network'),
        },
        'sources': public_sources,
        'task_summary': {
            'train_count': len(train_rows),
            'validation_count': len(val_rows),
            'categories': dict(sorted(categories.items())),
            'task_kinds': dict(sorted(task_kinds.items())),
        },
        'sample_training_tasks': sample_tasks,
        'plugin_changes': delivery.get('plugin_changes'),
        'stop_basis': delivery.get('stop_basis'),
    }


def _build_capability_clusters(discovered: dict) -> tuple[list[dict], Counter[str]]:
    """Group all installed Skills and MCP servers into semantic capability clusters."""
    clusters: dict[str, dict] = defaultdict(lambda: {'category': '', 'skills': [], 'mcp_servers': [], 'descriptions': []})
    domains: Counter[str] = Counter()

    for skill in discovered['skills']:
        for domain in skill.get('domains') or ():
            domains[domain] += 1
        cats = skill.get('categories') or [skill['name']]
        primary = cats[0]
        bucket = clusters[primary]
        bucket['category'] = primary
        bucket['skills'].append(skill['name'])
        if skill.get('description'):
            bucket['descriptions'].append(f"{skill['name']}: {skill['description']}")

    for srv in discovered['mcp_servers']:
        for domain in srv.get('domains') or ():
            domains[domain] += 1
        cats = srv.get('categories') or [srv['name']]
        primary = cats[0]
        bucket = clusters[primary]
        bucket['category'] = primary
        bucket['mcp_servers'].append(srv['name'])
        if srv.get('description'):
            bucket['descriptions'].append(f"{srv['name']}: {srv['description']}")

    ordered = [clusters[key] for key in sorted(clusters)]
    return ordered, domains


def _derive_workbench_identity(
    candidate: Path,
    run_context: dict | None,
    discovered: dict,
    domains: Counter[str],
) -> tuple[str, str]:
    skills = discovered['skills']
    mcps = discovered['mcp_servers']
    total_caps = len(skills) + len(mcps)
    if total_caps >= 3 and domains:
        top_domain = domains.most_common(1)[0][0]
        raw_name = f'{top_domain}-workbench'
        title = f'{top_domain.replace("-", " ").title()} Workbench'
    elif skills:
        raw_name = skills[0]['name']
        title = raw_name.replace('-', ' ').replace('_', ' ').title()
    elif mcps:
        raw_name = mcps[0]['name']
        title = raw_name.replace('-', ' ').replace('_', ' ').title()
    elif run_context and run_context.get('goal'):
        first_line = next((line.strip(' #*-`') for line in run_context['goal'].splitlines() if line.strip()), '')
        raw_name = first_line[:32] or candidate.name
        title = first_line[:48] or 'Domain Workbench'
    else:
        raw_name = candidate.name
        title = f'{candidate.name.replace("-", " ").title()} Workbench'
    wb_id = _slugify(raw_name, fallback='domain-workbench')
    if wb_id in ('blender', 'cadcraft', 'coastal-observatory'):
        wb_id = _slugify(f'{wb_id}-domain')
    return wb_id, title[:80]


def inspect_domain_agent(
    *,
    run_dir: Path | None = None,
    candidate: Path | None = None,
    workbench_id: str | None = None,
    title: str | None = None,
) -> dict:
    """Build a public Domain Agent Profile for Step 2 frontend customization."""
    if run_dir is None and candidate is None:
        raise ValueError('Provide either run_dir or candidate')

    run_context = None
    if run_dir is not None:
        run_dir = Path(run_dir).resolve()
        adopted_candidate, state = _candidate_from_run(run_dir)
        run_context = _public_run_context(run_dir, state)
        candidate_root = adopted_candidate if candidate is None else Path(candidate).resolve()
    else:
        candidate_root = Path(candidate).resolve()

    if not candidate_root.is_dir():
        raise ValueError(f'Candidate directory does not exist: {candidate_root}')

    harness_path = candidate_root / 'harness.json'
    if not harness_path.is_file():
        raise ValueError(f'Candidate harness.json not found: {harness_path}')
    harness_meta = _read_json(harness_path)
    if not isinstance(harness_meta, dict):
        raise ValueError('Invalid harness.json')

    adapter = str(harness_meta.get('external_adapter') or harness_meta.get('name') or '')
    codex_compatible = adapter == 'codex' or harness_meta.get('name') == 'codex'
    discovered = _inspect_candidate_plugins(candidate_root)
    clusters, domains = _build_capability_clusters(discovered)
    candidate_sha = identity(candidate_root)

    derived_id, derived_title = _derive_workbench_identity(candidate_root, run_context, discovered, domains)
    final_id = _slugify(workbench_id, fallback=derived_id) if workbench_id else derived_id
    final_title = (title or derived_title).strip()[:80] or derived_title
    prefix = _tool_prefix(final_id)

    has_mcp = bool(discovered['mcp_servers'])
    total_caps = len(discovered['skills']) + len(discovered['mcp_servers'])
    recommended_pattern = (
        'multi-workspace-command-registry'
        if total_caps >= 4
        else 'mcp-and-workspace'
        if has_mcp
        else 'browser-workspace'
    )

    permissions = ['context:read', 'draft:insert', 'agent-tools:expose', 'agent-results:subscribe']
    available_host_reads: list[str] = []
    if 'ocean' in domains or any(
        srv['name'] in ('coops-mcp', 'ndbc-mcp', 'stofs-mcp', 'ww3-mcp')
        for srv in discovered['mcp_servers']
    ):
        available_host_reads = ['coastal.stations', 'coastal.readings', 'map.tiles', 'satellite.goes']
    elif any(
        tag in domains
        for tag in ('geospatial', 'gis', 'weather', 'meteorology', 'logistics', 'aviation', 'earth')
    ):
        available_host_reads = ['map.tiles']

    results_subs = [{'server': srv['name'], 'tool': '*'} for srv in discovered['mcp_servers'][:32]]
    artifact_formats = ['domain-artifact', 'domain-table']

    quick_actions: list[dict[str, str]] = []
    for skill in discovered['skills'][:6]:
        label = f"Run {skill['name']}"
        prompt = (
            f"Use the `{skill['name']}` skill to inspect the current workspace selection "
            f"and record structured findings in the sidebar workbench."
        )
        quick_actions.append({'label': label, 'prompt': prompt, 'source': f"skill:{skill['name']}"})
    for srv in discovered['mcp_servers'][:6]:
        quick_actions.append({
            'label': f"Query {srv['name']}",
            'prompt': (
                f"Query the `{srv['name']}` MCP server for the current domain task and "
                f"publish key results to the sidebar workbench."
            ),
            'source': f"mcp:{srv['name']}",
        })
    if not quick_actions:
        quick_actions.append({
            'label': 'Inspect current workspace',
            'prompt': 'Inspect the active sidebar workspace selection, analyze the domain task, and propose structured updates.',
            'source': 'default',
        })

    return {
        'schema': PROFILE_SCHEMA,
        'candidate': {
            'path': str(candidate_root),
            'sha256': candidate_sha,
            'name': harness_meta.get('name'),
            'external_adapter': harness_meta.get('external_adapter'),
            'version': harness_meta.get('version'),
            'codex_compatible': codex_compatible,
            'plugin_capabilities': harness_meta.get('plugin_capabilities') or {},
            'agents_md_excerpt': _read_text_excerpt(candidate_root / 'AGENTS.md'),
            'instructions_excerpt': _read_text_excerpt(candidate_root / 'instructions.md'),
        },
        'run': run_context,
        'plugins': discovered['plugins'],
        'skills': discovered['skills'],
        'mcp_servers': discovered['mcp_servers'],
        'static_workbenches': discovered['static_workbenches'],
        'capability_summary': {
            'total_capabilities': total_caps,
            'domains': dict(domains.most_common()),
            'clusters': clusters,
            'available_host_reads': available_host_reads,
        },
        'recommendation': {
            'pattern': recommended_pattern,
            'tool_architecture': 'command-registry' if total_caps >= 4 else 'focused-tools',
            'workbench_id': final_id,
            'title': final_title,
            'tool_prefix': prefix,
            'permissions': permissions,
            'reads': available_host_reads,
            'results': results_subs,
            'artifacts': artifact_formats,
            'quick_actions': quick_actions,
        },
    }
