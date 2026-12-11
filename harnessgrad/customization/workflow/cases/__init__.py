"""Per-case submission, independent review, and immutable evaluation inputs."""
from __future__ import annotations

from collections.abc import Mapping
from contextlib import contextmanager
import json
import os
from pathlib import PurePosixPath
import stat

from harnessgrad.improvement.contracts import reject_json_constant, unique_json_object

from .. import data, source_evidence
from ..contracts import ToolError, identifier


PURPOSES = ('train', 'validation')


def _relative_parts(path):
    if not isinstance(path, str) or not path.strip() or '\x00' in path or '\\' in path:
        raise ToolError('provide a file path relative to the Agent workspace')
    value = PurePosixPath(path)
    parts = value.parts
    if value.is_absolute():
        if parts[:2] != ('/', 'workspace'):
            raise ToolError('files outside /workspace cannot be submitted')
        parts = parts[2:]
    if not parts or '..' in parts:
        raise ToolError('provide a file path below /workspace')
    return parts


@contextmanager
def open_workspace_file(workspace, path):
    """Open one regular file without crossing links or trusting a path lookup twice."""
    parts = _relative_parts(path)
    directories = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    source = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    directory = None
    try:
        directory = os.open(workspace, directories)
        for part in parts[:-1]:
            child = os.open(part, directories, dir_fd=directory)
            os.close(directory)
            directory = child
        file = os.open(parts[-1], source, dir_fd=directory)
    except OSError:
        raise ToolError('workspace file is unavailable or crosses a symbolic link') from None
    finally:
        if directory is not None:
            os.close(directory)
    with os.fdopen(file, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ToolError('submit an ordinary workspace file with one directory entry')
        yield stream


def read_object(workspace, path):
    with open_workspace_file(workspace, path) as stream:
        try:
            value = json.load(stream, object_pairs_hook=unique_json_object, parse_constant=reject_json_constant)
        except (UnicodeError, ValueError) as exc:
            raise ToolError(f'invalid JSON: {exc}') from None
    if not isinstance(value, dict):
        raise ToolError('the submitted file must contain a JSON object')
    return value


def read_scorer(workspace, path, kind=None):
    """Load an Agent-authored script as data; execution belongs to the evaluator."""
    if isinstance(path, str) and path.endswith('.json'):
        definition = read_object(workspace, path)
        if kind is not None and definition.get('kind') != kind:
            raise ToolError('the script kind must match the registered scorer kind')
        return definition
    with open_workspace_file(workspace, path) as stream:
        try:
            script = stream.read().decode('utf-8')
        except UnicodeDecodeError:
            raise ToolError('provide a UTF-8 Python scorer script') from None
    return {'kind': 'text' if kind is None else kind, 'code': script}


def _source_index(sources):
    return sources if isinstance(sources, Mapping) else {source['id']: source for source in sources}


def read_draft(workspace, path, *, purpose, sources, protocol, run_root, goal, scorer_catalog=None):
    if purpose not in PURPOSES:
        raise ToolError('case purpose must be train or validation')
    row = read_object(workspace, path)
    known = _source_index(sources)
    try:
        data.questions([row], sources=known, scorer_catalog=scorer_catalog)
        data.assert_scoring_protocol([row], protocol)
        source_evidence.excerpts([row], known, run_root=run_root, goal=goal)
    except (KeyError, TypeError, AttributeError):
        raise ToolError('one of the question fields has the wrong shape') from None
    return row


def read_review(workspace, path, *, row):
    review = read_object(workspace, path)
    if review.get('id', row['id']) != row['id']:
        raise ToolError('review case ID does not match the assigned draft')
    review.setdefault('id', row['id'])
    try:
        normalized = data.normalize_reviews({'reviews': [review]})
        rows = data.review_result([row], normalized, require_controls=True)
    except (KeyError, TypeError, AttributeError):
        raise ToolError('one of the review fields has the wrong shape') from None
    return normalized['reviews'][0], rows[0] if rows else None


def freeze(approved):
    """Build a dataset snapshot without allowing a scenario family in both partitions."""
    dataset = {purpose: [] for purpose in PURPOSES}
    ids, families = set(), {}
    for purpose, row in approved:
        if purpose not in PURPOSES:
            raise ToolError('case purpose must be train or validation')
        case_id = identifier(row['id'])
        if case_id in ids:
            raise ToolError(f'case {case_id} was included more than once')
        family = identifier(row['family'])
        if families.setdefault(family, purpose) != purpose:
            raise ToolError(f'case family {family} cannot be split between training and validation')
        ids.add(case_id)
        dataset[purpose].append(row)
    for rows in dataset.values():
        rows.sort(key=lambda row: row['id'])
    return dataset
