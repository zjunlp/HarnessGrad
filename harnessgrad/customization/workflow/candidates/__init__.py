"""The run's trusted Harness snapshots and its plugin workspace handoff."""
from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
import base64
import os
import shutil
import stat
import tempfile

from harnessgrad.core.source_tree import copy_source, identity
from harnessgrad.improvement.contracts import is_relative_path
from harnessgrad.plugins import install, library

from .. import plugin_authoring, plugin_delivery, plugin_policy
from ..artifacts import apply_plugin_proposal, assemble, basic_check
from ..contracts import identifier, read_json
from ..store import atomic, lock


def initialize(root, config, *, env, plugin_snapshot=None, expected_base=None):
    """Prepare a snapshot and metadata without exposing the source to editing."""
    root, source = Path(root), Path(config['harness'])
    if root.resolve().is_relative_to(source.resolve()) or source.resolve().is_relative_to(root.resolve()):
        raise ValueError('the Base Harness and run directory must not contain one another')
    if problems := basic_check(source):
        details = ' | '.join(problem['detail'] for problem in problems)
        raise ValueError('Base Harness must be prepared before customization: ' + details)
    plugins = config.get('plugins', {})
    protocol = config['protocol']
    library_path, catalog, pins, packages = plugin_delivery.prepare(
        root, plugins, protocol, env=env, snapshot=plugin_snapshot)
    baseline = root / 'versions' / 'baseline'

    if packages:
        with tempfile.TemporaryDirectory(prefix='.base-', dir=root) as directory:
            frozen = Path(directory) / 'harness'
            copy_source(source, frozen)
            base = plugin_delivery.base_metadata(frozen, identity(frozen))
            if expected_base is not None and base != expected_base:
                raise ValueError('selected Base Harness changed before initialization')
            base_plugins = install.installed(frozen)
            sha, _ = assemble(frozen, baseline, plugins['install'], protocol=protocol,
                              load_package=packages.__getitem__)
    else:
        sha, base_plugins = assemble(source, baseline, [], protocol=protocol, expected_base=expected_base)
        base = plugin_delivery.base_metadata(baseline, sha)

    result = {'current': {'path': str(baseline), 'sha256': sha}, 'base_harness': base,
              'base_plugin_receipts': base_plugins, 'plugin_catalog': catalog,
              'plugin_pins': pins, 'plugin_library': library_path,
              'authored_drafts': {}, 'authored_plugins': {}}
    if base['name'] == 'codex':
        runtime = read_json(baseline / 'harness.json').get('_codex_runtime')
        if isinstance(runtime, dict) and isinstance(runtime.get('version'), str):
            result['base_harness_cli_version'] = runtime['version'].removeprefix('codex-cli ')
    return result


def _catalog(state):
    return ({row['ref']: row for row in state['plugin_catalog']}
            | state.get('authored_drafts', {}) | state.get('authored_plugins', {}))


def _offline(env):
    return plugin_delivery.plugin_catalog.offline_mode(env)


def _selection_settings(root, state, env):
    protected = ()
    if 'available' not in state['config'].get('plugins', {}):
        protected = tuple(library.parse_reference(row['ref'])[0] for row in state['base_plugin_receipts'])
    return {'protected': protected, 'offline': _offline(env), 'pins': Path(root) / 'plugin-pins'}


def search(root, state, query='', *, env):
    """Find compatible versions using catalog metadata and installation receipts."""
    if not isinstance(query, str):
        raise ValueError('plugin search requires a text query')
    catalog = _catalog(state)
    settings = _selection_settings(root, state, env)
    current = state['current']['path']
    refs, removable, assessments = plugin_policy.selection(
        current, catalog.values(), state['config']['protocol'], **settings)
    installable = set(refs)
    terms = query.casefold().split()
    rows = []
    for ref, row in sorted(catalog.items()):
        description = {key: row[key] for key in ('ref', 'description', 'domains', 'categories')
                       if key in row}
        description['components'] = [
            {key: component[key] for key in ('kind', 'name', 'format')}
            for component in row['components']]
        description['installable'] = ref in installable
        description['issues'] = assessments[ref]
        if all(term in str(description).casefold() for term in terms):
            rows.append(description)
    return {'available': rows,
            'installed': [row['ref'] for row in install.installed(current)],
            'removable': removable}


