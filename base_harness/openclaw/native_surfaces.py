"""Project versioned resources into OpenClaw's native task-local discovery paths.

This module does not implement tools or the agent loop. Native OpenClaw loads the
workspace/bootstrap files, skills, hooks, plugins and MCP definitions itself.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import shutil

BOOTSTRAP = ('AGENTS.md', 'SOUL.md', 'TOOLS.md', 'IDENTITY.md', 'USER.md',
             'BOOTSTRAP.md', 'MEMORY.md')
DIRECTORIES = ('workspace', 'skills', 'hooks', 'plugins', 'servers', 'agents')


def _copy(source: Path, destination: Path, files: dict, root: Path) -> None:
    if source.is_symlink():
        raise ValueError(f'OpenClaw candidate resource must be owned, not a symlink: {source.relative_to(root)}')
    if source.is_dir():
        destination.mkdir(parents=True, exist_ok=True)
        for path in sorted(source.iterdir()):
            _copy(path, destination / path.name, files, root)
    elif source.is_file():
        if destination.exists():
            raise ValueError(f'OpenClaw candidate resource collision: {destination.name}')
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)
        files[source.relative_to(root).as_posix()] = hashlib.sha256(source.read_bytes()).hexdigest()
    else:
        raise ValueError(f'OpenClaw candidate resource is not a regular file or directory: {source}')


def _resource(value, root: Path, staged: Path) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError('OpenClaw resource paths must be nonempty strings')
    path = Path(value)
    if path.is_absolute():
        try:
            path = path.relative_to(root)
        except ValueError:
            raise ValueError(f'OpenClaw extension path must belong to the candidate: {value}') from None
    if '..' in path.parts or path.parts[:1] not in tuple((key,) for key in DIRECTORIES):
        raise ValueError(f'OpenClaw extension path must name a declared candidate resource: {value}')
    result = staged / path
    if not result.exists() or result.is_symlink():
        raise ValueError(f'OpenClaw extension resource does not exist: {value}')
    return str(result)


def stage(root: Path, state: Path, work: Path, config: dict, *, profile: str) -> dict:
    root, state, work = Path(root).resolve(), Path(state).resolve(), Path(work).resolve()
    staged = state / 'candidate-resources'
    staged.mkdir()
    files = {}
    projected_skills = {}
    for key in (*BOOTSTRAP, *DIRECTORIES):
        source = root / key
        if source.exists() or source.is_symlink():
            _copy(source, staged / key, files, root)
    workspace = staged / 'workspace'
    workspace.mkdir(exist_ok=True)
    for key in BOOTSTRAP:
        source = staged / key
        if source.is_file():
            destination = workspace / key
            if destination.exists():
                # Shipped empty placeholders do not hide an explicit native
                # workspace resource. Two nonempty definitions are ambiguous.
                if not source.stat().st_size:
                    continue
                if destination.stat().st_size:
                    raise ValueError(f'OpenClaw bootstrap resource declared twice: {key}')
                destination.unlink()
            shutil.copy2(source, destination)

    # Resource config continues to use upstream field names. Convert candidate
    # references once so Gateway cwd never changes what they resolve against.
    paths = [('plugins', 'load', 'paths'), ('skills', 'load', 'extraDirs'),
             ('hooks', 'internal', 'load', 'extraDirs')]
    for keys in paths:
        current = config
        for key in keys[:-1]:
            current = current.get(key, {})
            if not isinstance(current, dict):
                raise ValueError('OpenClaw extension configuration must use objects')
        if keys[-1] in current:
            values = current[keys[-1]]
            if not isinstance(values, list):
                raise ValueError('OpenClaw extension paths must be a list')
            current[keys[-1]] = [_resource(value, root, staged) for value in values]

    skills = staged / 'skills'
    if skills.is_dir():
        load = config.setdefault('skills', {}).setdefault('load', {})
        extra = load.setdefault('extraDirs', [])
        if str(skills) not in extra:
            extra.append(str(skills))
        load.setdefault('watch', False)
    hooks = staged / 'hooks'
    if hooks.is_dir():
        # Native managed-hook discovery; selection remains hooks.internal.entries.
        shutil.copytree(hooks, state / 'hooks')
    plugins = staged / 'plugins'
    if plugins.is_dir():
        load = config.setdefault('plugins', {}).setdefault('load', {})
        declared = load.setdefault('paths', [])
        # Each plugin root remains a native package/bundle, not a rewritten
        # manifest. Native discovery validates that root and resolves its code.
        roots = [plugins] if (plugins / 'openclaw.plugin.json').is_file() else [
            path for path in sorted(plugins.iterdir())
            if path.is_dir() or path.suffix in ('.js', '.mjs', '.ts')]
        for path in roots:
            if str(path) not in declared:
                declared.append(str(path))
            bundle_manifest = path / '.claude-plugin/plugin.json'
            if not path.is_dir() or not bundle_manifest.is_file():
                continue
            manifest = json.loads(bundle_manifest.read_text())
            plugin_id = manifest.get('name')
            if not isinstance(plugin_id, str) or not plugin_id:
                raise ValueError('OpenClaw Claude bundle must declare its plugin name')
            plugins_cfg = config['plugins']
            entry = plugins_cfg.get('entries', {}).get(plugin_id, {})
            if not isinstance(entry, dict):
                raise ValueError('OpenClaw plugin entries must be configuration objects')
            if (plugins_cfg.get('enabled') is False or entry.get('enabled') is False
                    or plugin_id in plugins_cfg.get('deny', [])
                    or plugins_cfg.get('allow') and plugin_id not in plugins_cfg['allow']):
                continue
            # The current native bundle scanner advertises these as skill roots
            # but can omit their publication. Project the enabled bundle's
            # directories through the official extraDirs input as well; loading
            # and invocation remain native, with no new agent/tool runtime.
            extra = config.setdefault('skills', {}).setdefault('load', {}).setdefault('extraDirs', [])
            for field, default in (('skills', 'skills'), ('commands', 'commands'),
                                   ('agents', 'agents'), ('outputStyles', 'output-styles')):
                values = manifest.get(field, [default])
                values = [values] if isinstance(values, str) else values
                if not isinstance(values, list) or not all(isinstance(value, str) for value in values):
                    raise ValueError(f'OpenClaw Claude bundle {field} must name candidate directories')
                for relative in values:
                    resource = path / relative
                    if '..' in Path(relative).parts or not resource.resolve().is_relative_to(path.resolve()):
                        raise ValueError('OpenClaw Claude bundle path escapes its plugin root')
                    if resource.is_dir() and str(resource) not in extra:
                        extra.append(str(resource))
                    if resource.is_dir():
                        # Also publish directory-form skills into the single
                        # task-local skill collection that native discovery uses.
                        # This mirrors upstream's generated plugin-skill links
                        # with owned copies, so relocation never depends on a
                        # process-global plugin-skill cache or external symlinks.
                        collection = staged / 'skills'
                        collection.mkdir(exist_ok=True)
                        if str(collection) not in extra:
                            extra.append(str(collection))
                        for skill in sorted(resource.rglob('SKILL.md')):
                            label = re.sub(r'[^A-Za-z0-9_-]', '_', plugin_id + '--' + skill.parent.relative_to(path).as_posix().replace('/', '--'))
                            destination = collection / label
                            origin = skill.parent.relative_to(staged).as_posix()
                            if destination.exists():
                                if projected_skills.get(destination.relative_to(staged).as_posix()) == origin:
                                    continue
                                raise ValueError('OpenClaw bundle skill projection collides with a candidate skill')
                            shutil.copytree(skill.parent, destination)
                            projected_skills[destination.relative_to(staged).as_posix()] = origin

    servers = config.get('mcp', {}).get('servers', {})
    if not isinstance(servers, dict):
        raise ValueError('mcp.servers must be an object')
    for name, spec in servers.items():
        if not isinstance(spec, dict):
            raise ValueError(f'MCP server {name} must be an object')
        if 'cwd' in spec:
            spec['cwd'] = _resource(spec['cwd'], root, staged)
        if (isinstance(spec.get('command'), str) and not Path(spec['command']).is_absolute()
                and (root / spec['command']).is_file()):
            spec['command'] = _resource(spec['command'], root, staged)
        if isinstance(spec.get('args'), list):
            spec['args'] = [_resource(arg, root, staged)
                            if isinstance(arg, str) and not Path(arg).is_absolute()
                            and (root / arg).is_file() else arg for arg in spec['args']]

    # The current keyed-agent release separates bootstrap workspace from tool cwd.
    # Old list releases have no adapter-verified cwd contract, so never overwrite
    # a task's existing bootstrap file in that compatibility path.
    bootstrap = any(path.is_dir() or path.stat().st_size for path in workspace.iterdir())
    if bootstrap and profile == 'entries':
        defaults = config['agents']['defaults']
        defaults.update(workspace=str(workspace), cwd=str(work))
        for entry in config['agents']['entries'].values():
            entry.update(workspace=str(workspace), cwd=str(work))
    elif bootstrap:
        for source in workspace.iterdir():
            target = work / source.name
            if target.exists() or target.is_symlink():
                raise ValueError(f'OpenClaw candidate workspace conflicts with task file: {source.name}')
            if source.is_dir():
                shutil.copytree(source, target)
            else:
                shutil.copy2(source, target)
    # Native per-agent bootstrap workspaces are versioned resource paths too.
    # Runtime auth/session agentDir is deliberately not selected by candidates.
    original = root / 'config.json'
    declared = json.loads(original.read_text()) if original.is_file() else {}
    declared_agents = declared.get('agents', {})
    entries = declared_agents.get('entries', {}) if profile == 'entries' else {
        item.get('id'): item for item in declared_agents.get('list', []) if isinstance(item, dict)}
    targets = config.get('agents', {}).get('entries', {}) if profile == 'entries' else {
        item.get('id'): item for item in config.get('agents', {}).get('list', [])}
    for key, entry in entries.items():
        if not isinstance(entry, dict) or key not in targets:
            continue
        if 'workspace' in entry:
            targets[key]['workspace'] = _resource(entry['workspace'], root, staged)
            if profile == 'entries':
                targets[key]['cwd'] = str(work)
    return {'schema': 'harnessgrad.openclaw-surfaces.v1', 'files': files,
            'bundle_skill_projection': projected_skills,
            'workspace': str(workspace) if bootstrap and profile == 'entries' else str(work),
            'profile': profile, 'loading': 'native workspace, skills, managed hooks, plugin paths and MCP'}
