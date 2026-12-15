"""Loopback Console and isolated plugin environment for catalog and detail tests."""
from http.client import HTTPConnection
import json
import threading

import pytest

from console import server


@pytest.fixture
def plugin_port(tmp_path, monkeypatch):
    env_file = tmp_path / "plugins.env"
    env_file.touch()
    monkeypatch.setenv("HG_CONSOLE_PLUGIN_ENV_FILE", str(env_file))
    monkeypatch.delenv("HG_PLUGIN_CATALOG_OFFLINE", raising=False)
    with server.ConsoleServer(("127.0.0.1", 0), server.Handler) as httpd:
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            yield httpd.server_port
        finally:
            httpd.shutdown()
            thread.join(timeout=5)


def get_json(port, path):
    conn = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        return response.status, json.loads(response.read())
    finally:
        conn.close()
