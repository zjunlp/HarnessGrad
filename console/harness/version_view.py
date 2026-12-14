"""Browse a library snapshot or compare two pinned versions without checking them out."""
from __future__ import annotations

import base64
import difflib
import json
import os
from pathlib import PurePosixPath

from console.harness import round_snapshot, version_library
from console.harness.assistant_drivers import redact_secrets
from harnessgrad.core import snapshot


_MAX_TEXT = 512 * 1024
_MAX_LINES = 12000


def _files(state, library, node):
    tree, record = version_library.resolve(state, f'library:{library}:{node}')
    path = tree.parent / 'snapshot.json'
    if path.is_symlink() or not path.is_file() or path.stat().st_size > round_snapshot.MAX_JSON:
        raise ValueError('Snapshot unavailable.')
    try:
        payload = snapshot.load(path)
    except snapshot.SnapshotError as exc:
        raise ValueError('Invalid snapshot.') from exc
    if payload['id'] != record['snapshot_id']:
        raise ValueError('Snapshot identity mismatch.')
    return payload['files']


def _size(entry):
    encoded = entry['content_b64']
    return len(encoded) // 4 * 3 - (len(encoded) - len(encoded.rstrip('=')))


def _text(path, entry):
    if entry is None:
        return '', None
    name = PurePosixPath(path).name.lower()
    if name == '.env' or name.startswith('.env.') or name.endswith(('.pem', '.key', '.p12')):
        return '', 'private'
    if _size(entry) > _MAX_TEXT:
        return '', 'large'
    raw = base64.b64decode(entry['content_b64'], validate=True)
    try:
        text = raw.decode('utf8')
    except UnicodeDecodeError:
        return '', 'binary'
    if '\0' in text:
        return '', 'binary'
    if text.count('\n') > _MAX_LINES:
        return '', 'large'
    return redact_secrets(text, os.environ), None


def _compare(before, after):
    paths = [p for p in sorted(before.keys() | after.keys()) if before.get(p) != after.get(p)]
    patch, omitted = [], []
    added = removed = budget = 0
    for path in paths:
        a, b = before.get(path), after.get(path)
        if budget >= _MAX_TEXT or any(ord(c) < 32 for c in path):
            omitted.append(path)
            continue
        old, left = _text(path, a)
        new, right = _text(path, b)
        header = f'diff --git a/{path} b/{path}\n'
        if a is None or b is None:
            header += ('new file mode ' if a is None else 'deleted file mode ') + (
                '100755\n' if (a or b)['executable'] else '100644\n')
        elif a['executable'] != b['executable']:
            header += ('old mode 100755\nnew mode 100644\n' if a['executable']
                       else 'old mode 100644\nnew mode 100755\n')
        if left or right:
            if (left or right) != 'binary':
                omitted.append(path)
                continue
            header += f'Binary files a/{path} and b/{path} differ\n'
        lines = list(difflib.unified_diff(
            old.splitlines(keepends=True), new.splitlines(keepends=True),
            'a/' + path if a else '/dev/null', 'b/' + path if b else '/dev/null'))
        chunk = header + ''.join(line if line.endswith('\n') else line + '\n\\ No newline at end of file\n'
                                 for line in lines)
        if budget + len(chunk) > _MAX_TEXT:
            omitted.append(path)
            continue
        patch.append(chunk)
        budget += len(chunk)
        added += sum(line.startswith('+') for line in lines[2:])
        removed += sum(line.startswith('-') for line in lines[2:])
    return {'hasPatch': True, 'patch': ''.join(patch), 'omitted': omitted,
            'stat': {'files': paths, 'added': added, 'removed': removed}}


def read(state, library=None, node=None, *, file=None, compare=None):
    if library is None:
        return {'libraries': version_library.catalogue(state)}
    files = _files(state, library, node)
    if compare is not None:
        return _compare(_files(state, library, compare), files)
    if file is not None:
        if file not in files:
            raise ValueError('File not in snapshot.')
        text, reason = _text(file, files[file])
        return {'path': file, 'size': _size(files[file]), 'text': text, 'unavailable': reason}
    raw, _ = _text('harness.json', files.get('harness.json'))
    manifest = json.loads(raw or '{}')
    return {'files': [{'path': path, 'size': _size(entry), 'executable': entry['executable']}
                      for path, entry in sorted(files.items())],
            'manifest': {key: manifest[key] for key in ('name', 'version', 'entrypoint', 'backend', 'install')
                         if isinstance(manifest.get(key), str)}}
