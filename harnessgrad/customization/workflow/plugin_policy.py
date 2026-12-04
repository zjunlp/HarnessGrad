"""Apply evaluation permissions to plugin selection and installation."""
from __future__ import annotations

from harnessgrad.plugins import install, library, manifest


def _allowed(row, protocol):
    return ((not row['external_knowledge'] or protocol['external_knowledge'])
            and (not row['network'] or protocol['network'] == 'internet'))


def check_protocol(receipts, protocol):
    for row in receipts:
        if not _allowed(row, protocol):
            raise ValueError(f"plugin {row['ref']} requires capabilities forbidden by the evaluation protocol")


def _option(description):
    """Give Improve the information needed to choose a package."""
    return {key: description[key] for key in library.RECEIPT_FIELDS} | {
        'components': [{key: component[key] for key in ('name', 'kind', 'format')}
                       for component in description['components']],
    } | {key: description[key] for key in ('description', 'domains', 'categories') if key in description}


def options(root, catalog, protocol, *, protected=()):
    if not catalog:
        return {}
    capability = manifest.capabilities(root)
    current = {library.parse_reference(row['ref'])[0]: row for row in install.installed(root)}
    entries = [(library.parse_reference(row['ref'])[0], row) for row in catalog]
    current_refs = {row['ref'] for row in current.values()}
    mutable = {name for name, _ in entries}.difference(protected)
    remove = [name for name, row in current.items() if name in mutable and row.get('files')]
    occupied = current.keys() - set(remove)
    additions = [_option(row) for name, row in entries if name not in occupied and row['ref'] not in current_refs
                 and not row.get('conflict') and _allowed(row, protocol)
                 and not manifest.missing_capabilities(row['components'], capability)]
    return {'install': additions, 'remove': remove} if additions or remove else {}
