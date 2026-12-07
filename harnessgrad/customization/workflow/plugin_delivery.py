"""Keep the run's plugin inputs and publish the adopted plugin bundle."""
from __future__ import annotations

from dataclasses import replace
from pathlib import Path
import stat
import tempfile

from harnessgrad.core.snapshot import SnapshotInvalid
from harnessgrad.core.source_tree import identity
from harnessgrad.plugins import archive, catalog as plugin_catalog, install, library, license_files, local_store
from harnessgrad.plugins.bundle import SCHEMA, package_archive_path, read_manifest

from .contracts import read_json
from . import plugin_policy, timeline
from .store import atomic

MANIFEST = 'plugin-bundle.json'


class BundleUnavailable(ValueError):
    def __init__(self, ref=None, *, reason=None):
        super().__init__('plugin delivery is unavailable')
        self.ref = ref
        self.reason = reason

    def status(self):
        result = {'status': 'package_unavailable'}
        if self.ref is not None:
            result['ref'] = self.ref
        if self.reason is not None:
            result['reason'] = self.reason
        return result


def _regular_file(path):
    try:
        info = path.lstat()
    except OSError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size > 0


def _archive_directory(destination):
    directory = destination / 'plugins'
    if directory.is_symlink() or (directory.exists() and not directory.is_dir()):
        raise BundleUnavailable()
    return directory


def delivery_files(root, *, harness_sha256):
    """Return the manifest and its present archives for the frozen Harness."""
    destination = root / 'delivery'
    manifest_path = destination / MANIFEST
    if destination.is_symlink() or not destination.is_dir():
        raise BundleUnavailable()
    try:
        manifest = read_manifest(manifest_path)
    except (OSError, ValueError, TypeError) as exc:
        raise BundleUnavailable() from exc
    if manifest['harness_sha256'] != harness_sha256:
        raise BundleUnavailable()
    files = [(MANIFEST, manifest_path, None)]
    if manifest['plugins']:
        _archive_directory(destination)
    for plugin in manifest['plugins']:
        path = destination / plugin['archive']
        if not _regular_file(path):
            raise BundleUnavailable(plugin['ref'])
        files.append((plugin['archive'], path, plugin))
    return files


def bundle_status(root, state):
    saved = state.get('plugin_bundle')
    if saved and saved['status'] == 'ready':
        try:
            delivery_files(root, harness_sha256=state['current']['sha256'])
        except BundleUnavailable as exc:
            result = exc.status()
            if 'library' in saved:
                result['library'] = saved['library']
            return result
    return saved


def _pin_package(root, package):
    with timeline.span('plugin_pin', directory=root, operation='write', plugin_ref=package.receipt()['ref']):
        pins = root / 'plugin-pins'
        pins.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='.pin-', dir=pins) as directory:
            temporary = Path(directory) / 'plugin.zip'
            archive.write(package, temporary)
            temporary.replace(pins / f'{package.sha256}.zip')


def catalog_snapshot(config, *, env, refresh=True):
    """Read the exact metadata recognized for this run without opening packages."""
    library_path = plugin_catalog.library_path(config.get('library'), env=env)
    if config.get('available') == [] and not config.get('install'):
        return library_path, []
    rows = plugin_catalog.list_plugins(library_path, refresh=refresh and not plugin_catalog.offline_mode(env))
    return library_path, rows


def plugin_availability(harness, config, protocol, rows, *, env):
    available = config.get('available')
    selected = rows if available is None else [row for row in rows if row['ref'] in available]
    return plugin_policy.availability(harness, selected, protocol, protect_installed=available is None,
                                      offline=plugin_catalog.offline_mode(env))


def prepare(root, config, protocol, *, env, snapshot=None):
    """Snapshot the run catalog and pin explicitly requested local or preinstalled packages."""
    with timeline.span('plugin_catalog_snapshot', directory=root, operation='prepare') as outcome:
        library_path, rows = catalog_snapshot(config, env=env) if snapshot is None else snapshot
        outcome['count'] = len(rows)
        if snapshot is not None:
            outcome['status'] = 'reused'
    available, preinstall = config.get('available'), config.get('install', [])
    preinstall_refs = set(preinstall)
    offline = plugin_catalog.offline_mode(env)
    discovered = {row['ref']: row for row in rows}
    pins, baseline = {}, {}
    for ref in dict.fromkeys((available or []) + preinstall):
        operation = 'preinstall' if ref in preinstall_refs else 'preload'
        with timeline.span('plugin_package_resolve', directory=root, operation=operation, plugin_ref=ref) as outcome:
            if ref not in discovered:
                outcome['code'] = 'plugin_not_in_catalog'
                raise ValueError(f'plugin {ref} was not found in the official or local catalog')
            entry = discovered[ref]
            if ref in preinstall_refs:
                plugin_policy.check_protocol([entry], protocol)
            elif not entry['local']:
                outcome['status'] = 'skipped'
                outcome['code'] = 'metadata_only'
                continue
            package = plugin_catalog.resolve(ref, library_path, entry=entry, offline=offline)
        _pin_package(root, package)
        pins[ref] = package.receipt()
        if ref in preinstall_refs:
            baseline[ref] = package
    selected = discovered.values() if available is None else (discovered[ref] for ref in available)
    return str(library_path), list(selected), pins, baseline


