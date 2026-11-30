"""Read only approved regular files from the immutable candidate tree."""
import base64
import hashlib
import json
import re
import subprocess
from pathlib import Path, PurePosixPath

from eval.ckpt.git_state import _git_environment

MAX_SOURCE = 8 << 20


def allowed_name(name):
    path = PurePosixPath(name)
    return (name == ".gitignore" or
            (not path.is_absolute() and path.parts and str(path) == name and
             all(not part.startswith(".") and part != "_harnessgrad" for part in path.parts)))


def approved_names(base):
    manifest = json.loads((Path(base) / "harness.json").read_text())
    names = {"harness.json", ".gitignore", manifest["entrypoint"]}
    if manifest.get("install"):
        names.add(manifest["install"])
    for paths in manifest.get("components", {}).values():
        if isinstance(paths, list):
            names.update(name for name in paths if isinstance(name, str))
    return {name for name in names if isinstance(name, str) and allowed_name(name)}


def snapshot(repo, sha, allowed):
    if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", sha):
        return None

    def git(*args):
        return subprocess.check_output(
            ["git", "--no-replace-objects", "-C", str(repo), *args],
            env=_git_environment(), stderr=subprocess.DEVNULL)

    if git("cat-file", "-t", sha).strip() != b"tree":
        return None
    extras = ["ls-files", "--others", "-z", "--", ".", ":(exclude).state/**"]
    manifest = json.loads(git("show", sha + ":harness.json"))
    if (manifest.get("runtime") or {}).get("kind") == "python":
        # Managed native sandboxes explicitly hide the method channel from actors.
        extras.append(":(exclude)_harnessgrad/**")
    if (git("diff", "--no-ext-diff", "--name-only", "-z", sha, "--")
            or git(*extras)):
        return None
    records = []
    total = 0
    for entry in git("ls-tree", "-rlz", sha).split(b"\0"):
        if not entry:
            continue
        meta, raw_name = entry.split(b"\t", 1)
        mode, kind, oid, size = meta.split()
        name = raw_name.decode("utf-8")
        if name not in allowed or mode not in (b"100644", b"100755") or kind != b"blob":
            return None
        total += int(size)
        if total > MAX_SOURCE:
            return None
        records.append((name, mode, oid))
    return {name: [mode == b"100755", base64.b64encode(git("cat-file", "blob", oid)).decode()]
            for name, mode, oid in records}


def materialize(files, repo):
    repo.mkdir(parents=True)
    for name, (executable, data) in files.items():
        if not allowed_name(name) or type(executable) is not bool:
            raise ValueError("invalid candidate source entry")
        dest = repo / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        with dest.open("xb") as stream:
            stream.write(base64.b64decode(data, validate=True))
        dest.chmod(0o755 if executable else 0o644)
    (repo / ".state").mkdir()


def tree_id(repo, expected):
    """Git tree identity of the materialized regular files, including executable bits."""
    if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", expected):
        raise ValueError("invalid candidate tree ID")

    def oid(kind, data):
        header = kind + b" " + str(len(data)).encode() + b"\0"
        return hashlib.new("sha1" if len(expected) == 40 else "sha256", header + data).digest()

    def tree(folder):
        entries = []
        for child in folder.iterdir():
            if child.is_dir():
                if child.name == ".state" and child.parent == repo:
                    continue
                mode, hash_value, suffix = b"40000", tree(child), b"/"
            else:
                mode = b"100755" if child.stat().st_mode & 0o100 else b"100644"
                hash_value, suffix = oid(b"blob", child.read_bytes()), b""
            name = child.name.encode()
            entries.append((name + suffix, mode + b" " + name + b"\0" + hash_value))
        return oid(b"tree", b"".join(row for _, row in sorted(entries)))
    return tree(repo).hex()
