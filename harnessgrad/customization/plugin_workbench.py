"""Serve one installed static workbench using its own local HTTP origin."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import mimetypes
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from . import plugin_install, plugin_manifest, plugins


def workbenches(root):
    return [item for row in plugin_install.installed(root) for item in row.get('components', [])
            if item['kind'] == 'workbench']


def server(root, name, port):
    root = Path(root).resolve(strict=True)
    matches = [item for item in workbenches(root) if item['name'] == name]
    if len(matches) != 1:
        raise ValueError('select one installed workbench by name')
    workbench = matches[0]
    assets = root / plugin_manifest.file_path(workbench['path'])
    if not assets.resolve(strict=True).is_relative_to(root):
        raise ValueError('workbench directory must be inside the Harness')
    entry = plugin_manifest.file_path(workbench['entrypoint'])
    files = plugins._directory_files(assets)
    if entry not in files:
        raise ValueError('workbench entrypoint is missing')

    class WorkbenchHandler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, *, body):
            # Reject a foreign Host even when a domain resolves to loopback.
            if self.headers.get('Host') != f'127.0.0.1:{self.server.server_port}':
                self.send_error(400)
                return
            path = unquote(urlsplit(self.path).path).removeprefix('/')
            if not path:
                self.send_response(302)
                self.send_header('Location', '/' + quote(entry))
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            if path not in files:
                self.send_error(404)
                return
            content = files[path][0]
            mime = mimetypes.guess_type(path)[0] or 'application/octet-stream'
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(content)))
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Security-Policy',
                "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
                "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
            self.end_headers()
            if body:
                self.wfile.write(content)

        def do_GET(self):
            self.respond(body=True)

        def do_HEAD(self):
            self.respond(body=False)

    return ThreadingHTTPServer(('127.0.0.1', port), WorkbenchHandler)