@contextmanager
def _directory(root, relative=None, *, create=False):
    """Walk relative directories by descriptor so a role cannot swap in a symlink."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(root, flags)
    try:
        if relative is not None:
            if not is_relative_path(relative):
                raise ValueError('plugin workspace path must be relative')
            for name in relative.split('/'):
                if create:
                    try:
                        os.mkdir(name, dir_fd=fd)
                    except FileExistsError:
                        pass
                child = os.open(name, flags, dir_fd=fd)
                os.close(fd)
                fd = child
        yield fd
    finally:
        os.close(fd)


def checkout(root, state, workspace, ref, destination=None, *, env):
    """Copy an authorized plugin version to a new editable workspace directory."""
    catalog = _catalog(state)
    if ref not in catalog or catalog[ref].get('conflict'):
        raise ValueError('select an unambiguous plugin version from the run catalog')
    package = plugin_delivery.load_package(Path(root), catalog, ref,
                                           library_path=state['plugin_library'], offline=_offline(env))
    destination = destination or 'plugins/' + library.reference_filename(ref, '')
    if not is_relative_path(destination):
        raise ValueError('plugin checkout path must be relative to the working directory')
    parent, _, name = destination.rpartition('/')
    with _directory(workspace, parent or None, create=True) as fd:
        try:
            os.mkdir(name, dir_fd=fd)
        except FileExistsError:
            raise ValueError('plugin checkout needs a new directory: ' + destination) from None
    for path, (content, executable) in sorted(package.files.items()):
        parent, _, name = path.rpartition('/')
        relative = destination + '/' + parent if parent else destination
        with _directory(workspace, relative, create=True) as fd:
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
            with os.fdopen(os.open(name, flags, 0o755 if executable else 0o644, dir_fd=fd), 'wb') as stream:
                stream.write(content)
    return {'ref': ref, 'directory': destination, 'files': sorted(package.files)}


def _workspace_files(workspace, relative):
    files = {}
    size = 0

    def collect(fd, prefix=''):
        nonlocal size
        for name in sorted(os.listdir(fd)):
            path = prefix + name
            library._validate_path(path)
            details = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISDIR(details.st_mode):
                child = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=fd)
                try:
                    collect(child, path + '/')
                finally:
                    os.close(child)
                continue
            if not stat.S_ISREG(details.st_mode) or details.st_nlink != 1:
                raise ValueError('plugin workspace entries must be regular files without links')
            if len(files) >= library.MAX_FILES:
                raise ValueError('plugin exceeds the file count limit')
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            with os.fdopen(os.open(name, flags, dir_fd=fd), 'rb') as stream:
                details = os.fstat(stream.fileno())
                if not stat.S_ISREG(details.st_mode) or details.st_nlink != 1:
                    raise ValueError('plugin workspace entries must be regular files without links')
                content = stream.read(library.MAX_BYTES - size + 1)
            size += len(content)
            if size > library.MAX_BYTES:
                raise ValueError('plugin exceeds the size limit')
            files[path] = (content, bool(details.st_mode & 0o111))

    if not is_relative_path(relative):
        raise ValueError('plugin draft directory must be relative to the working directory')
    with _directory(workspace, relative) as fd:
        collect(fd)
    return files


def author(root, state, workspace, path, job_id, *, name, base=None, env):
    """Register a new or derived plugin from files, with installed version unchanged."""
    if 'available' in state['config'].get('plugins', {}):
        raise ValueError('plugin authoring is disabled for this catalog')
    root = Path(root)
    job_root = root / 'jobs' / identifier(job_id)
    files = _workspace_files(workspace, path)
    catalog = _catalog(state)
    draft = {'name': name}
    original = {}
    if base is not None:
        if base not in catalog or catalog[base].get('conflict'):
            raise ValueError('select an unambiguous base plugin version from the run catalog')
        original = plugin_delivery.load_package(root, catalog, base, library_path=state['plugin_library'],
                                                offline=_offline(env)).files
        draft['base'] = base
    edits = [{'path': name, 'delete': True} for name in sorted(original.keys() - files.keys())]
    edits.extend({'path': name, 'content_b64': base64.b64encode(content).decode('ascii'),
                  'executable': executable}
                 for name, (content, executable) in sorted(files.items())
                 if original.get(name) != (content, executable))
    draft['files'] = edits
    return plugin_authoring.save(root, job_root, draft, catalog=catalog, library_path=state['plugin_library'],
                                 offline=_offline(env))


def assemble_candidate(root, state, job_id, changes, *, env, hypothesis=''):
    """Install only authorized plugin changes and persist a version-bound assembly receipt."""
    root = Path(root)
    job_id = identifier(job_id)
    destination = root / 'versions' / ('proposal-' + job_id)
    receipt = root / 'jobs' / job_id / 'candidate.json'
    parent = state['current']
    catalog = _catalog(state)
    binding = {'parent': parent['sha256'], 'changes': changes, 'hypothesis': hypothesis}
    with lock(receipt.with_suffix('.lock')):
        if receipt.is_file():
            saved = read_json(receipt)
            if saved['binding'] != binding:
                raise ValueError('candidate operation is already bound to different inputs')
            if saved['result']['path'] != str(destination) or not (destination / 'harness.json').is_file():
                raise ValueError('recorded candidate snapshot is unavailable')
            return saved['result']
        if destination.exists():
            # A crash after the staged copy was renamed but before its receipt was saved.
            if Path(parent['path']) == destination:
                raise ValueError('cannot replace the adopted version')
            shutil.rmtree(destination)
        options = plugin_policy.options(parent['path'], catalog.values(), state['config']['protocol'],
                                        **_selection_settings(root, state, env))

        def load_package(ref):
            return plugin_delivery.load_package(root, catalog, ref, library_path=state['plugin_library'],
                                                offline=_offline(env))

        proposal = apply_plugin_proposal(parent['path'], destination,
                                         {'plugin_changes': changes, 'hypothesis': hypothesis},
                                         options=options, load_package=load_package,
                                         protocol=state['config']['protocol'], parent_sha256=parent['sha256'])
        if proposal['problems']:
            raise ValueError('candidate failed static checks: ' + ' | '.join(
                problem['detail'] for problem in proposal['problems']))
        proposal['authored_plugins'] = {
            ref: {key: value for key, value in record.items() if key != 'run_draft'}
            for ref, record in state.get('authored_drafts', {}).items()
            if ref in proposal['plugin_changes']['install']}
        atomic(receipt, {'binding': binding, 'result': proposal})
        return proposal


def deliver(root, state):
    """Publish the run's adopted plugin bundle and promote its generated plugins."""
    return plugin_delivery.publish(Path(root), state)
