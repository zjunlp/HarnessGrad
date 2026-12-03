"""Publish a Harness copy with a complete set of plugin changes."""
from __future__ import annotations

from pathlib import Path
import tempfile

from harnessgrad.core.source_tree import copy_source, identity
from . import install, manifest


def assemble(source, destination, refs, *, library=None, remove=None, expected=None, validate=None,
             load_package=None, expected_base=None, expected_harness_sha256=None):
    """Install into a private copy and publish after all checks pass."""
    source, destination = Path(source), Path(destination)
    if destination.resolve().is_relative_to(source.resolve()):
        raise ValueError('the new Harness must be outside the source directory')
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.assemble-', dir=destination.parent) as staging:
        staged = Path(staging) / 'harness'
        copy_source(source, staged)
        base_sha = None
        if expected_base is not None:
            base_sha = identity(staged)
            if base_sha != expected_base['sha256']:
                raise ValueError('base Harness content does not match the plugin bundle')
            base_manifest = manifest.decode((staged / 'harness.json').read_bytes())
            if (not isinstance(base_manifest, dict)
                    or base_manifest.get('name') != expected_base['name']
                    or base_manifest.get('version') != expected_base['version']):
                raise ValueError('base Harness manifest does not match the plugin bundle')
        receipts = install.install(staged, refs, library=library, remove=remove, expected=expected,
                                   load_package=load_package)
        install.check_loading(staged, receipts=receipts)
        if validate is not None:
            validate(receipts)
        sha = base_sha if base_sha is not None and not refs and not remove else identity(staged)
        if expected_harness_sha256 is not None and sha != expected_harness_sha256:
            raise ValueError('assembled Harness content does not match the plugin bundle')
        destination.mkdir(exist_ok=False)
        try:
            staged.replace(destination)
        except OSError:
            destination.rmdir()
            raise
    return sha, receipts
