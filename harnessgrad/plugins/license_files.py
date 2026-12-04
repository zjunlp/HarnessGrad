"""Share license documents in the local store and retain them in plugin ZIPs."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tempfile

DIRECTORY = '.licenses'
_NOTICE = re.compile(
    r'(licen[cs]e|copying|notice|copyright)(?:[-_][a-z0-9][a-z0-9_.-]*|\.lesser)?(?:\.(?:txt|md|markdown|rst))?',
    re.ASCII | re.IGNORECASE,
)
_SHA256 = re.compile(r'[0-9a-f]{64}')


def _family(name):
    match = _NOTICE.fullmatch(name)
    if not match:
        return None
    label = match[1].lower()
    return 'license' if label in ('license', 'licence', 'copying') else label


def split(files):
    """Separate root-level legal documents and preserve their exact text."""
    payload, notices = {}, {}
    for name, (content, executable) in files.items():
        if _family(name):
            notices[name] = (content, False)
        else:
            payload[name] = (content, executable)
    return payload, notices


def _git_output(root, env, args, limit):
    with tempfile.TemporaryFile() as output:
        try:
            subprocess.run(['git', '-C', str(root), *args], env=env, check=True,
                           stdout=output, stderr=subprocess.DEVNULL, timeout=20)
        except subprocess.SubprocessError as exc:
            raise ValueError('could not read license documents from the pinned Git revision') from exc
        output.seek(0)
        content = output.read(limit + 1)
    if len(content) > limit:
        raise ValueError('Git license documents exceed the size limit')
    return content


def with_git_notices(files, root, commit, subdir):
    """Inherit each missing kind of notice from the closest pinned ancestor."""
    if subdir is None:
        return files
    from .library import MAX_BYTES, MAX_RECORD_BYTES

    missing = {'license', 'notice', 'copyright'} - set(map(_family, files))
    result = dict(files)
    remaining = MAX_BYTES - sum(len(content) for content, _ in files.values())
    env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
    env['GIT_NO_LAZY_FETCH'] = '1'
    for parent in PurePosixPath(subdir).parents:
        if not missing:
            break
        tree = commit if parent == PurePosixPath('.') else f'{commit}:{parent}'
        found = set()
        entries = _git_output(root, env, ['ls-tree', '-z', tree], MAX_RECORD_BYTES)
        for row in entries.split(b'\0'):
            if not row:
                continue
            header, raw_name = row.split(b'\t', 1)
            name = raw_name.decode('utf-8', errors='replace')
            family = _family(name)
            if family not in missing:
                continue
            mode, kind, oid = header.split()
            if kind != b'blob':
                continue
            if mode not in (b'100644', b'100755'):
                raise ValueError('Git license documents must be regular files')
            content = _git_output(root, env, ['cat-file', 'blob', oid.decode('ascii')], remaining)
            result[name] = (content, False)
            remaining -= len(content)
            found.add(family)
        missing.difference_update(found)
    return result


def _directory(library_root):
    directory = Path(library_root) / DIRECTORY
    if directory.is_symlink():
        raise ValueError('plugin license store cannot be a link')
    return directory


def _store_once(path, content):
    if not (path.exists() or path.is_symlink()):
        with tempfile.TemporaryDirectory(prefix='.license-', dir=path.parent) as directory:
            staged = Path(directory) / 'document'
            staged.write_bytes(content)
            try:
                os.link(staged, path)
            except FileExistsError:
                pass
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError('stored plugin license must be a regular file')


def store(library_root, notices):
    """Publish each distinct legal text once and return per-file references."""
    if not notices:
        return {}
    directory = _directory(library_root)
    directory.mkdir(parents=True, exist_ok=True)
    records = {}
    for name, (content, _) in notices.items():
        digest = hashlib.sha256(content).hexdigest()
        _store_once(directory / digest, content)
        records[name] = digest
    return records


def restore(library_root, records):
    """Read shared legal documents for reconstruction of a plugin's payload."""
    from .library import MAX_BYTES, MAX_FILES, _read_bytes, _validate_path

    if not isinstance(records, dict) or len(records) > MAX_FILES:
        raise ValueError('invalid plugin license records')
    if not records:
        return {}
    directory = _directory(library_root)
    notices, remaining = {}, MAX_BYTES
    for name, digest in records.items():
        _validate_path(name)
        if not _family(name) or not isinstance(digest, str) or not _SHA256.fullmatch(digest):
            raise ValueError('invalid plugin license reference')
        content, _ = _read_bytes(directory / digest, remaining, allow_hardlinks=True)
        notices[name] = (content, False)
        remaining -= len(content)
    return notices