def load_package(root, catalog, ref, *, library_path, offline=False):
    with timeline.span('plugin_package_resolve', directory=root, operation='on_demand', plugin_ref=ref) as outcome:
        entry = catalog[ref]
        receipt = _receipt(entry)
        if 'source' in entry:
            receipt['source'] = entry['source']
        elif 'upstream' in entry:
            receipt['source'] = {'kind': 'official', 'url': entry['download_url'], **entry['upstream']}
        pinned = root / 'plugin-pins' / f"{receipt['sha256']}.zip"
        try:
            package = archive.load(pinned, receipt)
        except FileNotFoundError:
            pass
        else:
            outcome['status'] = 'reused'
            outcome['code'] = 'verified_pin'
            return package
        package = plugin_catalog.resolve(ref, library_path, entry=entry, offline=offline)
        _pin_package(root, package)
        return package


def base_metadata(source, sha256):
    try:
        declaration = read_json(source / 'harness.json')
    except (OSError, ValueError):
        declaration = {}
    if not isinstance(declaration, dict):
        declaration = {}
    return {key: declaration.get(key) for key in ('name', 'version')} | {'sha256': sha256}


def _receipt(entry):
    return {key: entry[key] for key in library.RECEIPT_FIELDS}


def adopted_changes(base, current, authored):
    """Describe changes in the adopted snapshot, independent of archive status."""
    def indexed(rows):
        return {library.parse_reference(row['ref'])[0]: _receipt(row) for row in rows}

    original, adopted = indexed(base), indexed(current)
    added = {row['ref'] for identifier, row in adopted.items() if identifier not in original}
    removed = {row['ref'] for identifier, row in original.items() if identifier not in adopted}
    modified = [{'from': original[identifier]['ref'], 'to': row['ref']}
                for identifier, row in adopted.items()
                if identifier in original and row != original[identifier]]
    derivatives = {}
    for ref in added:
        parent = ref
        seen = set()
        while parent in authored and parent not in seen:
            seen.add(parent)
            parent = (authored[parent]['source'].get('derived_from') or {}).get('ref')
            if parent in removed:
                derivatives.setdefault(parent, []).append(ref)
                break
    for original_ref, derived in derivatives.items():
        if len(derived) == 1:
            replacement, = derived
            modified.append({'from': original_ref, 'to': replacement})
            removed.remove(original_ref)
            added.remove(replacement)
    return {'added': sorted(added), 'modified': sorted(modified, key=lambda change: change['from']),
            'removed': sorted(removed)}


def _installation_plan(base, current):
    # Install appends new receipts after the surviving base receipts. Retain
    # exactly the prefixes that can survive in order, then install the suffix.
    keep = 0
    remove = []
    for receipt in base:
        if keep < len(current) and receipt == current[keep]:
            keep += 1
        else:
            remove.append(library.parse_reference(receipt['ref'])[0])
    return remove, current[keep:]


def _pin_or_library_package(root, row, *, library_path, repair):
    ref = row['ref']
    pins_root = root / 'plugin-pins'
    pin = pins_root / f"{row['sha256']}.zip"
    reason = 'pin_unavailable'
    if not pins_root.is_symlink() and _regular_file(pin):
        try:
            with timeline.span('plugin_bundle_archive', directory=root, operation='verify_pin', plugin_ref=ref):
                return archive.load(pin, row)
        except (OSError, ValueError):
            reason = 'pin_invalid'
    if repair:
        try:
            with timeline.span('plugin_bundle_archive', directory=root, operation='verify_local_version',
                               plugin_ref=ref):
                package = library.load(ref, library_path)
                if package.receipt() != _receipt(row):
                    raise ValueError('local plugin does not match the adopted receipt')
                return package
        except (KeyError, OSError, TypeError, ValueError):
            pass
    raise BundleUnavailable(ref, reason=reason if repair else None)


