"""Manage versioned Harness plugin packages and installed components."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

from harnessgrad.plugins import assembly, install, library, manifest


def main(argv=None):
    parser = argparse.ArgumentParser(prog='harnessgrad customize plugins', description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    listing = sub.add_parser('list', help='list built-in and imported plugins')
    listing.add_argument('--library', type=Path, help='include this local library')
    listing.add_argument('--harness', type=Path, help='report compatibility with this Harness')
    showing = sub.add_parser('show', help='describe a pinned plugin and its components')
    showing.add_argument('ref')
    showing.add_argument('--library', type=Path)
    showing.add_argument('--harness', type=Path)
    inspecting = sub.add_parser('installed', help='show a Harness loading capabilities and installation records')
    inspecting.add_argument('--harness', type=Path, required=True)
    importing = sub.add_parser('import', help='snapshot a plugin package or an Agent Skill')
    importing.add_argument('source', type=Path, help='package directory, ZIP or local Git checkout')
    importing.add_argument('--library', type=Path, required=True, help='local storage for imported packages')
    importing.add_argument('--publisher', help='publisher prefix for this plugin reference')
    importing.add_argument('--commit', help='full commit hash for a local Git checkout')
    importing.add_argument('--subdir', help='path to the package within the pinned Git tree')
    importing.add_argument('--requires-external-knowledge', action='store_true')
    importing.add_argument('--requires-network', action='store_true', help='also requires external knowledge')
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
            packages = (library.list_plugins(args.library) if args.command == 'list'
                        else [library.load(args.ref, args.library).describe()])
            if args.harness is not None:
                capacity = manifest.capabilities(args.harness)
                for package in packages:
                    package['missing_capabilities'] = manifest.missing_capabilities(package['components'], capacity)
            result = packages if args.command == 'list' else packages[0]
        elif args.command == 'installed':
            result = {'capabilities': manifest.capabilities(args.harness),
                      'plugins': install.installed(args.harness)}
        elif args.command == 'import':
            package = library.import_package(args.source, args.library, commit=args.commit, subdir=args.subdir,
                external_knowledge=args.requires_external_knowledge or args.requires_network,
                network=args.requires_network, publisher=args.publisher)
            result = package.describe()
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
                sha, installed = assembly.assemble(args.harness, args.output, refs, remove=remove,
                                                   library=getattr(args, 'library', None))
            result = {'harness': str(args.output.resolve()), 'sha256': sha, 'plugins': installed}
    except (OSError, ValueError, RuntimeError, TypeError, KeyError) as exc:
        print(f'plugin operation failed: {exc}', file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0
