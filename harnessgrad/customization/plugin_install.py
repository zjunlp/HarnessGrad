"""Install components into a disposable Harness copy using declared loading formats."""
from __future__ import annotations

import hashlib
from pathlib import Path, PurePosixPath
import re

from . import plugin_manifest as manifest
from . import plugins


def _file_hash(content, executable):
    return hashlib.sha256(bytes([executable]) + content).hexdigest()


def installed(root):
    path = Path(root) / plugins.RECEIPT
    if not path.exists() and not path.is_symlink():
        return []
    rows = manifest.decode(plugins._read_bytes(path, plugins.MAX_RECORD_BYTES)[0])
    if not isinstance(rows, list):
        raise ValueError('invalid installed plugin receipts')
    for row in rows:
        if (not isinstance(row, dict) or not plugins.RECEIPT_FIELDS <= row.keys()
                or set(row) - plugins.RECEIPT_FIELDS - {'components', 'files'}
                or not isinstance(row['sha256'], str) or not re.fullmatch('[0-9a-f]{64}', row['sha256'])
                or type(row['external_knowledge']) is not bool or type(row['network']) is not bool
                or (row['network'] and not row['external_knowledge'])):
            raise ValueError('invalid installed plugin receipt')
        components, files = row.get('components', []), row.get('files', {})
        if (not isinstance(components, list) or not isinstance(files, dict)
                or not all(isinstance(c, dict) and isinstance(c.get('kind'), str) and c['kind'] in manifest.FORMATS
                           and isinstance(c.get('name'), str) and manifest.COMPONENT_NAME.fullmatch(c['name'])
                           and isinstance(c.get('format'), str) and c['format'] in manifest.FORMATS[c['kind']]
                           for c in components)):
            raise ValueError('invalid installed plugin components')
        for file, sha in files.items():
            plugins._validate_path(file)
            if not isinstance(sha, str) or not re.fullmatch('[0-9a-f]{64}', sha):
                raise ValueError('invalid installed plugin file digest')
    plugins.references([row['ref'] for row in rows])
    return rows


def _allowed(row, protocol):
    return ((not row['external_knowledge'] or protocol['external_knowledge'])
            and (not row['network'] or protocol['network'] == 'internet'))


def check_protocol(root, protocol):
    for row in installed(root):
        if not _allowed(row, protocol):
            raise ValueError(f"plugin {row['ref']} requires capabilities forbidden by the evaluation protocol")


def options(root, catalog, protocol):
    if not catalog:
        return {}
    capability = manifest.capabilities(root)
    current = installed(root)
    current_refs = {row['ref'] for row in current}
    mutable = {plugins._reference(row['ref'])[0] for row in catalog}
    return {
        'install': [row for row in catalog if row['ref'] not in current_refs and _allowed(row, protocol)
                    and not manifest.missing_capabilities(row['components'], capability)],
        'remove': [plugins._reference(row['ref'])[0] for row in current if row.get('files')
                   and plugins._reference(row['ref'])[0] in mutable],
    }


def check_loading(root):
    root = Path(root).resolve()
    components = [item for row in installed(root) for item in row.get('components', [])]
    if not components:
        return
    capabilities = manifest.capabilities(root)
    missing = manifest.missing_capabilities(components, capabilities)
    if missing:
        raise ValueError(f"Harness no longer declares: {', '.join(missing)}")
    for item in components:
        kind = item['kind']
        if kind == 'mcp':
            manifest.mcp_config(item.get('config'))
        if 'path' not in item and kind == 'mcp':
            continue
        path = manifest.file_path(item.get('path'))
        if kind == 'skill':
            if path != f"{capabilities['skill']['directory']}/{item['name']}":
                raise ValueError('installed Skill path disagrees with the Harness loading directory')
            path += '/SKILL.md'
        if kind == 'workbench':
            path += '/' + manifest.file_path(item.get('entrypoint'))
        files = [path]
        if kind == 'tool':
            files.append(manifest.file_path(item.get('schema')))
        if any(not (root / name).is_file() or not (root / name).resolve().is_relative_to(root)
               for name in files):
            raise ValueError(f"installed {kind} {item['name']} is missing a Harness-owned file")


