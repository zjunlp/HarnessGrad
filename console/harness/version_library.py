"""Named Harness libraries in private Console state. Published directories are immutable.

A library edge records the parent selected at registration. Original snapshot lineage and
Git tree IDs are stored separately. A read never changes a checkout or starts a run.
"""
from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path

from console.harness import round_recovery, round_snapshot
from harnessgrad.core import snapshot
from harnessgrad.execution.harness_validation import check, filesystem_identity, source_identity


_ID = re.compile(r'[0-9a-f]{32}')
_NAME = re.compile(r'[A-Za-z0-9._-]{1,48}')


def _id(text):
    return hashlib.sha256(text.encode()).hexdigest()[:32]


def _label(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 80 or not value.isprintable():
        raise ValueError('Use a label of 1–80 printable characters.')
    return value.strip()


def _directory(parent, key):
    if not isinstance(key, str) or not _ID.fullmatch(key) or parent.is_symlink():
        raise ValueError('Invalid library reference.')
    path = parent / key
    if path.is_symlink() or not path.is_dir():
        raise ValueError('Library or version unavailable.')
    return path


def _read(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 65536:
        raise ValueError('Library record unavailable.')
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError('Invalid library metadata.')
    return data


def _write(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')


def _directories(path):
    return sorted((p for p in path.iterdir() if _ID.fullmatch(p.name) and not p.is_symlink() and p.is_dir()),
                  key=lambda p: p.name)


def _branch_suffix(index):
    """The original line is implicit 'a'. Forks use b, c, ..., z, aa, ab, ..."""
    letters = ''
    while index:
        index, remainder = divmod(index - 1, 26)
        letters = chr(ord('a') + remainder) + letters
    return '-' + letters


def _version_names(versions):
    """Project registration order onto the tree without modifying stored receipts."""
    children = {}
    branches = {}
    for node in versions:
        siblings = children.setdefault(node['parent'], [])
        if siblings:
            # Allocate in registration order across the library. Traversing in tree
            # order here would renumber later forks when adding to an older branch.
            branches[node['id']] = _branch_suffix(len(branches) + 2)
        siblings.append(node)

    stack = [(root, 0, '') for root in children.get(None, [])]
    while stack:
        node, depth, inherited = stack.pop()
        if 'number' in node:
            raise ValueError('Invalid library ancestry.')
        suffix = branches.get(node['id'], inherited)
        node['number'] = f'v1.{depth}{suffix}'
        name = node['label']
        # Only automatic captures have a checkpoint. Never parse user-given labels.
        if node.get('checkpoint'):
            origin = node['origin']
            node['generated'] = 'initial' if node['parent'] is None else 'method'
            if node['parent'] is None:
                name = name.removeprefix('r0 · ')
            else:
                name = name.removesuffix(f" · r{origin['round']} · {origin['run'][-6:]}")
        node['display_name'] = name
        stack.extend((child, depth + 1, suffix) for child in children.get(node['id'], []))
    if any('number' not in node for node in versions):
        raise ValueError('Invalid library ancestry.')


def catalogue(state, *, include_scores=True):
    root = state / 'harness-library'
    if not root.exists():
        return []
    if root.is_symlink():
        raise ValueError('Invalid library directory.')
    libraries = []
    for directory in _directories(root):
        library = _read(directory / 'library.json')
        versions = [_read(p / 'version.json') for p in _directories(directory)]
        library['versions'] = sorted(versions, key=lambda v: (v['created'], v['id']))
        _version_names(library['versions'])
        if include_scores:
            _attach_scores(directory, versions)
        libraries.append(library)
    return sorted(libraries, key=lambda lib: lib['name'].casefold())


def launch_choices(state):
    choices = []
    for library in catalogue(state, include_scores=False):
        nodes = {node['id']: node for node in library['versions']}
        for node in nodes.values():
            lineage = []
            seen = set()
            current = node
            while True:
                if current['id'] in seen:
                    raise ValueError('Invalid library ancestry.')
                seen.add(current['id'])
                lineage.append(current['label'])
                if current['parent'] is None:
                    break
                current = nodes[current['parent']]
            choices.append({'ref': node['ref'], 'library': library['name'],
                            'number': node['number'], 'display_name': node['display_name'],
                            'generated': node.get('generated'), 'method_id': node.get('method_id'),
                            'display_label': node['number'] + ' ' + node['display_name'],
                            'label': ' / '.join(reversed(lineage))})
    return choices


def save_scores(state, library, run, entries):
    """One independently published report per run. Never rewrite a version or a score."""
    root = _directory(state / 'harness-library', library) / 'measurements'
    if root.is_symlink():
        raise ValueError('Invalid measurements directory.')
    root.mkdir(exist_ok=True, mode=0o700)
    report = {'run': run, 'entries': entries}
    target = root / (_id(run) + '.json')
    with tempfile.TemporaryDirectory(dir=root) as staging:
        temp = Path(staging) / 'report'
        _write(temp, report)
        if temp.stat().st_size > 65536:
            raise ValueError('Measurement record too large.')
        try:
            os.link(temp, target)
        except FileExistsError:
            if _read(target) != report:
                raise ValueError('Conflicting measurement record.')


def _attach_scores(directory, versions):
    root = directory / 'measurements'
    if root.is_symlink() or not root.is_dir():
        return
    nodes = {v['id']: v for v in versions}
    for path in root.glob('*.json'):
        report = _read(path)
        for entry in report['entries']:
            node = nodes.get(entry['node'])
            if node:
                node.setdefault('measurements', []).append(dict(entry, run=report['run']))
    for node in versions:
        if 'measurements' in node:
            node['measurements'].sort(key=lambda e: (e['at'], e['round']), reverse=True)


def resolve(state, reference):
    parts = reference.split(':')
    if len(parts) != 3 or parts[0] != 'library':
        raise ValueError('Invalid version reference.')
    library = _directory(state / 'harness-library', parts[1])
    directory = _directory(library, parts[2])
    record = _read(directory / 'version.json')
    tree = directory / 'source'
    if (record.get('ref') != reference or tree.is_symlink() or not tree.is_dir()
            or not all(re.fullmatch(r'[a-f0-9]{64}', str(record.get(key)))
                       for key in ('source_sha', 'filesystem_sha'))):
        raise ValueError('Stored version unavailable.')
    return tree, record


def edit_source(state, reference):
    """Only a verified, pinned library source can seed a new editor candidate."""
    tree, record = resolve(state, reference)
    if (source_identity(tree)['submission_sha256'] != record['source_sha']
            or filesystem_identity(tree)['sha256'] != record['filesystem_sha']):
        raise ValueError('Library version has changed.')
    return tree


def _capture(folder, source, *, find_run, bases, candidates, allowed_bases, local_id, parent_snapshot):
    tree = folder / 'source'
    if not isinstance(source, dict):
        raise ValueError('Choose a version source.')
    kind = source.get('kind')
    if kind == 'round':
        run, n = source.get('run'), source.get('round')
        if not isinstance(run, str) or not re.fullmatch(r'[A-Za-z0-9._-]{1,200}', run) or run in ('.', '..') or type(n) is not int or not 0 <= n <= 999999:
            raise ValueError('Invalid source round.')
        path = find_run(run)
        if path is None or path.is_symlink():
            raise ValueError('Source run unavailable.')
        with round_recovery.open_run_dir(path) as run_fd:
            try:
                with round_recovery.open_snapshot_fd(path, f'round-{n}.json', run_fd=run_fd) as fd:
                    tree.mkdir(mode=0o700)
                    dest = os.open(tree, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                    try:
                        payload = round_snapshot.materialize(fd, dest, run_id=run, round_no=n)
                    finally:
                        os.close(dest)
                _write(folder / 'snapshot.json', payload)
                return payload, {'kind': 'round', 'run': run, 'round': n, 'artifact': 'snapshot'}
            except FileNotFoundError:
                if tree.exists():
                    raise
                round_recovery.copy_state(path, f'state_after_round{n}', tree, run_fd=run_fd,
                                          max_bytes=round_snapshot.MAX_CONTENT)
        origin = {'kind': 'round', 'run': run, 'round': n, 'artifact': 'state'}
    elif kind in ('base', 'candidate'):
        name = source.get('name')
        if not isinstance(name, str) or not _NAME.fullmatch(name) or name in ('.', '..'):
            raise ValueError('Invalid Harness name.')
        if kind == 'base' and name not in allowed_bases():
            raise ValueError('Unknown built-in Harness.')
        round_recovery.copy_state(bases if kind == 'base' else candidates, name, tree,
                                  max_bytes=round_snapshot.MAX_CONTENT)
        origin = {'kind': kind, 'name': name}
    else:
        raise ValueError('Unknown version source.')
    # This is a registration snapshot. Only experiment snapshots supply a measured Git tree.
    path = snapshot.write(folder, 0, tree, run_id=local_id, harness_sha=None, parent_id=parent_snapshot)
    path.rename(folder / 'snapshot.json')
    path.parent.rmdir()
    return snapshot.load(folder / 'snapshot.json'), origin


def _changes(parent_dir, files):
    if parent_dir is None:
        return None
    previous = snapshot.load(parent_dir / 'snapshot.json')['files']
    names = sorted(key for key in files.keys() | previous.keys() if files.get(key) != previous.get(key))
    # Retain a bounded preview in the light-weight catalogue.
    return {'count': len(names), 'paths': [name[:240] for name in names[:12]]}


def register(state, body, *, find_run, bases, candidates, allowed_bases, automatic=None):
    if sys.platform != 'linux':
        return 503, {'error': 'library-unavailable', 'detail': 'Harness version capture requires Linux.'}
    try:
        if not isinstance(body, dict):
            raise ValueError('Invalid registration.')
        new = 'name' in body
        if set(body) != ({'name', 'label', 'source'} if new else {'library', 'parent', 'label', 'source'}):
            raise ValueError('Invalid registration fields.')
        root = state / 'harness-library'
        if root.is_symlink():
            raise ValueError('Invalid library directory.')
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        label = _label(body['label'])
        if new:
            name = _label(body['name'])
            lib_id = _id('auto:' + automatic['key']) if automatic else _id(name.casefold())
            library_dir, parent_id, parent_dir, parent_snapshot = root / lib_id, None, None, None
        else:
            lib_id, parent_id = body['library'], body['parent']
            library_dir = _directory(root, lib_id)
            parent_dir = _directory(library_dir, parent_id)
            parent_snapshot = _read(parent_dir / 'version.json')['snapshot_id']
        vid = _id('auto:' + automatic['key']) if automatic else _id((parent_id or '') + ':' + label)
        ref = f'library:{lib_id}:{vid}'

        def existing():
            _, prior = resolve(state, ref)
            if (automatic and prior.get('checkpoint') == automatic['tree']
                    and prior['parent'] == parent_id):
                return 200, {'library': lib_id, 'version': vid}
            return 409, {'error': 'version-conflict'}

        if automatic and (library_dir / vid).exists():
            return existing()
        with tempfile.TemporaryDirectory(prefix='.register-', dir=root) as scratch:
            stage = Path(scratch) / 'publish'
            stage.mkdir(mode=0o700)
            folder = stage
            if new:
                _write(stage / 'library.json', {'id': lib_id, 'name': name})
                folder = stage / vid
                folder.mkdir(mode=0o700)
            payload, origin = _capture(folder, body['source'], find_run=find_run, bases=bases,
                                       candidates=candidates, allowed_bases=allowed_bases, local_id=ref,
                                       parent_snapshot=parent_snapshot)
            tree = folder / 'source'
            if check(tree):
                raise ValueError('The captured source is not a valid portable Harness.')
            git_tree = payload['harness_sha']
            if not isinstance(git_tree, str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', git_tree):
                git_tree = None
            if automatic and origin.get('artifact') == 'snapshot' and git_tree != automatic['tree']:
                raise ValueError('Measured checkpoint and snapshot disagree.')
            version = {'id': vid, 'ref': ref, 'label': label, 'parent': parent_id, 'origin': origin,
                       'created': time.time_ns() // 1000000, 'snapshot_id': payload['id'],
                       'snapshot_parent': payload['parent_id'], 'git_tree': git_tree,
                       'files': len(payload['files']), 'changes': _changes(parent_dir, payload['files']),
                       'source_sha': source_identity(tree)['submission_sha256'],
                       'filesystem_sha': filesystem_identity(tree)['sha256']}
            if automatic:
                version['checkpoint'] = automatic['tree']
                if automatic.get('method_id'):
                    version['method_id'] = automatic['method_id']
                if parent_dir and not version['changes']['count']:
                    return 200, {'library': lib_id, 'version': parent_id}
            _write(folder / 'version.json', version)
            # Each published destination is nonempty. rename cannot replace a concurrent winner.
            try:
                stage.rename(library_dir if new else library_dir / vid)
            except OSError as exc:
                if exc.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                    raise
                if automatic:
                    return existing()
                try:
                    _, prior = resolve(state, ref)
                except ValueError:
                    prior = {}
                if (prior.get('snapshot_id') == version['snapshot_id'] and prior.get('origin') == origin
                        and prior.get('filesystem_sha') == version['filesystem_sha']):
                    return 200, {'library': lib_id, 'version': vid}
                return 409, {'error': 'name-in-use', 'detail': 'That library or child version name is in use.'}
        return 201, {'library': lib_id, 'version': vid}
    except FileNotFoundError:
        return 409, {'error': 'source-unavailable', 'detail': 'Source files or a retained round snapshot are required.'}
    except (ValueError, snapshot.SnapshotError, OSError) as exc:
        return 400, {'error': 'invalid-version', 'detail': str(exc) if isinstance(exc, ValueError) else 'Could not capture a verified Harness snapshot.'}