def _restore_archives(root, destination, plugins, *, library_path, repair, verified):
    directory = _archive_directory(destination)
    for row in plugins:
        ref = row['ref']
        target = destination / row['archive']
        if _regular_file(target):
            try:
                with timeline.span('plugin_bundle_archive', directory=root, operation='verify', plugin_ref=ref):
                    package = archive.load(target, row)
            except (OSError, ValueError):
                pass
            else:
                if ref in verified:
                    verified[ref] = package
                continue
        with timeline.span('plugin_bundle_archive', directory=root, operation='restore', plugin_ref=ref):
            package = _pin_or_library_package(root, row, library_path=library_path, repair=repair)
            if ref in verified:
                verified[ref] = package
            try:
                directory.mkdir(exist_ok=True)
                with tempfile.TemporaryDirectory(prefix='.restore-', dir=directory) as staging:
                    staged = Path(staging) / target.name
                    archive.write(package, staged)
                    staged.replace(target)
            except OSError as exc:
                raise BundleUnavailable(ref, reason='storage_unavailable' if repair else None) from exc


def _publish_bundle(root, state, current, *, repair, verified):
    remove, additions = _installation_plan(state['base_plugin_receipts'], current)
    # Discovered references are pinned on demand. The catalog receipt and its
    # matching ZIP survive replay even if the scheduler crashed before saving state.
    receipts = {row['ref']: _receipt(row) for row in state.get('plugin_catalog', [])}
    receipts.update(state['plugin_pins'])
    receipts.update({ref: _receipt(row) for ref, row in state.get('authored_plugins', {}).items()})
    plugins = []
    for receipt in additions:
        ref = receipt['ref']
        pin = receipts.get(ref)
        if pin is None or _receipt(pin) != _receipt(receipt):
            return {'status': 'package_unavailable', 'ref': ref}
        plugins.append({**_receipt(pin), 'archive': package_archive_path(ref)})

    manifest = {'schema': SCHEMA, 'base_harness': state['base_harness'],
                'harness_sha256': state['current']['sha256'], 'plugins': plugins, 'remove': remove}
    destination = root / 'delivery'
    if destination.is_symlink() or (destination.exists() and not destination.is_dir()):
        return BundleUnavailable().status()
    restore = {'library_path': state['plugin_library'], 'repair': repair, 'verified': verified}
    try:
        if destination.exists():
            manifest_path = destination / MANIFEST
            try:
                existing = read_manifest(manifest_path)
            except FileNotFoundError:
                existing = None
            except (OSError, ValueError, TypeError) as exc:
                # Repair may replace a damaged run-owned regular file after the
                # frozen candidate and every archive have been verified.
                info = manifest_path.lstat()
                if not repair or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise BundleUnavailable(reason='manifest_invalid') from exc
                existing = None
            if existing is not None and existing != manifest:
                if not repair or existing['harness_sha256'] != manifest['harness_sha256']:
                    raise BundleUnavailable(reason='manifest_invalid')
                existing = None
            _restore_archives(root, destination, plugins, **restore)
            if existing is None:
                atomic(manifest_path, manifest)
        else:
            with tempfile.TemporaryDirectory(prefix='.delivery-', dir=root) as directory:
                staged = Path(directory) / 'output'
                (staged / 'plugins').mkdir(parents=True)
                _restore_archives(root, staged, plugins, **restore)
                atomic(staged / MANIFEST, manifest)
                staged.rename(destination)
    except BundleUnavailable as exc:
        return exc.status()
    except (OSError, ValueError, TypeError):
        return BundleUnavailable().status()
    return {'status': 'ready', 'manifest': f'delivery/{MANIFEST}'}


def _load_authored(root, state, current, *, verified, repair):
    authored = state.get('authored_plugins', {})
    selected = [row for row in current if row['ref'] in authored]
    report = {'published': [], 'failed': []}
    previous = (state.get('plugin_bundle') or {}).get('library', {})
    published = set(previous.get('published', []))
    packages = []
    for row in selected:
        ref = row['ref']
        record = authored[ref]
        if ref in published:
            timeline.record('plugin_library_publish', 'reused', directory=root, operation='reuse', plugin_ref=ref)
            report['published'].append(ref)
            continue
        try:
            with timeline.span('plugin_library_publish', directory=root, operation='load', plugin_ref=ref):
                if _receipt(record) != _receipt(row):
                    raise ValueError('authored plugin does not match the adopted receipt')
                reservation = record['reservation']
                if not isinstance(reservation, str) or not reservation:
                    raise ValueError('authored plugin is missing its version reservation')
                package = verified.get(ref)
                if package is None:
                    destination = root / 'delivery'
                    delivered = destination / package_archive_path(ref)
                    try:
                        with timeline.span('plugin_bundle_archive', directory=root,
                                           operation='verify_delivery_fallback', plugin_ref=ref):
                            if destination.is_symlink():
                                raise BundleUnavailable(ref)
                            _archive_directory(destination)
                            package = archive.load(delivered, record)
                    except (OSError, ValueError):
                        package = _pin_or_library_package(root, record, library_path=state['plugin_library'],
                                                          repair=repair)
                package = replace(package, source=record['source'])
        except (OSError, TypeError, ValueError, KeyError) as exc:
            report['failed'].append({'ref': ref, 'error': str(exc)})
        else:
            packages.append((package, reservation))
    return packages, report if selected else None


