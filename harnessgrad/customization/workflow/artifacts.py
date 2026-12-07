"""Candidate snapshots and authoritative static checks; never execute a proposal."""
from __future__ import annotations

from functools import partial
from pathlib import Path

from harnessgrad.core.source_tree import source_files
from harnessgrad.execution.harness_validation import check
from harnessgrad.plugins import assembly, install
from harnessgrad.plugins import library as plugin_library
from . import plugin_policy, timeline


def assemble(source, destination, refs, *, library=None, protocol=None, remove=None, expected=None, load_package=None,
             expected_base=None):
    validate = None if protocol is None else partial(plugin_policy.check_protocol, protocol=protocol)
    with timeline.span('plugin_candidate_install', operation='assemble') as outcome:
        result = assembly.assemble(source, destination, refs, library=library, remove=remove,
                                   expected=expected, validate=validate, load_package=load_package,
                                   expected_base=expected_base)
        outcome['count'] = len(refs) + len(remove or [])
    for ref in refs:
        timeline.record('plugin_candidate_install', 'completed', operation='install', plugin_ref=ref)
    if remove:
        timeline.record('plugin_candidate_install', 'completed', operation='remove', count=len(remove))
    return result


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


def basic_check(path):
    root = Path(path)
    problems = check(root)
    if problems:
        return problems
    try:
        install.check_loading(root)
    except (OSError, TypeError, ValueError) as exc:
        return [{'code': 'plugin-invalid', 'detail': str(exc)}]
    return []


def apply_plugin_proposal(parent, destination, reply, *, options, load_package, protocol, parent_sha256):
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
    return {'changed': sha != parent_sha256, 'problems': check(destination),
            'path': str(destination), 'sha256': sha, 'hypothesis': reply.get('hypothesis', ''),
            'plugins': installed, 'plugin_changes': {'install': refs, 'remove': remove}}
