"""Runtime admission for the native Oh My Pi release."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import platform
import re

RECORD = "_omp_runtime"
UNVERIFIED_RECEIPT = "unverified-installation.json"
RELEASE_VERSION = re.compile(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?")
RELEASES = {
    "19.2.0": {
        "x86_64": ("omp-linux-x64", "74cb641d3fcdc22fa3f2141dafa4e66c9fc581d7d2d71753e690160980472c31"),
    },
    "19.4.1": {
        "x86_64": ("omp-linux-x64", "475506912c5973958ceafb8ccfb1a52ef0208a46eb37daf74b726d7faad0a9cc"),
    },
    "19.4.8": {
        "x86_64": ("omp-linux-x64", "b1e7f6ef160ff8db2795ea34086a4f147909baa7dc57752845edd3a5276b8631"),
    },
    "19.4.9": {
        "x86_64": ("omp-linux-x64", "c75620e4733fb5d49cb2d0690c50758c2594bce64e6c30604b7adc3e9cb5c156"),
    },
    "19.4.11": {
        "x86_64": ("omp-linux-x64", "677e13a5741fbb7b5485799f90e2c5493d3aec9cc22ccb98bd8fe81cdac344e7"),
    },
    "19.5.1": {
        "x86_64": ("omp-linux-x64", "c87d455208e2bb0787f5ede29384272aff0b1be833fe303cc53c0d494a893148"),
    },
    "19.7.0": {
        "x86_64": ("omp-linux-x64", "105989583211dddb13a9c56c0e671f380e33f15ab7f7e4a04250e7eaa441a216"),
    },
}


def asset(version, machine):
    if version not in RELEASES:
        raise ValueError(f"Unknown Oh My Pi release {version!r}")
    if machine not in RELEASES[version]:
        raise ValueError(f"Unsupported Oh My Pi Linux architecture {machine!r}")
    return RELEASES[version][machine]


def unverified_asset(machine):
    if machine != "x86_64":
        raise ValueError(f"Unsupported Oh My Pi Linux architecture {machine!r}")
    return "omp-linux-x64"


def installation(root, version, *, forbidden=(), unverified_sha256=None):
    machine = platform.machine()
    if unverified_sha256 is None:
        asset_name, expected = asset(version, machine)
    else:
        if not RELEASE_VERSION.fullmatch(version) or not re.fullmatch(r"[0-9a-f]{64}", unverified_sha256):
            raise ValueError("Invalid unverified Oh My Pi release binding")
        asset_name, expected = unverified_asset(machine), unverified_sha256
    if (platform.system() != "Linux" or not root.is_absolute() or root.resolve(strict=True) != root
            or root.name != "omp" or not root.parent.name.startswith("install-")
            or root.parents[1].name != machine or root.parents[2].name != version
            or root.parents[3].name != "oh-my-pi"):
        raise ValueError("Invalid Oh My Pi release directory")
    blocked = (*forbidden, Path("/tmp"), Path("/var/tmp"), Path("/usr"), Path("/etc"),
               Path("/proc"), Path("/sys"), Path("/dev"), Path("/run"), Path.home() / ".config",
               Path.home() / ".ssh", Path.home() / ".omp")
    if (any(root.is_relative_to(path.resolve()) or path.resolve().is_relative_to(root) for path in blocked)
            or any(char in str(root) for char in (",", "\n", "\r"))):
        raise ValueError("Oh My Pi runtime must be bound from dedicated storage")
    binary = root / "omp"
    if (set(root.iterdir()) != {binary} or binary.is_symlink() or not binary.is_file()
            or not os.access(binary, os.X_OK)):
        raise ValueError("Oh My Pi release must contain exactly the owned executable")
    with binary.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise ValueError("Oh My Pi executable differs from the pinned release")
    return {"schema": 1, "version": version, "architecture": machine, "asset": asset_name,
            "asset_sha256": expected, "argv": [str(binary)], "runtime_paths": [str(root)], "cacheable": True,
            **({"verified": False} if unverified_sha256 is not None else {})}


def resolve(harness, _env, *, forbidden=()):
    manifest = json.loads((harness / "harness.json").read_text(encoding="utf-8"))
    record = manifest.get(RECORD)
    if not isinstance(record, dict) or record.get("schema") != 1:
        raise ValueError("Prepare a copy with harnessgrad harness install oh-my-pi")
    paths, version = record.get("runtime_paths"), record.get("version")
    if (not isinstance(paths, list) or len(paths) != 1 or not isinstance(paths[0], str)
            or manifest.get("runtime_paths") != paths or not isinstance(version, str)):
        raise ValueError("Invalid Oh My Pi release binding")
    experimental = record["asset_sha256"] if record.get("verified") is False else None
    if installation(Path(paths[0]), version, forbidden=(*forbidden, harness),
                    unverified_sha256=experimental) != record:
        raise ValueError("Oh My Pi release changed since installation")
    return record
