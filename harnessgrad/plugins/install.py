"""Install components into a disposable Harness copy using declared loading formats."""
from __future__ import annotations

import hashlib
from pathlib import Path, PurePosixPath
import re

from . import codex_marketplace
from . import library as plugin_library
from . import manifest


def _file_hash(content, executable):
    return hashlib.sha256(bytes([executable]) + content).hexdigest()


def installed(root):
    path = Path(root) / plugin_library.RECEIPT
    if not path.exists() and not path.is_symlink():
        return []
    rows = manifest.decode(plugin_library._read_bytes(path, plugin_library.MAX_RECORD_BYTES)[0])
    if not isinstance(rows, list):
        raise ValueError('invalid installed plugin receipts')
    for row in rows:
        if (not isinstance(row, dict) or not plugin_library.RECEIPT_FIELDS <= row.keys()
                or set(row) - plugin_library.RECEIPT_FIELDS - {'components', 'files', 'codex_plugin'}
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
        if 'codex_plugin' in row:
            identifier, _ = plugin_library.parse_reference(row['ref'])
            if (row['codex_plugin'] != codex_marketplace.plugin_id(identifier)
                    or not any(c['kind'] == 'skill' for c in components)):
                raise ValueError('invalid installed Codex plugin identity')
        for file, sha in files.items():
            plugin_library._validate_path(file)
            if not isinstance(sha, str) or not re.fullmatch('[0-9a-f]{64}', sha):
                raise ValueError('invalid installed plugin file digest')
    plugin_library.references([row['ref'] for row in rows])
    return rows


def check_loading(root, *, receipts=None):
    root = Path(root).resolve()
    if receipts is None:
        receipts = installed(root)
    components = [(item, row.get('codex_plugin'))
                  for row in receipts for item in row.get('components', [])]
    if not components:
        return
    capabilities = manifest.capabilities(root)
    missing = manifest.missing_capabilities([item for item, _ in components], capabilities)
    if missing:
        raise ValueError(f"Harness no longer declares: {', '.join(missing)}")
    for item, native_id in components:
        kind = item['kind']
        if kind == 'mcp':
            manifest.mcp_config(item.get('config'))
        if 'path' not in item and kind == 'mcp':
            continue
        path = manifest.file_path(item.get('path'))
        if kind == 'skill':
            directory = capabilities['skill']['directory']
            if native_id:
                if capabilities['skill'].get('installation') != 'codex-marketplace':
                    raise ValueError('Harness no longer supports native Codex plugin installation')
                plugin_root = codex_marketplace.plugin_directory(native_id)
                directory = (plugin_root / 'skills').as_posix()
                plugin_manifest = root / plugin_root / '.codex-plugin/plugin.json'
                if not plugin_manifest.is_file() or plugin_manifest.resolve() != plugin_manifest:
                    raise ValueError(f'missing candidate-owned Codex plugin manifest: {native_id}')
            if path != f"{directory}/{item['name']}":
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
    codex_marketplace.check(root, receipts)


def _deployment(package, capabilities, native_id):
    files, components, roots = {}, [], []
    asset_root = 'plugins/' + plugin_library.identifier_slug(package.identifier)
    if any(c['kind'] != 'skill' for c in package.components):
        roots.append(asset_root)
        files.update({f'{asset_root}/{name}': value for name, value in package.files.items()})
    if native_id:
        native_root = codex_marketplace.plugin_directory(native_id).as_posix()
        roots.append(native_root)
        version = f'0.0.0+{package.version}' if package.version == package.sha256 else package.version
        descriptor = {'name': package.name, 'version': version, 'skills': './skills/'}
        files[f'{native_root}/.codex-plugin/plugin.json'] = (plugin_library._json(descriptor).encode(), False)
    for component in package.components:
        row = dict(component)
        kind = row['kind']
        if kind == 'skill':
            prefix = '' if row['path'] == '.' else row['path'] + '/'
            directory = f'{native_root}/skills' if native_id else capabilities['skill']['directory']
            plugin_library._validate_path(directory)
            row['path'] = f"{directory}/{row['name']}"
            if not native_id:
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
    path = root / plugin_library.RECEIPT
    if rows:
        path.write_text(plugin_library._json(rows) + '\n', encoding='utf-8')
    elif path.exists():
        path.unlink()


def _component_key(component, native_id):
    return component['kind'], component['name'].casefold(), native_id if component['kind'] == 'skill' else None


def _remove(root, rows, names):
    by_name = {plugin_library.parse_reference(row['ref'])[0]: row for row in rows}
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
        if not path.is_file() or _file_hash(*plugin_library._read_bytes(path, plugin_library.MAX_BYTES)) != expected:
            raise ValueError(f'installed plugin file was changed or removed: {name}')
    for name in sorted(files, reverse=True):
        path = root / name
        path.unlink()
        for parent in path.parents:
            if parent == root or any(parent.iterdir()):
                break
            parent.rmdir()
    return [row for row in rows if plugin_library.parse_reference(row['ref'])[0] not in names]


def install(root, refs, *, library=None, remove=None, expected=None, load_package=None):
    root = Path(root)
    refs = plugin_library.references(refs)
    if load_package is None:
        packages = [plugin_library.load(ref, library) for ref in refs]
    else:
        packages = [load_package(ref) for ref in refs]
        if any(package.receipt()['ref'] != ref for ref, package in zip(refs, packages)):
            raise ValueError('loaded plugin does not match its requested reference')
    if expected is not None and any(expected.get(ref) != package.sha256 for ref, package in zip(refs, packages)):
        raise ValueError('selected plugin no longer matches the pinned catalog')
    previous = rows = installed(root)
    if not packages and not remove:
        return rows
    if remove:
        rows = _remove(root, rows, remove)
    capabilities = manifest.capabilities(root) if packages else {}
    names = {plugin_library.parse_reference(row['ref'])[0] for row in rows}
    registered = {_component_key(c, row.get('codex_plugin'))
                  for row in rows for c in row.get('components', [])}
    all_roots = set()
    staged = []
    for package in packages:
        missing = manifest.missing_capabilities(package.components, capabilities)
        if missing:
            raise ValueError(f"Harness cannot load {package.name}: {', '.join(missing)}")
        if package.identifier in names:
            raise ValueError(f'plugin {package.identifier} already exists in the Harness')
        native_id = None
        if (capabilities.get('skill', {}).get('installation') == 'codex-marketplace'
                and any(c['kind'] == 'skill' for c in package.components)):
            native_id = codex_marketplace.plugin_id(package.identifier)
        components, files, roots = _deployment(package, capabilities, native_id)
        for component in components:
            kind, name = component['kind'], component['name']
            native = (f'tool_descriptions/{name}.json' if kind == 'tool' else
                      f'middleware/{name}.py' if kind == 'hook' else None)
            key = _component_key(component, native_id)
            if key in registered or (native and (root / native).exists()):
                raise ValueError(f'{kind} {name} already exists in the Harness')
            registered.add(key)
        for target in roots:
            folded = PurePosixPath(target.casefold())
            if (_conflict(root, target)
                    or any(folded == path or folded in path.parents or path in folded.parents for path in all_roots)
                    or (not native_id and target.startswith(capabilities.get('skill', {}).get('directory', '') + '/')
                        and _conflict(root, target + '.md'))):
                raise ValueError(f'plugin destination already exists or overlaps: {target}')
            all_roots.add(folded)
        staged.append((package, components, files, native_id))
    rows = list(rows)
    for package, components, files, native_id in staged:
        for name, (content, executable) in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open('xb') as stream:
                stream.write(content)
            if executable:
                path.chmod(0o755)
        rows.append({**package.receipt(), 'components': components,
                     **({'codex_plugin': native_id} if native_id else {}),
                     'files': {name: _file_hash(*data) for name, data in files.items()}})
    codex_marketplace.update(root, previous, rows)
    _write_receipt(root, rows)
    return rows
