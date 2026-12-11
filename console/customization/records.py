"""Small, operator-facing projections. Never serialize arbitrary job input or state."""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import stat


def pair(zh, en):
    return {'zh': zh, 'en': en}


def row(id, title, *, status=None, subtitle=None, tag=None, at=None, role=None, kind=None,
        links=None, blocks=None, version=None, category=None, purpose=None):
    values = {'id': id, 'title': title, 'status': status, 'subtitle': subtitle, 'tag': tag,
              'at': at, 'role': role, 'kind': kind, 'links': links, 'blocks': blocks,
              'version': version, 'category': category, 'purpose': purpose}
    return {key: value for key, value in values.items() if value is not None}


def link(section, id, label):
    return {'section': section, 'id': id, 'label': label}


def block(label, text, *, code=False):
    return {'label': label, 'text': text, 'code': code}


def table(label, headers, rows):
    return {'label': label, 'headers': headers, 'rows': rows}


@contextmanager
def safe_open(run, relative):
    """Open a regular file beneath the supplied trusted root, without following links."""
    path = Path(relative)
    if path.is_absolute() or '..' in path.parts or not path.name:
        raise ValueError('expected a path inside the run')
    directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(run, directory)
    try:
        for part in path.parts[:-1]:
            next_fd = os.open(part, directory, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        file_fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    finally:
        os.close(fd)
    with os.fdopen(file_fd, 'rb') as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
            raise ValueError('expected a private regular file')
        yield stream


def read_bytes(run, relative, limit=None):
    with safe_open(run, relative) as stream:
        data = stream.read() if limit is None else stream.read(limit + 1)
        if limit is not None and len(data) > limit:
            raise ValueError('file exceeds the registered size')
        return data


def read_text(run, relative, encoding='utf-8'):
    return read_bytes(run, relative).decode(encoding)


def read_json(run, relative):
    return json.loads(read_text(run, relative))


def _archive_root(run, state, env):
    """The sole external archive allowed is the operator's pinned per-run directory."""
    import re

    configured = env.get('HG_CUSTOMIZATION_DOWNLOAD_DIR')
    uid = state.get('run_id')
    if not configured or not isinstance(uid, str) or not re.fullmatch(r'[a-f0-9]{32}', uid):
        return None
    root = Path(configured).expanduser()
    if root.is_absolute():
        archive = run / 'research-sources'
        expected = root.resolve() / uid
        if archive.is_symlink() and archive.readlink() == expected and not expected.is_symlink():
            return expected
    return None


def _redactor(*environments):
    from harnessgrad.customization.workflow.activity import _secret_pattern
    from harnessgrad.customization.workflow.pi_activity import safe_text

    secrets = _secret_pattern(*environments)

    def clean(value):
        if isinstance(value, str):
            return safe_text(value, secrets)
        if isinstance(value, dict):
            # Keep schema tokens intact even if a local model uses a one-character placeholder key.
            tokens = {'section', 'status', 'kind', 'role', 'group', 'purpose'}
            return {key: item if key in tokens else clean(item) for key, item in value.items()}
        if isinstance(value, (tuple, list)):
            return [clean(item) for item in value]
        return value
    return clean


_FACETS = ('status', 'kind', 'purpose', 'category')
_SEARCH_FIELDS = ('id', 'title', 'subtitle', 'tag', 'role', 'version', *_FACETS)


def _text_values(value):
    if isinstance(value, str):
        yield value
    elif type(value) is int:
        yield str(value)
    elif isinstance(value, dict):
        for language in ('zh', 'en'):
            if isinstance(value.get(language), str):
                yield value[language]


def _listing(items, clean, *, page, page_size, filters=None):
    filters = filters or {}
    query = filters.get('q', '').strip().casefold()
    selected = {key: filters[key] for key in _FACETS if filters.get(key)}
    facets = {key: set() for key in _FACETS}
    start = (page - 1) * page_size
    stop = start + page_size
    total = 0
    matches = []
    for item in items:
        values = {key: item.get(key) for key in _FACETS}
        values['category'] = clean(values['category'])
        for key, value in values.items():
            if isinstance(value, str) and value:
                facets[key].add(value)
        if any(values[key] != value for key, value in selected.items()):
            continue
        visible = None
        if query:
            # Search redacted row metadata, including both languages of localized text.
            visible = clean(item)
            searchable = ' '.join(token for key in _SEARCH_FIELDS for token in _text_values(visible.get(key)))
            if query not in searchable.casefold():
                continue
        if start <= total < stop:
            matches.append(visible if visible is not None else clean(item))
        total += 1
    return {'rows': matches, 'next_page': page + 1 if total > stop else None, 'total': total,
            'facets': {key: sorted(values, key=lambda value: (value.casefold(), value)) for key, values in facets.items()}}


def project(run, state, env, section, *, record_id=None, page=None, page_size, filters=None, revision_of=None,
            secret_environments=()):
    from . import assessments, improvements, insights, questions, sources

    if revision_of is not None:
        return questions.latest_revision(state, revision_of)

    lists = {'activity': insights, 'sources': sources, 'tasks': questions,
             'evaluation': assessments, 'plugins': improvements}
    clean = _redactor(env, *secret_environments)
    if record_id is None:
        items = lists[section].rows(run, state)
        if section in ('evaluation', 'plugins'):
            items = sorted(items, key=lambda item: item.get('at') or 0, reverse=True)
        return _listing(items, clean, page=page, page_size=page_size, filters=filters)
    if section == 'sources':
        record = sources.detail(run, state, record_id, archive_root=_archive_root(run, state, env))
    elif section in lists:
        record = lists[section].detail(run, state, record_id)
    else:
        reader = {'event': insights.event, 'overview': insights.overview, 'delivery': insights.delivery}[section]
        record = reader(run, state, record_id)
    return clean(record)
