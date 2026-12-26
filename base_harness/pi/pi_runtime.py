"""Prepared bindings for the Pi standalone release and candidate-owned source."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import platform
import re
import stat

RECORD = "_pi_runtime"
SCHEMA = 1
EDITABLE_SCHEMA = 2
UNVERIFIED_RECEIPT = "unverified-installation.json"
RELEASE_VERSION = re.compile(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?")
SOURCE_RELEASES = {
    "1.6.0": ("faac585884ae2c013a6b1400f3e9e77f10b34bac",
              "14519e288e84e713629b220bb6ade6818e32d4ff23f205fd80a7cc49dedc413e"),
    "1.7.0": ("fb0fe823539f6d04850f6e34748c01f01f212e1f",
              "e563ac817144441720a91873451260509fea21769b570d5a155f71f34798267f"),
    "1.8.0": ("867444aa64f64a5dd69efe74a620530fa5fd37ea",
              "ab0e8903c835ef4631e341049cefb4fd713cd1aaf6a5a3bb783a4b0d7f637d6e"),
    "1.9.1": ("85d8aa1104042064da11f68c1f77cbd931dbb769",
              "0a518ffda29b1157884a60fe573d614e8a73a52749a7c9e1ea9ada11668435f6"),
    "1.10.0": ("23b38e60d3506a7fefc2b31db65e680f4d7a8350",
              "72f70d8e9cfa430a7ab26761655e6e240fb706e7641af8377c481e2166b1a612"),
    "1.11.0": ("968e93846beaa5c881d32ed95dd8b7be072e323f",
              "74f2987a961c9ae631f22d1d739eecad8f3091da66e6aee44eb96e3c8ce09374"),
    "1.12.0": ("145f6b3a1f9239e82e587ad60a17290227ae1b55",
              "fd11c78280adc9c2c06e4c013e7639c598d4cc8e9a260c25160c294e7b64689d"),
}
TOOL_VERSION = re.compile(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}")
SOURCE_CLI = "packages/coding-agent/src/cli.ts"
SOURCE_RESOLVER = "packages/coding-agent/src/experimental/source-resolver.ts"
REMEDY = "prepare a copy with harnessgrad harness install pi"
RELEASES = {
    "1.6.0": {
        "x86_64": ("pi-linux-x64.tar.gz", "ef77dbe4379b3bdeb425a1e1b862fa3c915c255000dfe4965c98eee96a5765d1"),
        "aarch64": ("pi-linux-arm64.tar.gz", "5404547b9739be596d50ae7142c52535899e8e7dd37a7bace9be593e0355b468"),
    },
    "1.7.0": {
        "x86_64": ("pi-linux-x64.tar.gz", "42f7ed67e83f727fe51dd2746d50dc45c7d1784159a9518296a282402ac68f4a"),
        "aarch64": ("pi-linux-arm64.tar.gz", "cd209cfc90fb94fb4b00ccd785a8d64a4a154f924e52f88febeb6cf36d5c9a24"),
    },
    "1.8.0": {
        "x86_64": ("pi-linux-x64.tar.gz", "acb943e33e71fe6f4db786f869724d3f43fa20dccac5d6b6b7e0d7461831a2f0"),
        "aarch64": ("pi-linux-arm64.tar.gz", "028f26cc2d025091b994193660d5dc08ad50a71b4ec14928661ae3c9ab6e2f9e"),
    },
    "1.9.1": {
        "x86_64": ("pi-linux-x64.tar.gz", "14ec898a01f6d0b7ab5a7ce4f91727a34f643ad4061bf1da33bdf3b9a0b242a0"),
        "aarch64": ("pi-linux-arm64.tar.gz", "b746a2f2b2f0bb1d6c6219ae370c23b91170b33652423d6f138fce703f00f225"),
    },
    "1.10.0": {
        "x86_64": ("pi-linux-x64.tar.gz", "9d3ab63c88f9974b74526b206592f50b2ef6e5858a5016d174a0234b28a6bd82"),
        "aarch64": ("pi-linux-arm64.tar.gz", "8a481b3a167f8442813e2263b1f6025a99480ac39b1d02f841b4627a8b2aaaba"),
    },
    "1.11.0": {
        "x86_64": ("pi-linux-x64.tar.gz", "347e2f9f2a33eca08b60587e227ea9262772bf1f344708a9b7fc31f7d2bcb6ba"),
        "aarch64": ("pi-linux-arm64.tar.gz", "d13dfb0ea87bbac2b740b7a290e44aeded314aef8376a709cb01254528186ca9"),
    },
    "1.12.0": {
        "x86_64": ("pi-linux-x64.tar.gz", "993e539ef8b49a0b90e6ea2bf343521af1f340917e4bbeef66c30b71711a0966"),
        "aarch64": ("pi-linux-arm64.tar.gz", "5c3c02ebf6df79153b7dba9642b57f42868e00bc6439f43c258b80bb6ac270b7"),
    },
}


def asset(version: str, machine: str) -> tuple[str, str]:
    if version not in RELEASES:
        raise ValueError(f"Unknown Pi release {version!r}")
    if machine not in RELEASES[version]:
        raise ValueError(f"Unsupported Pi Linux architecture {machine!r}")
    return RELEASES[version][machine]


def unverified_asset(machine: str) -> str:
    if machine != "x86_64":
        raise ValueError(f"Unsupported architecture for unverified Pi releases: {machine!r}")
    return "pi-linux-x64.tar.gz"


def _inventory(root: Path) -> str:
    entries = []
    for path in sorted(root.rglob("*")):
        mode = path.lstat().st_mode
        if stat.S_ISDIR(mode):
            kind, sha = "directory", None
        elif stat.S_ISREG(mode):
            kind = "file"
            with path.open("rb") as stream:
                sha = hashlib.file_digest(stream, "sha256").hexdigest()
        else:
            raise ValueError(f"Pi release contains an unsupported entry: {path}")
        entries.append([path.relative_to(root).as_posix(), kind, stat.S_IMODE(mode), sha])
    return hashlib.sha256(json.dumps(entries, separators=(",", ":")).encode()).hexdigest()


def installation(root: Path, version: str, *, forbidden: tuple[Path, ...] = (),
                 unverified_sha256: str | None = None) -> dict:
    machine = platform.machine()
    if unverified_sha256 is None:
        asset_name, archive_sha256 = asset(version, machine)
    else:
        if not RELEASE_VERSION.fullmatch(version) or not re.fullmatch(r"[0-9a-f]{64}", unverified_sha256):
            raise ValueError("Invalid unverified Pi release binding")
        asset_name, archive_sha256 = unverified_asset(machine), unverified_sha256
    if (platform.system() != "Linux" or not root.is_absolute() or root.resolve(strict=True) != root
            or root.name != "pi" or not root.parent.name.startswith("install-")
            or root.parent.parent.name != machine or root.parent.parent.parent.name != version):
        raise ValueError(f"Invalid Pi release directory; {REMEDY}")
    blocked = (*forbidden, Path("/tmp"), Path("/var/tmp"), Path("/usr"), Path("/etc"),
               Path("/proc"), Path("/sys"), Path("/dev"), Path("/run"), Path.home() / ".config",
               Path.home() / ".ssh", Path.home() / ".pi")
    if any(root.is_relative_to(path.resolve()) or path.resolve().is_relative_to(root) for path in blocked):
        raise ValueError(f"Pi runtime overlaps a protected directory: {root}")
    if any(char in str(root) for char in (",", "\n", "\r")):
        raise ValueError(f"Pi runtime path cannot be bound: {root}")
    binary, manifest = root / "pi", root / "package.json"
    inventory = _inventory(root)
    if not binary.is_file() or not os.access(binary, os.X_OK) or not manifest.is_file():
        raise ValueError(f"Pi release is missing its executable or package metadata; {REMEDY}")
    with binary.open("rb") as stream:
        if stream.read(4) != b"\x7fELF":
            raise ValueError(f"Pi release executable must be ELF; {REMEDY}")
    metadata = json.loads(manifest.read_text(encoding="utf-8"))
    if metadata.get("name") != "@earendil-works/pi-coding-agent" or metadata.get("version") != version:
        raise ValueError(f"Pi release metadata differs from {version}; {REMEDY}")
    return {"schema": SCHEMA, "version": version, "architecture": machine, "asset": asset_name,
            "archive_sha256": archive_sha256, "inventory_sha256": inventory,
            "argv": [str(binary)], "runtime_paths": [str(root)], "cacheable": True,
            **({"verified": False} if unverified_sha256 is not None else {})}


def editable(harness, manifest):
    record = manifest.get(RECORD)
    if not isinstance(record, dict) or record.get("schema") != EDITABLE_SCHEMA:
        raise ValueError(f"Pi source runtime is unprepared; {REMEDY}")
    version = record.get("version")
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError("Pi editable mode requires Linux x86-64")
    if not isinstance(version, str) or not RELEASE_VERSION.fullmatch(version):
        raise ValueError("Invalid Pi source release version")
    paths = manifest.get("runtime_paths")
    if (manifest.get("runtime") != {"kind": "npm", "source": "pi"} or not isinstance(paths, list)
            or len(paths) != 1 or not isinstance(paths[0], str)):
        raise ValueError("Invalid Pi editable runtime binding")
    node_version, npm_version = record.get("node_version"), record.get("npm_version")
    if any(not isinstance(v, str) or not TOOL_VERSION.fullmatch(v) for v in (node_version, npm_version)):
        raise ValueError("Invalid Pi Node.js/npm toolchain versions")
    node = Path(paths[0])
    if (not node.is_absolute() or node.name != f"node-v{node_version}-linux-x64" or node.resolve(strict=True) != node
            or not (node / "bin/node").is_file()):
        raise ValueError("Invalid Pi Node.js toolchain directory")
    if record.get("verified") is False:
        commit, sha = record.get("release_commit"), record.get("source_archive_sha256")
        if (not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}", commit)
                or not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{64}", sha)):
            raise ValueError("Invalid unverified Pi source release binding")
        verification = {"verified": False}
    else:
        if version not in SOURCE_RELEASES:
            raise ValueError(f"Unknown Pi source release {version!r}")
        commit, sha = SOURCE_RELEASES[version]
        verification = {}
    expected = {"schema": EDITABLE_SCHEMA, "version": version, "release_commit": commit,
                "source_archive_sha256": sha, "node_version": node_version, "npm_version": npm_version,
                "node_sha256": record.get("node_sha256"), "npm_sha256": record.get("npm_sha256"),
                **verification}
    if record != expected or any(
        not isinstance(record.get(key), str) or not re.fullmatch(r"[0-9a-f]{64}", record[key])
        for key in ("node_sha256", "npm_sha256")
    ):
        raise ValueError("Invalid Pi editable release receipt")
    source = harness / "pi"
    if source.resolve() != harness.resolve() / "pi":
        raise ValueError("Pi source directory must belong to the candidate")
    for name in (SOURCE_CLI, SOURCE_RESOLVER):
        path = source / name
        if path.resolve(strict=True) != path or not path.is_file():
            raise ValueError("Pi source entrypoints must belong to the candidate")
    return {**record, "argv": [str(node / "bin/node"), "--import", (source / SOURCE_RESOLVER).as_uri(),
                                str(source / SOURCE_CLI)], "runtime_paths": paths}


def resolve(harness: Path, _env: dict, *, forbidden: tuple[Path, ...] = ()) -> dict:
    manifest = json.loads((harness / "harness.json").read_text(encoding="utf-8"))
    if (manifest.get("runtime") or {}).get("kind") == "npm":
        return editable(harness, manifest)
    record = manifest.get(RECORD)
    if not isinstance(record, dict) or record.get("schema") != SCHEMA:
        raise ValueError(f"Pi runtime is unprepared; {REMEDY}")
    paths = record.get("runtime_paths")
    if (not isinstance(paths, list) or len(paths) != 1 or not isinstance(paths[0], str)
            or manifest.get("runtime_paths") != paths or not isinstance(record.get("version"), str)):
        raise ValueError(f"Invalid Pi runtime binding; {REMEDY}")
    experimental = record["archive_sha256"] if record.get("verified") is False else None
    if installation(Path(paths[0]), record["version"], forbidden=(*forbidden, harness),
                    unverified_sha256=experimental) != record:
        raise ValueError(f"Pi runtime changed; {REMEDY}")
    return record
