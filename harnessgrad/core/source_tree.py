"""Read, copy and identify a Harness source tree."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import shutil
import stat

from .snapshot import collect

EXCLUDED = {'.git', '__pycache__', '.state', '_harnessgrad', '.env', '.venv', 'venv', 'node_modules'}


def source_files(root):
    """Refuse unsafe filesystem objects before copying or reading sources."""
    root = Path(root)
    files = {}

    def visit(directory):
        for path in sorted(directory.iterdir()):
            if path.name in EXCLUDED or path.name.endswith('.pyc'):
                continue
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise ValueError('harness source contains a symlink')
            if stat.S_ISDIR(info.st_mode):
                visit(path)
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                files[str(path.relative_to(root))] = path
            else:
                raise ValueError('harness source contains a special file or hardlink')

    if root.is_symlink() or not root.is_dir():
        raise ValueError('harness must be an ordinary source directory')
    visit(root)
    return files


def copy_source(source, destination):
    files = source_files(source)
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=False)
    for name, path in files.items():
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target)


def identity(root):
    record = json.dumps(collect(root), ensure_ascii=False, sort_keys=True, allow_nan=False)
    return hashlib.sha256(record.encode()).hexdigest()
