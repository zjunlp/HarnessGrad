"""Source-only operations. Host-protected paths never enter the source digest."""

from __future__ import annotations

import hashlib
import os
import stat
from pathlib import Path


def require(ok, why):
    if not ok:
        raise ValueError(why)


def files(root, cli):
    root = Path(root)
    require(root.is_dir() and not root.is_symlink(), "invalid source tree")
    found = {}
    for folder, dirs, names in os.walk(root):
        path = Path(folder)
        dirs[:] = sorted(n for n in dirs if n not in cli._NOT_HARNESS)
        for name in dirs:
            require(not (path / name).is_symlink(), "linked source directory")
        for name in sorted(names):
            p = path / name
            rel = p.relative_to(root)
            if not cli._is_harness_file(rel):
                continue
            st = p.lstat()
            require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, "non-regular source")
            found[rel] = (st.st_mode & 0o111 != 0, p.read_bytes())
    return found


def digest(tree, cli):
    h = hashlib.sha256()
    for rel, (executable, data) in sorted(files(tree, cli).items()):
        key = rel.as_posix().encode()
        h.update(len(key).to_bytes(4, "big") + key + bytes([executable]))
        h.update(len(data).to_bytes(8, "big"))
        h.update(data)
    return h.hexdigest()


def delta(old, new, cli):
    a, b = files(old, cli), files(new, cli)
    changed = sorted(str(k) for k in (a.keys() | b.keys()) if a.get(k) != b.get(k))
    return cli.candidate_edits(new, old, changed)
