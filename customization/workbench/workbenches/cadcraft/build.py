"""Build the Codex workbench around a verified, unmodified CADCraft WASM release."""

import argparse
import gzip
import hashlib
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parent
VERSION = "0.21.0"
CHECKSUM = "196dcb94489b088079790378ee331765d7abf4738da262563ceb08019b408ee3"
ASSET = f"cadcraft-web-{VERSION}.zip"
URL = f"https://github.com/storytold/cadcraft/releases/download/v{VERSION}/{ASSET}"
NOTICES = {"ATTRIBUTION.md", "LICENSE-APACHE", "LICENSE-MIT", "NOTICE"}


def downloaded_archive():
    cache = ROOT / ".run"
    cache.mkdir(exist_ok=True)
    archive = cache / ASSET
    if archive.is_file() and hashlib.sha256(archive.read_bytes()).hexdigest() == CHECKSUM:
        return archive
    with tempfile.TemporaryDirectory(dir=cache) as temporary:
        candidate = Path(temporary) / ASSET
        subprocess.run(
            ["curl", "--fail", "--silent", "--show-error", "--location", "--retry", "3",
             "--retry-all-errors", "--max-time", "90", "--output", str(candidate), URL],
            check=True,
        )
        verify(candidate)
        candidate.replace(archive)
    return archive


def verify(archive):
    if hashlib.sha256(archive.read_bytes()).hexdigest() != CHECKSUM:
        raise SystemExit(f"CADCraft v{VERSION} archive failed SHA-256 verification")


def build(archive):
    verify(archive)
    with tempfile.TemporaryDirectory(dir=ROOT) as temporary:
        output = Path(temporary) / "dist"
        shutil.copytree(ROOT / "src", output)
        vendor = output / "vendor"
        vendor.mkdir()
        with zipfile.ZipFile(archive) as zipped:
            names = [entry for entry in zipped.infolist() if not entry.is_dir()]
            files = {str(PurePosixPath(*PurePosixPath(entry.filename).parts[1:])): entry for entry in names}
            wasm = next(name for name in files if name.endswith("_bg.wasm"))
            module = wasm.removesuffix("_bg.wasm") + ".js"
            with zipped.open(files[wasm]) as source, (vendor / "editor.wasm.gz").open("wb") as dest:
                with gzip.GzipFile(fileobj=dest, filename="", mtime=0, mode="wb") as stream:
                    shutil.copyfileobj(source, stream)
            (vendor / "editor.js").write_bytes(zipped.read(files[module]))
            for name, entry in files.items():
                if name in NOTICES or (name.startswith("snippets/") and name.endswith(".js")):
                    relative = PurePosixPath(name)
                    if any(part in (".", "..") for part in relative.parts):
                        raise SystemExit("Unexpected path in release archive")
                    target = vendor.joinpath(*relative.parts)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(zipped.read(entry))
        destination = ROOT / "dist"
        if destination.exists():
            shutil.rmtree(destination)
        output.rename(destination)
    print(f"Built {destination} with verified CADCraft v{VERSION}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", type=Path, help="Use a local copy of the pinned official release ZIP")
    args = parser.parse_args()
    build(args.archive or downloaded_archive())
