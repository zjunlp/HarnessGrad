"""Apply evaluation permissions to plugin selection and installation."""
from __future__ import annotations

from harnessgrad.plugins import install, library, manifest


def _requirements(row, protocol):
    if row['external_knowledge'] and not protocol['external_knowledge']:
        yield 'external_knowledge'
    if row['network'] and protocol['network'] != 'internet':
        yield 'network'


def check_protocol(receipts, protocol):
    for row in receipts:
        if any(_requirements(row, protocol)):
            raise ValueError(f"plugin {row['ref']} requires capabilities forbidden by the evaluation protocol")


def _option(description):
    """Give Improve the information needed to choose a package."""
    return {key: description[key] for key in library.RECEIPT_FIELDS} | {
        'components': [{key: component[key] for key in ('name', 'kind', 'format')}
                       for component in description['components']],
    } | {key: description[key] for key in ('description', 'domains', 'categories') if key in description}


def download_available(row, *, offline, pins=None):
    if not row.get('download_url') or row.get('local') or not offline:
        return True
    return pins is not None and (pins / f"{row['sha256']}.zip").is_file()


def _selection(root, catalog, protocol, *, protected, offline, pins):
    if not catalog:
        return [], [], []
    capability = manifest.capabilities(root)
    current = {library.parse_reference(row['ref'])[0]: row for row in install.installed(root)}
    entries = [(library.parse_reference(row['ref'])[0], row) for row in catalog]
    current_refs = {row['ref'] for row in current.values()}
    mutable = set() if protected is None else {name for name, _ in entries}.difference(protected)
    remove = [name for name, row in current.items() if name in mutable and row.get('files')]
    occupied = current.keys() - set(remove)
    additions, assessments = [], []
    for name, row in entries:
        reasons = []
        if row['ref'] in current_refs:
            reasons.append('installed')
        elif name in occupied:
            reasons.append('occupied')
        if row.get('conflict'):
            reasons.append('conflict')
        reasons.extend(_requirements(row, protocol))
        if manifest.missing_capabilities(row['components'], capability):
            reasons.append('harness')
        if not download_available(row, offline=offline, pins=pins):
            reasons.append('offline')
        assessments.append((row, reasons))
        if not reasons:
            additions.append(row)
    return additions, remove, assessments


def selection(root, catalog, protocol, *, protected=(), offline=False, pins=None):
    """Return authorized changes and per-reference reasons for catalog tools."""
    additions, remove, assessments = _selection(root, catalog, protocol, protected=protected,
                                               offline=offline, pins=pins)
    return [row['ref'] for row in additions], remove, {row['ref']: reasons for row, reasons in assessments}


def options(root, catalog, protocol, *, protected=(), offline=False, pins=None):
    additions, remove, _ = _selection(root, catalog, protocol, protected=protected, offline=offline, pins=pins)
    additions = [_option(row) for row in additions]
    return {'install': additions, 'remove': remove} if additions or remove else {}


def availability(root, catalog, protocol, *, protect_installed=True, offline=False):
    protected = None if protect_installed else ()
    additions, _, assessments = _selection(root, catalog, protocol, protected=protected, offline=offline, pins=None)
    reasons = {}
    for _, blockers in assessments:
        for blocker in blockers:
            reasons[blocker] = reasons.get(blocker, 0) + 1
    return {'available': len(additions), 'official_available': sum(row.get('official', False) for row in additions),
            'total': len(assessments), 'reasons': reasons}