def _deployment(package, capabilities):
    files, components, roots = {}, [], []
    asset_root = 'plugins/' + package.name
    if any(c['kind'] != 'skill' for c in package.components):
        roots.append(asset_root)
        files.update({f'{asset_root}/{name}': value for name, value in package.files.items()})
    for component in package.components:
        row = dict(component)
        kind = row['kind']
        if kind == 'skill':
            prefix = '' if row['path'] == '.' else row['path'] + '/'
            directory = capabilities['skill']['directory']
            plugins._validate_path(directory)
            row['path'] = f"{directory}/{row['name']}"
            roots.append(row['path'])
            files.update({f"{row['path']}/{name[len(prefix):]}": value
                          for name, value in package.files.items()
                          if name.startswith(prefix) and name != manifest.MANIFEST})
        else:
            for field in ('path', 'schema'):
                if field in row:
                    row[field] = f'{asset_root}/{row[field]}'
        components.append(row)
    return components, files, roots


def _conflict(root, target):
    current = root
    parts = target.split('/')
    for index, part in enumerate(parts):
        if not current.is_dir():
            return True
        matches = {child.name.casefold(): child for child in current.iterdir()}
        if part.casefold() not in matches:
            return False
        child = matches[part.casefold()]
        if (index == len(parts) - 1 or child.name != part or child.is_symlink()
                or not child.is_dir()):
            return True
        current = child
    return False


def _write_receipt(root, rows):
    path = root / plugins.RECEIPT
    if rows:
        path.write_text(plugins._json(rows) + '\n', encoding='utf-8')
    elif path.exists():
        path.unlink()


def _component_key(component):
    return component['kind'], component['name'].casefold()


def _remove(root, rows, names):
    by_name = {plugins._reference(row['ref'])[0]: row for row in rows}
    if not isinstance(names, list) or len(names) != len(set(names)) or not set(names) <= by_name.keys():
        raise ValueError('select distinct installed plugin names for removal')
    files = {}
    for name in names:
        row = by_name[name]
        owned = row.get('files')
        if not owned:
            raise ValueError(f'plugin {name} has no file receipt for safe removal')
        files.update(owned)
    for name, expected in files.items():
        path = root / name
        if not path.is_file() or _file_hash(*plugins._read_bytes(path, plugins.MAX_BYTES)) != expected:
            raise ValueError(f'installed plugin file was changed or removed: {name}')
    for name in sorted(files, reverse=True):
        path = root / name
        path.unlink()
        for parent in path.parents:
            if parent == root or any(parent.iterdir()):
                break
            parent.rmdir()
    return [row for row in rows if plugins._reference(row['ref'])[0] not in names]


def install(root, refs, *, library=None, remove=None, expected=None):
    root = Path(root)
    packages = [plugins.load(ref, library) for ref in plugins.references(refs)]
    if expected is not None and any(expected.get(package.receipt()['ref']) != package.sha256 for package in packages):
        raise ValueError('selected plugin no longer matches the pinned catalog')
    rows = installed(root)
    if not packages and not remove:
        return rows
    if remove:
        rows = _remove(root, rows, remove)
    capabilities = manifest.capabilities(root) if packages else {}
    names = {plugins._reference(row['ref'])[0] for row in rows}
    registered = {_component_key(c) for row in rows for c in row.get('components', [])}
    all_roots = set()
    staged = []
    for package in packages:
        missing = manifest.missing_capabilities(package.components, capabilities)
        if missing:
            raise ValueError(f"Harness cannot load {package.name}: {', '.join(missing)}")
        if package.name in names:
            raise ValueError(f'plugin {package.name} already exists in the Harness')
        components, files, roots = _deployment(package, capabilities)
        for component in components:
            kind, name = component['kind'], component['name']
            native = (f'tool_descriptions/{name}.json' if kind == 'tool' else
                      f'middleware/{name}.py' if kind == 'hook' else None)
            key = _component_key(component)
            if key in registered or (native and (root / native).exists()):
                raise ValueError(f'{kind} {name} already exists in the Harness')
            registered.add(key)
        for target in roots:
            folded = PurePosixPath(target.casefold())
            if (_conflict(root, target)
                    or any(folded == path or folded in path.parents or path in folded.parents for path in all_roots)
                    or (target.startswith(capabilities.get('skill', {}).get('directory', '') + '/')
                        and _conflict(root, target + '.md'))):
                raise ValueError(f'plugin destination already exists or overlaps: {target}')
            all_roots.add(folded)
        staged.append((package, components, files))
    for package, components, files in staged:
        for name, (content, executable) in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open('xb') as stream:
                stream.write(content)
            if executable:
                path.chmod(0o755)
        rows.append({**package.receipt(), 'components': components,
                     'files': {name: _file_hash(*data) for name, data in files.items()}})
    _write_receipt(root, rows)
    return rows
