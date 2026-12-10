"""Manage versioned Harness plugin packages and installed components."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import tempfile

from harnessgrad.plugins import archive, assembly, catalog, install, library, local_store, manifest


def _package_loader(root):
    def official_entries(*, refresh):
        return {row['ref']: row for row in catalog.list_plugins(root, refresh=refresh) if row['official']}

    entries = official_entries(refresh=False)
    refreshed = False

    def load(ref):
        nonlocal entries, refreshed
        if ref in entries:
            return catalog.resolve(ref, root, entry=entries[ref])
        try:
            return catalog.resolve(ref, root)
        except FileNotFoundError:
            if not refreshed:
                entries = official_entries(refresh=True)
                refreshed = True
            if ref not in entries:
                raise ValueError(f'plugin {ref} was not found in the local library or official catalog') from None
            return catalog.resolve(ref, root, entry=entries[ref])

    return load


def main(argv=None):
    parser = argparse.ArgumentParser(prog='harnessgrad customize plugins', description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    listing = sub.add_parser('list', help='list local and official plugins')
    listing.add_argument('--library', type=Path, help='override the local library directory')
    listing.add_argument('--harness', type=Path, help='report compatibility with this Harness')
    showing = sub.add_parser('show', help='describe a pinned plugin and its components')
    showing.add_argument('ref')
    showing.add_argument('--library', type=Path)
    showing.add_argument('--harness', type=Path)
    refreshing = sub.add_parser('refresh-metadata', help='index display text from installed plugin ZIPs')
    refreshing.add_argument('--library', type=Path, help='override the local library directory')
    entry = sub.add_parser('catalog-entry', help='generate an official catalog entry for a local package')
    entry.add_argument('ref', help='pinned plugin reference')
    entry.add_argument('--library', type=Path)
    entry.add_argument('--description', required=True, help='briefly describe what the plugin does')
    entry.add_argument('--domain', action='append', required=True, help='domain tag; may be repeated')
    entry.add_argument('--category', action='append', required=True, help='category tag; may be repeated')
    entry.add_argument('--license', required=True, help='upstream redistribution license')
    entry.add_argument('--upstream-repository', required=True, help='HTTPS source repository URL')
    entry.add_argument('--upstream-commit', required=True, help='full source commit hash')
    entry.add_argument('--upstream-path', required=True, help='path within the source repository')
    entry.add_argument('--release-tag', required=True, help='GitHub Release tag for this package ZIP')
    inspecting = sub.add_parser('installed', help='show a Harness loading capabilities and installation records')
    inspecting.add_argument('--harness', type=Path, required=True)
    importing = sub.add_parser('import', help='snapshot a plugin package or an Agent Skill')
    importing.add_argument('source', type=Path, help='package directory, ZIP or local Git checkout')
    importing.add_argument('--library', type=Path, required=True, help='local storage for imported packages')
    importing.add_argument('--publisher', help='publisher prefix for this plugin reference')
    importing.add_argument('--version', help='exact X.Y.Z version (assigned automatically if omitted)')
    importing.add_argument('--commit', help='full commit hash for a local Git checkout')
    importing.add_argument('--subdir', help='path to the package within the pinned Git tree')
    importing.add_argument('--requires-external-knowledge', action='store_true')
    importing.add_argument('--requires-network', action='store_true', help='also requires external knowledge')
    exporting = sub.add_parser('export', help='write a standalone plugin ZIP')
    exporting.add_argument('ref', help='pinned plugin reference')
    exporting.add_argument('--library', type=Path, help='local storage for imported packages')
    exporting.add_argument('--output', type=Path, required=True, help='new output ZIP')
    for command in ('install', 'upgrade', 'uninstall'):
        item = sub.add_parser(command, help=f'{command} plugins in a new Harness copy')
        item.add_argument('--harness', type=Path, required=True, help='source Harness')
        item.add_argument('--output', type=Path, required=True, help='new Harness directory')
        if command == 'install':
            packages = item.add_mutually_exclusive_group(required=True)
            packages.add_argument('--bundle', type=Path, help='pinned plugin bundle manifest')
        else:
            packages = item
        packages.add_argument('--plugin', action='append', required=command != 'install',
                              help='installed package identifier' if command == 'uninstall' else 'pinned reference')
        if command != 'uninstall':
            item.add_argument('--library', type=Path, help='local storage for imported packages')
    bench = sub.add_parser('workbench', help='list or serve installed workbenches on loopback')
    bench.add_argument('--harness', type=Path, required=True)
    bench.add_argument('--name', help='workbench name to serve')
    bench.add_argument('--port', type=int, default=0, help='local port, chosen automatically by default')
    args = parser.parse_args(argv)
    bundle_path = getattr(args, 'bundle', None)
    if bundle_path is not None and args.library is not None:
        parser.error('--bundle cannot be used with --library')
    try:
        if args.command in ('list', 'show'):
            if args.command == 'show':
                library.parse_reference(args.ref)
            packages = catalog.list_plugins(catalog.library_path(args.library))
            if args.command == 'show':
                packages = [package for package in packages if package['ref'] == args.ref]
                if not packages:
                    raise ValueError(f'plugin {args.ref} was not found in the local library or official catalog')
            if args.harness is not None:
                capacity = manifest.capabilities(args.harness)
                for package in packages:
                    package['missing_capabilities'] = manifest.missing_capabilities(package['components'], capacity)
            result = packages if args.command == 'list' else packages[0]
        elif args.command == 'refresh-metadata':
            result = local_store.refresh_metadata(catalog.library_path(args.library))
        elif args.command == 'catalog-entry':
            package = catalog.resolve(args.ref, catalog.library_path(args.library))
            result = catalog.make_entry(package, description=args.description, domains=args.domain,
                categories=args.category, license=args.license, upstream={'repository': args.upstream_repository,
                    'commit': args.upstream_commit, 'path': args.upstream_path}, release_tag=args.release_tag)
        elif args.command == 'installed':
            result = {'capabilities': manifest.capabilities(args.harness),
                      'plugins': install.installed(args.harness)}
        elif args.command == 'import':
            package = library.import_package(args.source, args.library, commit=args.commit, subdir=args.subdir,
                external_knowledge=args.requires_external_knowledge or args.requires_network,
                network=args.requires_network, publisher=args.publisher, version=args.version)
            result = package.describe()
        elif args.command == 'export':
            package = _package_loader(catalog.library_path(args.library))(args.ref)
            args.output.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix='.plugin-export-', dir=args.output.parent) as staging:
                staged = Path(staging) / 'plugin.zip'
                archive.write(package, staged)
                os.link(staged, args.output)
            result = {**package.receipt(), 'archive': str(args.output.resolve())}
        elif args.command == 'workbench':
            from harnessgrad.plugins import workbench
            if args.name is not None:
                with workbench.server(args.harness, args.name, args.port) as server:
                    print(f'http://127.0.0.1:{server.server_port}/', flush=True)
                    try:
                        server.serve_forever()
                    except KeyboardInterrupt:
                        pass
                    return 0
            result = workbench.workbenches(args.harness)
        else:
            if bundle_path is not None:
                from harnessgrad.plugins import bundle
                sha, installed = bundle.install(bundle_path, args.harness, args.output)
            else:
                refs = [] if args.command == 'uninstall' else args.plugin
                remove = (args.plugin if args.command == 'uninstall' else
                          [library.parse_reference(ref)[0] for ref in refs] if args.command == 'upgrade' else None)
                load_package = _package_loader(catalog.library_path(args.library)) if refs else None
                sha, installed = assembly.assemble(args.harness, args.output, refs, remove=remove,
                                                   load_package=load_package)
            result = {'harness': str(args.output.resolve()), 'sha256': sha, 'plugins': installed}
    except (OSError, ValueError, RuntimeError, TypeError, KeyError) as exc:
        print(f'plugin operation failed: {exc}', file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if args.command == 'refresh-metadata' and result['errors']:
        return 1
    return 0
