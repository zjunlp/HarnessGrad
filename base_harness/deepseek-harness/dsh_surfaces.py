"""Materialize candidate-owned DSH extensions into a private native Harness home.

This module does not implement any agent behavior. DSH's own profile loader,
settings provider, instruction provider, skill provider and Cordis plugins consume
these files. Unregistered resource directories intentionally have no behavior.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import stat

PROFILE_FILES = ('cordis.patch.yml',)
PROFILE_DIRS = ('plugins', 'hooks', 'servers', 'agents', 'commands', 'output-styles', 'prompts')
# These namespaces are experiment connection identity, not behavioral settings.
PROTECTED_SETTINGS = frozenset({'agent-default-model', 'llm', 'llm-pi-ai', 'llm-deepseek',
                                'credentials', 'credentials-local'})


def _files(root: Path):
    if root.is_symlink():
        raise ValueError(f'DSH candidate extension must not be a symlink: {root.name}')
    if root.is_file():
        yield root
        return
    if not root.is_dir():
        raise ValueError(f'DSH candidate extension is not a regular file or directory: {root}')
    for path in sorted(root.rglob('*')):
        if path.is_symlink():
            raise ValueError(f'DSH candidate extension must not contain symlinks: {path}')
        mode = path.stat().st_mode
        if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
            raise ValueError(f'DSH candidate extension must contain regular files: {path}')
        if path.is_file():
            yield path


def stage(candidate: Path, dsh_home: Path) -> dict:
    """Copy explicit resources, preserving native paths and content identity.

    Call only after selecting the exact native runtime. The caller supplies one
    isolated home per task. The installed runtime and its packages stay read-only.
    """
    candidate = candidate.resolve()
    if dsh_home.is_symlink():
        raise ValueError('DSH home must not be a symlink')
    dsh_home.mkdir(parents=True, exist_ok=True)
    profile = dsh_home / 'profiles/headless'
    for directory in (dsh_home / 'profiles', profile):
        if directory.is_symlink():
            raise ValueError('DSH profile directories must not be symlinks')
    profile.mkdir(parents=True, exist_ok=True)
    mappings: list[tuple[Path, Path]] = []
    instructions = candidate / 'AGENTS.md'
    if instructions.exists() or instructions.is_symlink():
        mappings.append((instructions, dsh_home / 'AGENTS.md'))
    for name in (*PROFILE_FILES, *PROFILE_DIRS):
        source = candidate / name
        if source.exists() or source.is_symlink():
            mappings.append((source, profile / name))
    skills = candidate / 'skills'
    if skills.exists() or skills.is_symlink():
        mappings.append((skills, dsh_home / 'skills'))
    # profile.json is the source artifact; DSH consumes its native package.json.
    manifest = candidate / 'profile.json'
    if manifest.exists() or manifest.is_symlink():
        list(_files(manifest))
        raw = json.loads(manifest.read_text(encoding='utf-8'))
        declaration = raw.get('dsh') if isinstance(raw, dict) else None
        conf = declaration.get('profile') if isinstance(declaration, dict) else None
        if not isinstance(conf, dict) or not isinstance(conf.get('bundles'), list):
            raise ValueError('DSH profile.json must declare dsh.profile.bundles')
        if not conf['bundles'] or not all(isinstance(x, str) and x for x in conf['bundles']):
            raise ValueError('DSH profile bundles must be nonempty package names')
        dependencies = raw.get('dependencies', {})
        if not isinstance(dependencies, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in dependencies.items()):
            raise ValueError('DSH profile dependencies must map package names to version strings')
        mappings.append((manifest, profile / 'package.json'))
    settings = candidate / 'settings.json'
    settings_value = None
    if settings.exists() or settings.is_symlink():
        list(_files(settings))
        settings_value = json.loads(settings.read_text(encoding='utf-8'))
        if not isinstance(settings_value, dict):
            raise ValueError('DSH settings.json must be an object of native namespace sections')
        denied = PROTECTED_SETTINGS & settings_value.keys()
        if denied:
            raise ValueError('DSH settings cannot replace experiment connection identity: ' + ', '.join(sorted(denied)))
        mappings.append((settings, dsh_home / 'settings.yaml'))
    # Validate the whole mapping before creating any files. No directory links or
    # generated package trees can alias the installed runtime or another task.
    prepared: list[tuple[Path, Path]] = []
    for source, target in mappings:
        for path in _files(source):
            relative = path.relative_to(source) if source.is_dir() else None
            destination = target / relative if relative is not None else target
            if any(parent.is_symlink() for parent in destination.parents if parent.is_relative_to(dsh_home)):
                raise ValueError(f'DSH resource destination directory must not be a symlink: {destination}')
            if destination.exists() or destination.is_symlink():
                raise ValueError(f'DSH candidate resource destination already exists: {destination}')
            prepared.append((path, destination))
    entries = []
    for source, destination in prepared:
        destination.parent.mkdir(parents=True, exist_ok=True)
        raw = source.read_bytes()
        destination.write_bytes(raw)
        destination.chmod(source.stat().st_mode & 0o777)
        entries.append({'path': source.relative_to(candidate).as_posix(),
                        'destination': destination.relative_to(dsh_home).as_posix(),
                        'sha256': hashlib.sha256(raw).hexdigest(),
                        'executable': bool(source.stat().st_mode & 0o111)})
    canonical = json.dumps(entries, sort_keys=True, separators=(',', ':')).encode()
    return {'schema': 'harnessgrad.dsh-candidate-surfaces.v1',
            'sha256': hashlib.sha256(canonical).hexdigest(), 'files': entries,
            'profile': 'headless', 'profile_root': str(profile),
            'settings_namespaces': sorted(settings_value or {}),
            'activation': 'native startup profile; resources require native registration or discovery'}
