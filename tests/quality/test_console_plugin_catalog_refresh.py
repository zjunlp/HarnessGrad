"""Loopback regression tests for the nonblocking Console plugin catalog."""

from http.client import HTTPConnection
import json
import os
import threading
import time
from types import SimpleNamespace

import pytest

from console import server
from harnessgrad.plugins import catalog, library


LOCAL_REF = "unit-check@1.0.0"
SHIPPED_REF = "fixture/shipped@0.1.0"
UPDATE_REF = "fixture/updated@0.1.0"
PATH = "/api/plugins"
TIMEOUT = 5


def official_index(tmp_path, name):
    source = tmp_path / name
    source.mkdir()
    (source / "SKILL.md").write_text(f"---\nname: {name}\ndescription: Synthetic fixture.\n---\n", encoding="utf-8")
    package = library.import_package(source, tmp_path / "official-release", publisher="fixture")
    entry = catalog.make_entry(
        package, description="Synthetic fixture.", domains=["fixture"], categories=["test"],
        license="MIT", upstream={"repository": "https://example.invalid/plugins",
                                 "commit": "a" * 40, "path": name},
        release_tag="plugins-fixture",
    )
    return json.dumps({"schema": 1, "plugins": [entry]}).encode()


@pytest.fixture
def console(tmp_path, monkeypatch, unit_check_library):
    shipped = tmp_path / "shipped.json"
    shipped.write_bytes(official_index(tmp_path, "shipped"))
    updated = official_index(tmp_path, "updated")
    monkeypatch.setattr(catalog, "_SHIPPED_INDEX", shipped)
    monkeypatch.setattr(server, "_plugin_catalog_refresh", catalog.OfficialCatalogRefresh())
    monkeypatch.setenv("HG_PLUGIN_LIBRARY", str(unit_check_library))
    isolated_env = tmp_path / "domain-test.env"
    isolated_env.touch()
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(isolated_env))
    monkeypatch.delenv("HG_PLUGIN_CATALOG_OFFLINE", raising=False)

    httpd = server.ConsoleServer(("127.0.0.1", 0), server.Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield SimpleNamespace(port=httpd.server_port, root=unit_check_library, updated=updated)
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=TIMEOUT)


def get(port, query=""):
    conn = HTTPConnection("127.0.0.1", port, timeout=TIMEOUT)
    try:
        conn.request("GET", PATH + query)
        response = conn.getresponse()
        return response.status, json.loads(response.read())
    finally:
        conn.close()


def refs(payload):
    return {row["ref"] for row in payload["plugins"]}


def wait_until_idle(port):
    deadline = time.monotonic() + TIMEOUT
    while True:
        status, payload = get(port, "?status=1")
        assert status == 200
        if payload == {"refreshing": False}:
            return
        assert payload == {"refreshing": True}
        assert time.monotonic() < deadline, "plugin catalog refresh did not finish"
        time.sleep(0.01)


def test_first_list_returns_while_official_refresh_is_blocked(console, monkeypatch):
    started = threading.Event()
    release = threading.Event()
    calls = []

    def fetch(url, limit):
        calls.append(url)
        started.set()
        if not release.wait(TIMEOUT * 2):
            raise OSError("fixture upstream did not receive release")
        return console.updated

    monkeypatch.setattr(catalog, "_fetch", fetch)
    try:
        assert get(console.port, "?status=1") == (200, {"refreshing": False})
        for query in ("?status=0", "?refresh=0", "?refresh=1&status=1", "?refresh=1&refresh=1",
                      "?status=1&extra=", "?extra=1"):
            assert get(console.port, query) == (400, {"error": "bad-query"})
        assert not started.is_set()

        status, initial = get(console.port)
        assert status == 200
        assert initial["refreshing"] is True
        assert refs(initial) == {LOCAL_REF, SHIPPED_REF}
        assert started.wait(TIMEOUT)
        assert get(console.port, "?status=1") == (200, {"refreshing": True})
        assert get(console.port) == (200, initial)
        assert get(console.port, "?refresh=1") == (200, initial)
        assert calls == [catalog._INDEX_URL]
    finally:
        release.set()

    wait_until_idle(console.port)
    status, updated = get(console.port)
    assert status == 200
    assert updated["refreshing"] is False
    assert refs(updated) == {LOCAL_REF, UPDATE_REF}
    assert calls == [catalog._INDEX_URL]


@pytest.mark.parametrize("cached", [False, True])
def test_failure_retains_catalog_and_manual_refresh_bypasses_cooldown(console, tmp_path, monkeypatch, cached):
    old_ref = SHIPPED_REF
    if cached:
        cache = console.root / catalog._CACHE_NAME
        cache.write_bytes(official_index(tmp_path, "cached"))
        expired = time.time() - catalog._CACHE_SECONDS - 60
        os.utime(cache, (expired, expired))
        old_ref = "fixture/cached@0.1.0"
    first_attempt = threading.Event()
    manual_attempt = threading.Event()
    calls = []

    def fetch(url, limit):
        calls.append(url)
        if len(calls) == 1:
            first_attempt.set()
            raise OSError("fixture upstream is unavailable")
        manual_attempt.set()
        return console.updated

    monkeypatch.setattr(catalog, "_fetch", fetch)
    status, initial = get(console.port)
    assert status == 200
    assert refs(initial) == {LOCAL_REF, old_ref}
    assert first_attempt.wait(TIMEOUT)
    wait_until_idle(console.port)
    for _ in range(2):
        status, after_failure = get(console.port)
        assert status == 200
        assert after_failure["refreshing"] is False
        assert refs(after_failure) == {LOCAL_REF, old_ref}
    assert calls == [catalog._INDEX_URL]

    assert get(console.port, "?refresh=1")[0] == 200
    assert manual_attempt.wait(TIMEOUT)
    wait_until_idle(console.port)
    assert refs(get(console.port)[1]) == {LOCAL_REF, UPDATE_REF}
    assert calls == [catalog._INDEX_URL] * 2

    manual_attempt.clear()
    assert get(console.port, "?refresh=1")[0] == 200
    assert manual_attempt.wait(TIMEOUT)
    wait_until_idle(console.port)
    assert calls == [catalog._INDEX_URL] * 3


@pytest.mark.parametrize("environment_source", ["process", "explicit", "worktree"])
def test_offline_console_never_refreshes(console, tmp_path, monkeypatch, environment_source):
    called = threading.Event()

    def fetch(url, limit):
        called.set()
        return console.updated

    monkeypatch.setattr(catalog, "_fetch", fetch)
    if environment_source == "worktree":
        monkeypatch.setattr(server, "PLATFORM_ROOT", tmp_path)
        monkeypatch.delenv("HG_CONSOLE_DOMAIN_ENV_FILE")
        (tmp_path / ".env").write_text("HG_PLUGIN_CATALOG_OFFLINE=1\n", encoding="utf-8")
    elif environment_source == "explicit":
        env_file = tmp_path / "console.env"
        env_file.write_text("HG_PLUGIN_CATALOG_OFFLINE=1\n", encoding="utf-8")
        monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(env_file))
    else:
        monkeypatch.setenv("HG_PLUGIN_CATALOG_OFFLINE", "1")

    for query in ("", "?refresh=1"):
        status, payload = get(console.port, query)
        assert status == 200
        assert payload["refreshing"] is False
        assert refs(payload) == {LOCAL_REF, SHIPPED_REF}
    assert get(console.port, "?status=1") == (200, {"refreshing": False})
    assert not called.is_set()
