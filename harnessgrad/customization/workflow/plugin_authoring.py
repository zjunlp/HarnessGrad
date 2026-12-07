"""Turn Improve's run-local plugin edits into versioned candidate packages."""
from __future__ import annotations

import base64
from dataclasses import replace
from pathlib import PurePosixPath

from harnessgrad.plugins import library, license_files, local_store, manifest, presentation

from . import plugin_delivery, timeline
from .contracts import digest, read_json
from .store import atomic

PUBLISHER = 'generated'
_FILE_ACTIONS = {'content', 'content_b64', 'delete'}


def _edited_files(original, edits):
    if not isinstance(edits, list) or not edits:
        raise ValueError('a plugin draft needs a nonempty files list')
    files = dict(original)
    edited = set()
    for edit in edits:
        if not isinstance(edit, dict) or set(edit) - (_FILE_ACTIONS | {'path', 'executable'}):
            raise ValueError('invalid plugin draft file edit')
        path = edit.get('path')
        library._validate_path(path)
        if path in edited:
            raise ValueError('a plugin draft cannot edit the same path twice')
        edited.add(path)
        action = edit.keys() & _FILE_ACTIONS
        if len(action) != 1:
            raise ValueError('a plugin draft file needs one content or delete operation')
        if 'delete' in action:
            if edit['delete'] is not True or path not in files or 'executable' in edit:
                raise ValueError('plugin draft deletion must name an existing file')
            del files[path]
            continue
        field, = action
        value = edit[field]
        executable = edit.get('executable', files.get(path, (b'', False))[1])
        if not isinstance(value, str) or type(executable) is not bool:
            raise ValueError('plugin draft content must be text with an optional executable flag')
        try:
            content = value.encode('utf-8') if field == 'content' else base64.b64decode(value, validate=True)
        except ValueError as exc:
            raise ValueError('invalid text or base64 content in plugin draft') from exc
        files[path] = (content, executable)
    return files


def _draft_package(draft, available, load, proposal_id):
    if not isinstance(draft, dict) or set(draft) not in ({'name', 'files'}, {'name', 'base', 'files'}):
        raise ValueError('a plugin draft needs name, files and an optional base reference')
    name = manifest.name(draft['name'])
    identifier = f'{PUBLISHER}/{name}'
    base_id, entry, base = None, {}, None
    if 'base' in draft:
        ref = draft['base']
        base_id, _ = library.parse_reference(ref)
        entry = available.get(ref)
        if entry is None or entry.get('conflict'):
            raise ValueError('plugin draft base must be an available version without a catalog conflict')
        base = load(ref)

    original = base.files if base is not None else {}
    files = _edited_files(original, draft['files'])
    source = {'kind': 'generated', 'job': proposal_id}
    if base is not None:
        for path, old in original.items():
            if license_files._family(PurePosixPath(path).name) and files.get(path) != old:
                raise ValueError('plugin drafts must preserve inherited license and notice files')
        files = manifest.with_requirements(files, library._skill_name,
                                           external_knowledge=base.external_knowledge, network=base.network)
        origin = entry.get('source', base.source)
        upstream = entry.get('upstream', origin.get('upstream') if origin.get('kind') == 'generated' else origin)
        if upstream:
            source['upstream'] = upstream
        source['derived_from'] = {'ref': draft['base'], 'sha256': base.sha256}

    payload, notices = license_files.split(files)
    package = library._package(payload | notices, source=source, publisher=PUBLISHER)
    if package.identifier != identifier:
        raise ValueError('plugin draft name must match its plugin.json or SKILL.md')
    if base is not None and package.sha256 == base.sha256:
        raise ValueError('plugin draft does not change the base package contents')
    return package, base_id, entry


def save(root, job_dir, draft, *, catalog, library_path, offline=False):
    """Pin one immutable draft independently of the candidate it may be used in."""
    token = digest([str(root.resolve()), job_dir.name, draft])
    receipt = job_dir / 'plugin-drafts' / f'{token}.json'
    if receipt.is_file():
        return read_json(receipt)

    with timeline.span('plugin_authoring', directory=root, operation='save', count=1):
        def load(ref):
            return plugin_delivery.load_package(root, catalog, ref, library_path=library_path, offline=offline)

        package, base_id, entry = _draft_package(draft, catalog, load, job_dir.name)
        occupied = {library.parse_reference(ref)[0] for ref in catalog}
        if package.identifier in occupied and package.identifier != base_id:
            raise ValueError('plugin draft name is already in use; select its base version to revise it')
        version = local_store.reserve_version(library_path, package.identifier, token)
        package = replace(package, version=version)
        plugin_delivery._pin_package(root, package)
        description = presentation.extract(package.files, package.components)
        record = {**package.describe(), 'reservation': token, 'run_draft': True}
        if 'description' in description:
            record['description'] = description['description']
        for key in ('domains', 'categories', 'license'):
            if key in entry:
                record[key] = entry[key]
        atomic(receipt, record)
        return record


def saved_drafts(job_dir):
    records = {}
    for receipt in sorted((job_dir / 'plugin-drafts').glob('*.json')):
        record = read_json(receipt)
        if record['reservation'] != receipt.stem or record['source']['job'] != job_dir.name:
            raise ValueError('plugin draft receipt belongs to a different job')
        records[record['ref']] = record
    return records