def publish(root, state, *, repair=False):
    with timeline.span('plugin_bundle_publish', directory=root, operation='repair' if repair else 'publish') as outcome:
        if repair:
            try:
                unchanged = identity(state['current']['path']) == state['current']['sha256']
            except (OSError, SnapshotInvalid):
                unchanged = False
            if not unchanged:
                outcome.update(status='failed', code='frozen_harness_changed')
                result = BundleUnavailable(reason='frozen_harness_changed').status()
                old_library = (state.get('plugin_bundle') or {}).get('library')
                if old_library is not None:
                    result['library'] = old_library
                return result
        current = install.installed(state['current']['path'])
        authored = state.get('authored_plugins', {})
        verified = {row['ref']: None for row in current if row['ref'] in authored}
        result = _publish_bundle(root, state, current, repair=repair, verified=verified)
        if result['status'] != 'ready':
            outcome['status'] = 'failed'
            outcome['code'] = result.get('reason', 'package_unavailable')
            if 'ref' in result:
                outcome['plugin_ref'] = result['ref']
    if not authored:
        return result
    packages, report = _load_authored(root, state, current, verified=verified, repair=repair)
    if report is None:
        return result

    # Deliver the pinned archives before changing the shared library. Each
    # promotion is atomic and can be retried independently after freezing.
    for package, reservation in packages:
        ref = package.receipt()['ref']
        try:
            with timeline.span('plugin_library_publish', directory=root, operation='promote', plugin_ref=ref):
                payload, notices = license_files.split(package.files)
                local_store.save(state['plugin_library'], package, payload, notices,
                                 version=package.version, reservation=reservation)
        except (OSError, TypeError, ValueError, KeyError) as exc:
            report['failed'].append({'ref': ref, 'error': str(exc)})
        else:
            report['published'].append(ref)
    report['published'].sort()
    result['library'] = {**report, 'status': 'pending' if report['failed'] else 'ready'}
    if report['failed']:
        timeline.record('plugin_library_publish', 'partial' if report['published'] else 'failed', directory=root,
                        operation='summary', code='pending_promotion', count=len(report['failed']))
    return result


def _frozen_report(store, state):
    report_path = store.root / 'delivery.json'
    report = read_json(report_path)
    if report['status'] != 'frozen' or report['current'] != state['current']:
        raise ValueError('delivery report belongs to a different Harness version')
    return report_path, report


def _save_frozen_bundle(store, state, report_path, report, result):
    if report.get('plugin_bundle') != result:
        atomic(report_path, {**report, 'plugin_bundle': result})
    if state.get('plugin_bundle') != result:
        state['plugin_bundle'] = result
        store.save(state)


def record_bundle_failure(store, state, error):
    """Retain a verified download failure without changing the frozen result."""
    report_path, report = _frozen_report(store, state)
    result = error.status()
    saved = state['plugin_bundle']
    if 'library' in saved:
        result['library'] = saved['library']
    _save_frozen_bundle(store, state, report_path, report, result)


def repair_frozen(store, state):
    """Verify delivery and repair damaged files under the scheduler lock."""
    if state['stage'] != 'frozen':
        raise ValueError('plugin delivery can only be repaired for a frozen run')
    if not state.get('plugin_bundle'):
        return False
    with timeline.span('plugin_bundle_repair', directory=store.root, operation='verify_and_repair') as outcome:
        report_path, report = _frozen_report(store, state)
        result = publish(store.root, state, repair=True)
        _save_frozen_bundle(store, state, report_path, report, result)
        if result['status'] != 'ready':
            outcome['status'] = 'failed'
            outcome['code'] = result.get('reason', 'package_unavailable')
            if 'ref' in result:
                outcome['plugin_ref'] = result['ref']
        elif result.get('library', {}).get('status') == 'pending':
            outcome['status'] = 'partial'
            outcome['code'] = 'pending_promotion'
    return True
