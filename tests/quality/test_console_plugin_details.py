"""Offline integration checks for the Console's pinned plugin detail endpoint."""

import json
import os
from pathlib import Path
from urllib.parse import urlencode

import pytest

from harnessgrad.plugins import archive, catalog, library, local_store
from test_console_domain_workflow import console, request


DETAIL = "/api/plugins/detail"


@pytest.fixture
def plugin_library(tmp_path, monkeypatch):
    root = tmp_path / "library"
    root.mkdir()
    shipped = tmp_path / "official.json"
    write_catalog(shipped)
    monkeypatch.setattr(catalog, "_SHIPPED_INDEX", shipped)
    monkeypatch.setenv("HG_PLUGIN_LIBRARY", str(root))
    return root


@pytest.fixture
def metadata_only(monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail("plugin detail must use metadata without scanning, networking or opening archives")

    read_bytes = library._read_bytes

    def read_without_archives(path, limit, **kwargs):
        if Path(path).suffix == ".zip":
            forbidden()
        return read_bytes(path, limit, **kwargs)

    monkeypatch.delenv("HG_PLUGIN_CATALOG_OFFLINE", raising=False)
    monkeypatch.setattr(catalog, "_fetch", forbidden)
    monkeypatch.setattr(library, "_read_bytes", read_without_archives)
    monkeypatch.setattr(library, "list_plugins", forbidden)
    monkeypatch.setattr(local_store, "descriptions", forbidden)
    monkeypatch.setattr(archive, "load", forbidden)


def write_catalog(path, *entries):
    path.write_text(json.dumps({"schema": 1, "plugins": entries}), encoding="utf-8")


def get_detail(port, ref):
    return request(port, "GET", DETAIL + "?" + urlencode({"ref": ref}))


def write_skill(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "---\nname: compare-readings\ndescription: Compare measured readings.\n---\n"
        "\n## Usage\n\nCompare two readings and report the difference.\n"
        "\n## Internal\n\nPrivate fixture instructions.\n",
        encoding="utf-8",
    )


def test_local_plugin_detail_exposes_component_summary_and_redacts_config(
    console, plugin_library, metadata_only, tmp_path
):
    source = tmp_path / "private-host-source"
    marker = source / ".codex-plugin" / "plugin.json"
    marker.parent.mkdir(parents=True)
    marker.write_text(
        json.dumps({"name": "external-tools", "description": "Tools to compare readings.", "skills": "./skills/"}),
        encoding="utf-8",
    )
    write_skill(source / "skills" / "compare-readings" / "SKILL.md")
    (source / ".mcp.json").write_text(
        json.dumps({"mcpServers": {"reference": {
            "type": "http",
            "url": "https://fixture.example.test/mcp",
            "headers": {"Authorization": "Bearer ${HG_AGENT_TOOL_TOKEN}"},
        }}}),
        encoding="utf-8",
    )
    (source / "LICENSE.txt").write_text("Private synthetic legal text.", encoding="utf-8")
    package = library.import_package(source, plugin_library)
    ref = package.receipt()["ref"]
    status, payload = get_detail(console[0], ref)
    assert status == 200, payload
    detail = payload["plugin"]
    assert detail["ref"] == ref
    assert detail["local"] is True and detail["official"] is False
    assert detail["description"] == "Tools to compare readings."
    assert detail["usage"] == "Compare two readings and report the difference."
    assert detail["network"] is True and detail["external_knowledge"] is True
    assert detail["source_kind"] == "directory"
    assert detail["upstream"] is None
    assert detail["license_files"] == ["LICENSE.txt"]
    assert detail["kinds"] == ["mcp", "skill"]
    assert detail["components"] == [
        {key: row[key] for key in ("name", "kind", "format")} for row in package.components
    ]
    response_text = json.dumps(payload)
    for secret in (
        str(source), str(plugin_library), "fixture.example.test", "HG_AGENT_TOOL_TOKEN",
        "Private synthetic legal text.", "Private fixture instructions.", package.receipt()["sha256"],
    ):
        assert secret not in response_text


def test_official_plugin_detail_uses_exact_cached_version_and_local_receipt(
    console, plugin_library, metadata_only, tmp_path
):
    source = tmp_path / "official-source"
    write_skill(source / "SKILL.md")
    (source / "LICENSE").write_text("Synthetic test license", encoding="utf-8")
    first_package = library.import_package(source, plugin_library, publisher="fixture", version="1.2.0")
    second_package = library.import_package(
        source, tmp_path / "release-library", publisher="fixture", version="1.3.0",
        network=True, external_knowledge=True,
    )
    repository = "https://github.com/fixture/skills"
    old_entry = catalog.make_entry(
        first_package, description="Original readings skill.", domains=["science"], categories=["analysis"],
        license="MIT", upstream={"repository": repository, "commit": "a" * 40, "path": "skills/readings"},
        release_tag="plugins-fixture",
    )
    latest_entry = catalog.make_entry(
        second_package, description="Revised readings skill.", domains=["ocean"], categories=["analysis"],
        license="Apache-2.0", upstream={"repository": repository, "commit": "b" * 40, "path": "skills/readings"},
        release_tag="plugins-fixture",
    )
    write_catalog(catalog._SHIPPED_INDEX, latest_entry)

    status, payload = get_detail(console[0], latest_entry["ref"])
    assert status == 200, payload
    assert payload["plugin"]["description"] == "Revised readings skill."
    assert payload["plugin"]["official"] is True
    assert payload["plugin"]["local"] is False
    assert payload["plugin"]["network"] is True and payload["plugin"]["external_knowledge"] is True

    cache = plugin_library / catalog._CACHE_NAME
    write_catalog(cache, old_entry, latest_entry)
    os.utime(cache, (1, 1))
    status, payload = get_detail(console[0], old_entry["ref"])
    assert status == 200, payload
    detail = payload["plugin"]
    assert detail["ref"] == old_entry["ref"]
    assert detail["description"] == "Original readings skill."
    assert detail["domains"] == ["science"] and detail["categories"] == ["analysis"]
    assert detail["official"] is True and detail["local"] is True and detail["conflict"] is False
    assert detail["license"] == "MIT" and detail["license_files"] == ["LICENSE"]
    assert detail["network"] is False and detail["external_knowledge"] is False
    assert detail["usage"] == "Compare two readings and report the difference."
    assert detail["source_kind"] == "official"
    assert detail["upstream"] == {
        **old_entry["upstream"], "url": f"{repository}/tree/{'a' * 40}/skills/readings",
    }
    assert old_entry["sha256"] not in json.dumps(payload)

    write_catalog(cache, {**old_entry, "sha256": latest_entry["sha256"]}, latest_entry)
    status, payload = get_detail(console[0], old_entry["ref"])
    assert status == 200, payload
    assert payload["plugin"]["conflict"] is True
    assert payload["plugin"]["license_files"] == []
    assert "usage" not in payload["plugin"]


def test_plugin_detail_distinguishes_invalid_query_from_missing_version(console, plugin_library, metadata_only):
    port = console[0]
    for query in ("", "?ref=", "?ref=a&ref=b", "?unknown=value"):
        assert request(port, "GET", DETAIL + query) == (400, {"error": "bad-query"})
    for ref in ("fixture/compare-readings", "../compare-readings@1.2.0", "compare-readings@latest"):
        assert get_detail(port, ref) == (400, {"error": "bad-plugin-ref"})
    assert get_detail(port, "fixture/compare-readings@1.2.0") == (404, {"error": "plugin-not-found"})
