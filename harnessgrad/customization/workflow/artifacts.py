"""Candidate snapshots and authoritative static checks; never execute a proposal."""
from __future__ import annotations

import difflib
from functools import partial
import hashlib
import json
from pathlib import Path
import stat

from harnessgrad.core.source_tree import EXCLUDED, copy_source, identity, source_files
from harnessgrad.execution.harness_validation import check
from harnessgrad.improvement.contracts import is_relative_path
from harnessgrad.plugins import assembly, install
from harnessgrad.plugins import library as plugin_library
from . import plugin_policy


def assemble(source, destination, refs, *, library=None, protocol=None, remove=None, expected=None, load_package=None):
    validate = None if protocol is None else partial(plugin_policy.check_protocol, protocol=protocol)
    return assembly.assemble(source, destination, refs, library=library, remove=remove,
                             expected=expected, validate=validate, load_package=load_package)


def text_sources(root):
    output = {}
    size = 0
    for name, path in source_files(root).items():
        try:
            content = path.read_text(encoding='utf-8')
        except UnicodeDecodeError:
            continue
        size += len(content.encode())
        if size > 2 * 1024 * 1024:
            raise ValueError('selected source exceeds 2 MiB; configure a narrower harness root')
        output[name] = content
    return output


def source_changes(parent, candidate):
    """Describe actual checked file changes, without running candidate code."""
    before_files, after_files = source_files(parent), source_files(candidate)
    before_text, after_text = text_sources(parent), text_sources(candidate)
    def sha(path):
        if path is None:
            return None
        with path.open('rb') as stream:
            return hashlib.file_digest(stream, 'sha256').hexdigest()
    changes = []
    for name in sorted(before_files.keys() | after_files.keys()):
        before_path, after_path = before_files.get(name), after_files.get(name)
        before, after = sha(before_path), sha(after_path)
        before_executable = bool(before_path.stat().st_mode & 0o111) if before_path else None
        after_executable = bool(after_path.stat().st_mode & 0o111) if after_path else None
        if before == after and before_executable == after_executable:
            continue
        change = {'path': name, 'before_sha256': before, 'after_sha256': after}
        if before_executable != after_executable:
            change.update(before_executable=before_executable, after_executable=after_executable)
        if before == after:
            changes.append(change)
            continue
        if ((name not in before_files or name in before_text)
                and (name not in after_files or name in after_text)):
            lines = difflib.unified_diff(
                before_text.get(name, '').splitlines(keepends=True),
                after_text.get(name, '').splitlines(keepends=True),
                fromfile='parent/' + name, tofile='candidate/' + name)
            change['diff'] = ''.join(line if line.endswith('\n')
                                     else line + '\n\\ No newline at end of file\n' for line in lines)
        else:
            change['binary'] = True
        changes.append(change)
    return changes


def apply_proposal(parent, destination, proposal, *, adaptation=False):
    from methods.apply import apply
    from eval.run.candidate import validate
    if 'no_change' in proposal:
        return {'changed': False, 'problems': [], 'reason': str(proposal['no_change'])}
    edits = proposal.get('files')
    if not isinstance(edits, list):
        raise ValueError('candidate proposal needs a file edit list')
    manifest = None
    ordinary = []
    for edit in edits:
        if (not isinstance(edit, dict) or not is_relative_path(edit.get('path', ''))
                or any(part in EXCLUDED for part in Path(edit['path']).parts)
                or edit['path'] == plugin_library.RECEIPT):
            raise ValueError('candidate edit names a forbidden path')
        if 'old' in edit or 'new' in edit:
            if (not isinstance(edit.get('old'), str) or not isinstance(edit.get('new'), str)
                    or {'find', 'replace', 'content', 'content_b64', 'delete'} & edit.keys()):
                raise ValueError('old/new replacement needs both strings and no competing edit mode')
            # The role contract uses old/new; the shared editor uses find/replace.
            # Keep the original proposal intact for its receipt and retain the
            # shared editor's unique-match, protected-path and size checks.
            edit = {key: value for key, value in edit.items() if key not in ('old', 'new')} | {
                'find': edit['old'], 'replace': edit['new']}
        if adaptation and edit['path'] == 'harness.json':
            if manifest is not None or set(edit) != {'path', 'content'}:
                raise ValueError('adaptation needs one complete manifest')
            manifest = json.loads(edit['content'])
            if not isinstance(manifest, dict):
                raise ValueError('invalid adapted manifest')
        else:
            ordinary.append(edit)
    destination = Path(destination)
    if destination.exists():
        raise ValueError('candidate output must be a fresh directory')
    if ordinary:
        _, problems = apply(Path(parent), destination, ordinary)
    else:
        copy_source(parent, destination)
        problems = []
    if manifest is not None:
        (destination / 'harness.json').write_text(json.dumps(manifest), encoding='utf-8')
    if adaptation:
        # Compatibility must not silently turn the supplied baseline into an
        # improved or degraded policy before the first measurement. Existing
        # behavior files are immutable here; add a wrapper when needed. Manifest
        # metadata is the only existing file this phase may replace.
        before, after = source_files(parent), source_files(destination)
        changed = [name for name, path in before.items()
                   if name != 'harness.json' and (name not in after
                       or after[name].read_bytes() != path.read_bytes()
                       or stat.S_IMODE(after[name].stat().st_mode) != stat.S_IMODE(path.stat().st_mode))]
        if changed:
            problems.append('adaptation changed existing behavior files; preserve their bytes and modes '
                            'and add a compatibility wrapper instead: ' + ', '.join(sorted(changed)))
    # Apply problems and syntax/interface problems are never treated as a score.
    problems += validate(destination)
    if not problems:
        problems.extend(_plugin_problems(destination))
    parent_sha = identity(parent)
    sha = identity(destination)
    return {'changed': parent_sha != sha, 'problems': problems,
            'path': str(destination), 'sha256': sha,
            'hypothesis': proposal.get('hypothesis', '')}


def basic_check(path):
    root = Path(path)
    return check(root) or [{'code': 'plugin-invalid', 'detail': detail} for detail in _plugin_problems(root)]


def _plugin_problems(root):
    try:
        install.check_loading(root)
    except (OSError, TypeError, ValueError) as exc:
        return [str(exc)]
    return []


def apply_plugin_proposal(parent, destination, reply, *, options, load_package, protocol):
    change = reply['plugin_changes']
    if (set(reply) - {'plugin_changes', 'hypothesis'} or not isinstance(change, dict)
            or set(change) != {'install', 'remove'} or not isinstance(change['remove'], list)
            or not all(isinstance(name, str) for name in change['remove'])):
        raise ValueError('plugin_changes needs install and remove lists')
    refs, remove = plugin_library.references(change['install']), change['remove']
    allowed = {row['ref']: row['sha256'] for row in options.get('install', [])}
    if (not (refs or remove) or not set(refs) <= allowed.keys()
            or not set(remove) <= set(options.get('remove', []))):
        raise ValueError('plugin change is outside the authorized catalog')
    sha, installed = assemble(parent, destination, refs, protocol=protocol,
                              remove=remove, expected=allowed, load_package=load_package)
    return {'changed': sha != identity(parent), 'problems': check(destination),
            'path': str(destination), 'sha256': sha, 'hypothesis': reply.get('hypothesis', ''),
            'plugins': installed}
