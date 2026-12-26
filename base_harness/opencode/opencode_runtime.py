"""Prepared OpenCode release checks, independent of the platform."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import struct
import tempfile

RECORD = "_opencode_runtime"
SCHEMA = 3
RELEASE_SCHEMA = 4
SOURCE_RECORD = "_opencode_source"
REMEDY = "prepare this Harness with tools/configure_opencode_harness.py"
NPM_PACKAGE = "@opencode/cli-linux-x64"
RELEASES = {
    "2.2.6": ("08bb21d6326ce740d91cce7ebe88a6536933f6e1e30353b91a06b01f25da306c",
              "50503d24577fa4117a7c95ee85b2cd679606a87eacf20ca54ed5db5c9e1cf895"),
    "2.2.7": ("89a6cee227b54bc011179c528a5e63176032462b1a5e21723b616801cddc2ca7",
              "589253d36810f21217edd51545cd435b328cdc3cf4f451fbe0cce6f88afcf5e1"),
    "2.3.0": ("fc0f81522aceeabac47693d88389efa2bc517ce74c2c38fd6967819fcc6e4d3b",
              "2e0e4656521ca56e5ba16a00d48429958b8105b3fa6466710a4350e68759381f"),
    "2.4.0": ("66cf6adeb02fbfe9ccbb1f6497fcf46cecf2d299a1dc3a7a32e01ea30ff20201",
              "7915c1cf09fac2fa475dc5f2e008486579da1c181a439699e2097ac3866f1da3"),
    "2.4.1": ("9ddd18e3faf64eaeccf6a0fcbc96a5c7a14520ae5fd5b61e5be51d894f478b47",
              "ec93043f18f8a6b4d8e71ec9260e292ba6f91b66b142782135d40f0b58b0c152"),
    "2.4.2": ("452912288f934d1771bd5bd0d8611ba3a6adc3db3ac3333c37facf373770ba66",
               "523b1502d1d556998b0904235cef65eb1d8cf8362b4e2faa7ae7a170c9a44cd4"),
    "2.4.3": ("1bf509e8055b00693bf14d1623fd74712a7c6c107565e2acf38044944e7535d7",
              "a96b460eb050b92ae49ab6598d6652790870c8e211c325ad907f89ebd54ea184"),
    "2.4.4": ("c70a43cb2fbbf9724aaba2c7fa47124f5af434f382083fab01508e08ed51c93c",
              "fcd03c183ab007679b84b4d0ade27cc8d71c009db5a1f5f306c87b2380c0bb40"),
    "2.4.5": ("51a439e5522d4dd05c2ac8e97cf3cfddeffdc3d4116f644acb901741d940fdff",
              "2447043d446e3de367d76f2b9b46983d317c53ec058e020178b13ec096c02181"),
    "2.5.0": ("2f98ccdfaeb230b02cefc2088cf550bd35bc4e25118d1e4def4da953acd3e128",
              "ad7ec72fd40aa52e8d0e08061b1084f2eb3416a4eeb505078ec402c6f47e6bb5"),
    "2.5.1": ("44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def",
              "68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b"),
    "2.6.6": ("66c939505a2f03124afbe472501be419ab12c41458563ae09932c8bc6aa5072e",
              "5328c4344c275168580a3c44657079ecfa4edd5d63602cf98acd3aec76463134"),
    "2.6.7": ("528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217",
              "e92f7128630d206bd32ae5a8e9adfed106b1c97082ffdc591e742ae6a396d34f"),
}
SOURCE_RELEASES = {
    "2.4.2": ("fc31a485317970bcf6be7b431a9830aaef875731",
              "306007d4b26be266f54249723028753647082f081ca6abc28beac68226bc0db4"),
    "2.4.3": ("4e517ca4987fd57daffef1b47dd16c31c165b114",
              "d91c6b946249011ba86a93442daf0b4ffff7da2bb88d0260df265acc172e8c14"),
    "2.4.4": ("5b84793faccfc258d866080ae3d9bdc3586c6ae9",
              "2a4015c8328bc3c5a4139c78db4f826e572ee4e9c1ac51f6ac97fc00e72286e8"),
    "2.4.5": ("891bb1ba27226896e237752663fa4d9e5067ed1d",
              "053bcf461a4a9e9fdaa61a78e3b184689da1dbf91bded696b6dc29cd4843a20f"),
    "2.5.0": ("e6b216fd824d02493c7696e0dd012ddead3e6135",
              "db0a2058e44a694dad241f471f0bbd32944f690b5fd56fe02ea1718c8e8c9adf"),
    "2.5.1": ("d98c6c183c72d0f9aa66108721b2a27c04936df2",
              "b1caaf0d861e96c3e40bbb1063ed12c80d2042062d89899f53b9e2e2f5cd3aa7"),
    "2.6.6": ("bd15a6c20e7fc1af357e209f5627f184e644c40c",
              "fa288235fea6b2f9c3d0dd0247ce2fec169098383017a6c1ef7fb341f4060372"),
    "2.6.7": ("e78283a2217c8c7501c5b45a4687ab1781f8e8c2",
              "0f77d5d2b259c8149bc89bbb5ef4d18cc659f336c64bca553aa8f103f2ef1f1c"),
}
UNVERIFIED_RECEIPT = "unverified-installation.json"


def require_v2(version):
    if not isinstance(version, str) or not re.fullmatch(r"2\.[0-9]+\.[0-9]+", version):
        raise ValueError("OpenCode requires an exact v2 release, such as 2.4.2")


def unverified_asset(machine):
    if machine != "x86_64":
        raise ValueError("OpenCode requires Linux x86-64")
    return "opencode-linux-x64.tar.gz"


def asset(version, machine):
    return unverified_asset(machine), RELEASES[version][0]


def source_spec(installation):
    return {"kind": "bun", "source": "opencode", "entrypoint": "packages/cli/src/index.ts",
            "package": "@opencode/cli", "installation": installation}


def _check_binding_mode(manifest):
    if SOURCE_RECORD in manifest and RECORD in manifest:
        raise ValueError(f"OpenCode manifest declares both source and binary runtimes; {REMEDY}")


def source_identity(harness, manifest):
    _check_binding_mode(manifest)
    record = manifest[SOURCE_RECORD]
    version = record["version"]
    require_v2(version)
    commit, archive_sha256 = record["release_commit"], record["source_archive_sha256"]
    pinned = SOURCE_RELEASES.get(version)
    if (record.get("verified") is not (pinned is not None)
            or not re.fullmatch(r"[0-9a-f]{40}", commit) or not re.fullmatch(r"[0-9a-f]{64}", archive_sha256)
            or (pinned is not None and pinned != (commit, archive_sha256))):
        raise ValueError("OpenCode source release provenance is invalid")
    spec = manifest["runtime"]
    if spec != source_spec(spec["installation"]):
        raise ValueError("OpenCode source runtime does not match the v2 CLI")
    entrypoint = harness / spec["source"] / spec["entrypoint"]
    if not entrypoint.is_file() or entrypoint.resolve() != entrypoint:
        raise ValueError("OpenCode needs its candidate-owned CLI entrypoint")
    package = json.loads((entrypoint.parent.parent / "package.json").read_text())
    if package.get("version") != version or package.get("name") != spec["package"]:
        raise ValueError("OpenCode source package does not match its bound release")
    return record


def execution_wire(env: dict) -> str:
    wire = env.get("HG_AGENT_OPENCODE_WIRE", "chat")
    if wire not in ("chat", "responses"):
        raise ValueError("HG_AGENT_OPENCODE_WIRE must be chat or responses")
    return wire


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def validate_binding(path: Path, *, forbidden: tuple[Path, ...] = ()) -> None:
    if not path.is_absolute() or ".." in path.parts or not path.exists():
        raise ValueError(f"OpenCode runtime must be an existing absolute path: {path}")
    if not path.is_file() and not path.is_dir():
        raise ValueError(f"OpenCode runtime must be a regular file or directory: {path}")
    temporary = (Path("/tmp"), Path("/var/tmp"), Path(tempfile.gettempdir()))
    for spelling in (path, path.resolve(strict=True)):
        if any(c in str(spelling) for c in (",", "\n", "\r")):
            raise ValueError(f"OpenCode runtime cannot be expressed as a Docker bind mount: {path}")
        if spelling.is_relative_to(Path("/tmp").resolve()) or spelling.is_relative_to("/tmp"):
            raise ValueError(f"OpenCode runtime is under hidden /tmp: {path}")
        for root in forbidden:
            root = root.resolve()
            if spelling.is_relative_to(root) or (path.is_dir() and root.is_relative_to(spelling)):
                raise ValueError(f"OpenCode runtime overlaps the platform or candidate: {path}")
        if not path.is_dir():
            continue
        if any(root.is_relative_to(spelling) or root.resolve().is_relative_to(spelling) for root in temporary):
            raise ValueError(f"OpenCode runtime exposes a shared temporary root: {path}")
        if (any(home.is_relative_to(spelling) for home in (Path.home(), Path.home().resolve()))
                or spelling.parent in (Path("/home"), Path("/Users"))
                or spelling.name in (".config", ".ssh", ".codex", ".opencode")
                or spelling in map(Path, ("/usr", "/usr/local", "/usr/local/bin", "/usr/local/lib",
                                           "/bin", "/sbin", "/lib", "/lib64", "/etc", "/dev", "/proc", "/sys", "/run"))
                or len(spelling.parts) < 3 or (spelling.parts[1:2] == ("mnt",) and len(spelling.parts) <= 3)):
            raise ValueError(f"OpenCode runtime needs a dedicated installation directory: {path}")


def _linux_x64_elf(binary: Path) -> bool:
    """Check the native package format before running the sandbox version probe."""
    with binary.open("rb") as stream:
        header = stream.read(64)
        file_size = os.fstat(stream.fileno()).st_size
    if len(header) != 64 or header[:7] != b"\x7fELF\x02\x01\x01":
        return False
    kind, machine, version = struct.unpack_from("<HHI", header, 16)
    program_offset = struct.unpack_from("<Q", header, 32)[0]
    header_size, entry_size, count = struct.unpack_from("<HHH", header, 52)
    return (kind in (2, 3) and machine == 62 and version == 1
            and header_size == 64 and entry_size == 56 and count > 0
            and program_offset >= header_size and program_offset + count * entry_size <= file_size)


def installation(binary: Path, version=None, *, forbidden: tuple[Path, ...] = (),
                 unverified_sha256=None) -> dict:
    binary = binary.resolve(strict=True)
    validate_binding(binary, forbidden=forbidden)
    if version is not None:
        require_v2(version)
        if binary.name != "opencode" or not os.access(binary, os.X_OK) or not _linux_x64_elf(binary):
            raise ValueError("OpenCode needs a Linux x86-64 release executable")
        binary_sha256 = digest(binary)
        pinned = RELEASES.get(version)
        verified = unverified_sha256 is None
        if verified:
            if pinned is None:
                raise ValueError("Unverified OpenCode requires its published archive digest")
            archive_sha256 = pinned[0]
        else:
            if not isinstance(unverified_sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", unverified_sha256):
                raise ValueError("Unverified OpenCode requires its published archive digest")
            archive_sha256 = unverified_sha256
        if pinned is not None and (archive_sha256, binary_sha256) != pinned:
            raise ValueError("OpenCode release digests do not match the verified release")
        return {"schema": RELEASE_SCHEMA, "argv": [str(binary)], "version": version,
                "runtime_paths": [str(binary)], "sha256": [binary_sha256],
                "modes": [stat.S_IMODE(binary.stat().st_mode)], "archive_sha256": archive_sha256,
                "cacheable": True, "verified": verified}
    metadata = binary.parent.parent / "package.json"
    validate_binding(metadata, forbidden=forbidden)
    if (binary.name != "opencode" or binary.parent.name != "bin"
            or not binary.is_file() or not os.access(binary, os.X_OK)
            or metadata.resolve(strict=True) != metadata or not metadata.is_file()):
        raise ValueError(f"expected an executable from an OpenCode npm native package; {REMEDY}")
    if not _linux_x64_elf(binary):
        raise ValueError(f"OpenCode npm executable must be a Linux x86-64 ELF binary; {REMEDY}")
    package = json.loads(metadata.read_text(encoding="utf-8"))
    version = package.get("version")
    require_v2(version)
    if package.get("name") != NPM_PACKAGE:
        raise ValueError(f"OpenCode requires the native {NPM_PACKAGE} package; {REMEDY}")
    # Match the records written for pre-existing npm installs.
    return {"schema": SCHEMA, "argv": [str(binary)], "version": version, "profile": "2",
            "runtime_paths": [str(binary), str(metadata)],
            "sha256": [digest(binary), digest(metadata)],
            "modes": [stat.S_IMODE(path.stat().st_mode) for path in (binary, metadata)],
            "cacheable": True}


def resolve(harness: Path, _env: dict, *, forbidden: tuple[Path, ...] = ()) -> dict:
    manifest = json.loads((harness / "harness.json").read_text(encoding="utf-8"))
    _check_binding_mode(manifest)
    record = manifest.get(RECORD)
    if not isinstance(record, dict) or record.get("schema") not in (SCHEMA, RELEASE_SCHEMA):
        raise ValueError(f"OpenCode release is unprepared; {REMEDY}")
    require_v2(record.get("version"))
    argv, paths = record.get("argv"), record.get("runtime_paths")
    if (not isinstance(argv, list) or len(argv) != 1 or not isinstance(argv[0], str)
            or not isinstance(paths, list) or manifest.get("runtime_paths") != paths):
        raise ValueError(f"invalid OpenCode runtime binding; {REMEDY}")
    binary = Path(argv[0])
    if record["schema"] == RELEASE_SCHEMA:
        if not binary.is_absolute() or binary.resolve() != binary or paths != [str(binary)]:
            raise ValueError("invalid OpenCode release binding")
        expected = installation(binary, record.get("version"), forbidden=(*forbidden, harness),
                                unverified_sha256=record["archive_sha256"] if record.get("verified") is False else None)
        if expected != record:
            raise ValueError("OpenCode installation changed")
        return record
    if (not binary.is_absolute() or binary.resolve() != binary
            or paths != [str(binary), str(binary.parent.parent / "package.json")]):
        raise ValueError(f"invalid OpenCode runtime paths; {REMEDY}")
    if installation(binary, forbidden=(*forbidden, harness)) != record:
        raise ValueError(f"OpenCode installation changed; {REMEDY}")
    return record
