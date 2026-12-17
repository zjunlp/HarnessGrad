"""Offline controls for Pi release admission and JSON-mode observations."""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
from types import SimpleNamespace

import pytest

from base_harness.pi import pi_runtime, task_support
from eval.containers import external_runtime, npm_runtime
from harnessgrad.cli import main
from harnessgrad.execution import node_toolchain
from methods import bun_workspace
from harnessgrad.evidence_reports.evidence_stats import actor_runtime
from tools.harness_setup import install_omp_harness as omp_installer
from tools.harness_setup import install_pi_harness as installer
from tools.harness_setup import native_release


def test_pi_release_mapping_and_evidence():
    assert pi_runtime.asset("1.6.0", "x86_64")[0] == "pi-linux-x64.tar.gz"
    assert pi_runtime.asset("1.6.0", "aarch64")[0] == "pi-linux-arm64.tar.gz"
    with pytest.raises(ValueError, match="Unsupported Pi"):
        pi_runtime.asset("1.6.0", "i686")
    point = {"identity": {"harness_name": "pi"}}
    assert actor_runtime(point)["status"] == "incomplete"
    point["harness_runtime"] = [{"pi": {"kind": "pi", "complete": True, "cacheable": True}}]
    assert actor_runtime(point)["status"] == "recorded"


@pytest.mark.parametrize(("member", "checksum_ok", "error"), [
    ("pi/pi", True, None),
    ("pi/pi", False, "SHA-256 mismatch"),
    ("pi/../escaped", True, "archive layout"),
])
def test_pi_archive_layout_and_checksum(tmp_path, monkeypatch, member, checksum_ok, error):
    buffer = io.BytesIO()
    data = b"fixture"
    with tarfile.open(fileobj=buffer, mode="w:gz") as bundle:
        entry = tarfile.TarInfo(member)
        entry.size = len(data)
        bundle.addfile(entry, io.BytesIO(data))
    blob = buffer.getvalue()
    monkeypatch.setattr(installer, "urlopen", lambda *args, **kwargs: io.BytesIO(blob))
    checksum = hashlib.sha256(blob).hexdigest() if checksum_ok else "0" * 64
    if error:
        with pytest.raises(ValueError, match=error):
            installer._download("1.6.0", "pi-linux-x64.tar.gz", checksum, tmp_path)
        assert not (tmp_path / "pi").exists()
        assert not (tmp_path / "escaped").exists()
    else:
        installer._download("1.6.0", "pi-linux-x64.tar.gz", checksum, tmp_path)
        assert (tmp_path / member).read_bytes() == data


@pytest.mark.parametrize("result_fields,returncode", [
    ({}, None),
    ({"structuredContent": {"exit_code": 7}}, 7),
    ({"details": {"exitCode": 7}}, 7),
    ({"details": {"exitCode": 0}, "structuredContent": {"exit_code": 7}}, 0),
    ({"details": {"exitCode": "unavailable"}, "structuredContent": {"exit_code": 0}}, 0),
    ({"details": "unavailable", "structuredContent": {"exit_code": 7}}, 7),
])
def test_pi_tool_feedback_and_missing_usage(result_fields, returncode):
    records = []
    trace = task_support.Trace(records.append, "selected-model")
    message = {"role": "assistant", "provider": "harnessgrad", "model": "selected-model"}
    trace.feed({"type": "message_end", "message": {
        **message, "stopReason": "toolUse",
        "usage": {"totalTokens": 12, "input": 7, "output": 2, "cacheRead": 2, "cacheWrite": 1},
    }})
    assert trace.usage()["input_tokens"] == 10
    assert trace.usage()["uncached_input_tokens"] == 7
    trace.feed({"type": "tool_execution_start", "toolCallId": "bash-1", "args": {"command": "exit 7"}})
    trace.feed({"type": "tool_execution_end", "toolCallId": "bash-1", "toolName": "bash", "isError": True,
                "result": {"content": [{"type": "text", "text": "failed"}], **result_fields}})
    trace.feed({"type": "message_end", "message": {
        **message, "stopReason": "stop", "content": [{"type": "text", "text": "final"}],
        "usage": {"totalTokens": 0, "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
    }})
    trace.feed({"type": "agent_settled", "aborted": False})
    assert trace.final == "final" and trace.settled and not trace.pending
    assert trace.usage()["calls"] == 2 and trace.usage()["input_tokens"] is None
    assert records[1]["tool_error"] is True
    assert records[1]["observation"] == {
        "kind": "shell", "returncode": returncode, "output_chars": 6, "truncated": False,
    }


@pytest.mark.parametrize(("error", "status"), [
    ({"errorMessage": "503: upstream private body"}, 503),
    ({"errorStatus": 503, "errorMessage": "upstream private body"}, 503),
    ({"errorMessage": "401: upstream private body"}, 401),
    ({"errorStatus": 429, "errorMessage": "upstream private body"}, 429),
])
@pytest.mark.parametrize("recovered", [False, True])
def test_pi_family_reports_only_terminal_model_http_failure(tmp_path, monkeypatch, capsys, error, status, recovered):
    monkeypatch.setenv("HG_AGENT_BACKEND", "openai")
    monkeypatch.setenv("HG_AGENT_MODEL", "fixture-model")
    monkeypatch.setenv("HG_AGENT_BASE_URL", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("HG_AGENT_API_KEY", "fixture-secret")
    assistant = {"role": "assistant", "provider": "harnessgrad", "model": "fixture-model"}
    events = [{"type": "message_end", "message": {**assistant, "stopReason": "error", **error}}]
    if recovered:
        events.append({"type": "message_end", "message": {
            **assistant, "stopReason": "stop", "content": [{"type": "text", "text": "answer"}],
        }})
    events.append({"type": "agent_settled"})
    stream = "\n".join(json.dumps(event) for event in events)
    binding = {"version": "1.6.0", "argv": [sys.executable, "-c", f"print({stream!r})"]}

    result = task_support.run({"task_id": "t1", "goal": "fixture"}, tmp_path, name="pi", harness=tmp_path,
                              resolve=lambda *_: binding, configure=lambda *_: None, cli_args=lambda _: [],
                              timeout_key="HG_AGENT_PI_TIMEOUT_S", terminal_event="agent_settled")

    trace = (tmp_path / "trace.jsonl").read_text()
    assert json.loads(trace.splitlines()[0])["harness_identity"]["agent_backend"] == "openai"
    assert "upstream private body" not in trace
    if recovered:
        assert result == 0 and (tmp_path / "answer.txt").read_text() == "answer"
        assert capsys.readouterr().err == ""
    else:
        assert result == 1 and not (tmp_path / "answer.txt").exists()
        assert capsys.readouterr().err == f"Model provider failure: HTTP {status}\n"
        assert any(row.get("http_status") == status for row in map(json.loads, trace.splitlines()))


def test_omp_asset_bytes_are_checked_before_publication(tmp_path, monkeypatch):
    asset, _ = omp_installer.omp_runtime.asset("19.2.0", "x86_64")
    assert asset == "omp-linux-x64"
    data = b"fixture executable"
    def fetch(url, **kwargs):
        assert url.endswith("/releases/download/v19.2.0/omp-linux-x64")
        return io.BytesIO(data)
    monkeypatch.setattr(omp_installer, "urlopen", fetch)
    wrong, correct = tmp_path / "wrong", tmp_path / "correct"
    wrong.mkdir()
    correct.mkdir()
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        omp_installer._download("19.2.0", asset, "0" * 64, wrong)
    assert not (wrong / "omp/omp").stat().st_mode & 0o111
    omp_installer._download("19.2.0", asset, hashlib.sha256(data).hexdigest(), correct)
    assert (correct / "omp/omp").read_bytes() == data
    assert (correct / "omp/omp").stat().st_mode & 0o111


def test_omp_installer_refuses_arm64_before_creating_installation(tmp_path, monkeypatch):
    monkeypatch.setattr(omp_installer.omp_runtime.platform, "system", lambda: "Linux")
    monkeypatch.setattr(omp_installer.omp_runtime.platform, "machine", lambda: "aarch64")
    root = tmp_path / "installation"
    with pytest.raises(ValueError, match="Unsupported Oh My Pi Linux architecture 'aarch64'"):
        omp_installer.install("19.2.0", root)
    assert not root.exists()


def test_native_install_refreshes_adapter_without_replacing_the_checked_release(monkeypatch):
    version, blob = "1.2.3", b"pinned executable"
    downloads = []
    with tempfile.TemporaryDirectory(prefix="hg-native-seed-", dir=Path.home()) as directory:
        base = Path(directory)
        template = base / "platform/base_harness/pi"
        template.mkdir(parents=True)
        (template / "harness.json").write_text('{"components":{"delegation":["agent.py"]}}')
        (template / "agent.py").write_text("# original adapter\n")
        root = base / "installs"
        monkeypatch.setattr(native_release.platform, "system", lambda: "Linux")
        digest = hashlib.sha256(blob).hexdigest()
        runtime = SimpleNamespace(
            RELEASES={version: digest}, RECORD="_record", asset=lambda *_: ("binary", digest),
            resolve=lambda harness, *args, **kwargs: json.loads((harness / "harness.json").read_text())["_record"],
            installation=lambda payload, *args, **kwargs: {"version": version, "runtime_paths": [str(payload)]},
        )

        def fetch(_version, _asset, _digest, instance):
            payload = instance / "binary"
            payload.write_bytes(blob)
            downloads.append(payload)

        def install_seed():
            return native_release.install_native_release(
                version, root, template=template, runtime=runtime, repository="fixture/cli",
                payload_name="binary", hash_field="asset_sha256", download=fetch, probe=lambda _: None)

        original = install_seed()
        (template / "agent.py").write_text("# revised adapter\n")
        refreshed = install_seed()
        assert refreshed != original and refreshed.parent == original.parent
        assert (original / "agent.py").read_text() == "# original adapter\n"
        assert (refreshed / "agent.py").read_text() == "# revised adapter\n"
        assert downloads == [original.parent / "binary"]
        assert downloads[0].read_bytes() == blob
        assert install_seed() == refreshed


@pytest.mark.parametrize("name, module, asset, mode", [
    ("pi", installer, "pi-linux-x64.tar.gz", ["--mode", "fixed"]),
    ("oh-my-pi", omp_installer, "omp-linux-x64", []),
])
def test_unverified_native_installation_is_admitted_only_with_its_receipt(name, module, asset, mode,
                                                                         monkeypatch, capsys):
    version = "99.1.0"
    payload = b"fixture"
    if name == "pi":
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:gz") as bundle:
            files = {"pi/pi": b"\x7fELF fixture", "pi/package.json": json.dumps({
                "name": "@earendil-works/pi-coding-agent", "version": version}).encode()}
            for path, data in files.items():
                entry = tarfile.TarInfo(path)
                entry.mode = 0o755
                entry.size = len(data)
                bundle.addfile(entry, io.BytesIO(data))
        payload = buffer.getvalue()
    checksum = hashlib.sha256(payload).hexdigest()
    monkeypatch.setattr(native_release, "_github_json", lambda repo, resource: {
        "tag_name": f"v{version}", "assets": [{"name": asset, "state": "uploaded", "digest": f"sha256:{checksum}"}],
    })
    monkeypatch.setattr(module, "urlopen", lambda *args, **kwargs: io.BytesIO(payload))
    probes = []
    monkeypatch.setattr(module, "_probe", probes.append)
    with tempfile.TemporaryDirectory(prefix="hg-unverified-release-", dir=Path.home()) as directory:
        args = ["harness", "install", name, "--version", version, "--install-root", directory, *mode]
        assert main(args) == 0
        output = capsys.readouterr()
        assert "Warning:" in output.err and f"{version} is unverified" in output.err
        harness = Path(output.out.strip())
        assert len(probes) == 1 and probes[0]["verified"] is False
        identity = external_runtime.identities(harness)[name]
        assert identity["complete"] and identity["verified"] is False
        assert main(args) == 0
        assert capsys.readouterr().out.strip() == str(harness)
        assert len(probes) == 1
        receipt = harness.parents[1] / "unverified-installation.json"
        receipt.unlink()
        with pytest.raises(external_runtime.RuntimeUnavailable, match="external installation receipt"):
            external_runtime.identities(harness)


def test_unverified_pi_source_records_both_release_pins(monkeypatch, capsys):
    version, commit = "99.1.0", "a" * 40
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as bundle:
        files = {pi_runtime.SOURCE_CLI: b"// fixture\n", pi_runtime.SOURCE_RESOLVER: b"// fixture\n",
                 "package-lock.json": b'{"lockfileVersion":3,"packages":{}}'}
        for path, data in files.items():
            entry = tarfile.TarInfo(f"pi-{version}/{path}")
            entry.size = len(data)
            bundle.addfile(entry, io.BytesIO(data))
    payload = buffer.getvalue()
    checksum = hashlib.sha256(payload).hexdigest()
    monkeypatch.setattr(installer, "release_asset_sha256", lambda *args: checksum)
    monkeypatch.setattr(installer, "release_commit", lambda *args: commit)
    monkeypatch.setattr(installer, "urlopen", lambda *args, **kwargs: io.BytesIO(payload))
    monkeypatch.setattr(npm_runtime, "prepare", lambda *args, **kwargs: None)
    monkeypatch.setattr(npm_runtime, "_installed", lambda *args: ("b" * 64, ()))
    probes = []
    monkeypatch.setattr(installer, "_probe_editable", lambda harness, record: probes.append(record))

    def provision(root):
        node = root / node_toolchain.DEFAULT.dist
        for executable in (node / "bin/node", node / "lib/node_modules/npm/bin/npm-cli.js"):
            executable.parent.mkdir(parents=True, exist_ok=True)
            executable.write_bytes(b"fixture")
        pin = hashlib.sha256(b"fixture").hexdigest()
        (node / ".harnessgrad-node.json").write_text(json.dumps({
            "archive_sha256": node_toolchain.DEFAULT.archive_sha256, "node_sha256": pin, "npm_sha256": pin,
        }))
        return node

    with tempfile.TemporaryDirectory(prefix="hg-unverified-source-", dir=Path.home()) as directory:
        root = Path(directory)
        harness = installer.install(version, root, mode="editable", provision_node=provision)
        assert installer.install(version, root, mode="editable", provision_node=provision) == harness
        assert len(probes) == 1
        identity = npm_runtime.identity(harness)
        assert (identity["node_version"], identity["npm_version"]) == ("26.15.0", "11.21.3")
        assert (identity["release_commit"], identity["source_archive_sha256"], identity["verified"]) == (
            commit, checksum, False)
        assert capsys.readouterr().err.count(f"Warning: Pi {version} is unverified.") == 2


def test_omp_requires_a_terminal_agent_end():
    trace = task_support.Trace(lambda row: None, "ling", terminal_event="agent_end")
    trace.feed({"type": "agent_end", "isTerminal": False})
    assert not trace.settled
    trace.feed({"type": "agent_end", "isTerminal": True})
    assert trace.settled


@pytest.mark.parametrize(("link", "error"), [
    ("packages/agent", None),
    ("../agent", "unsafe relative path"),
    ("packages/foreign", "owned workspace"),
])
def test_pi_npm_lock_workspace_links(tmp_path, link, error):
    source = tmp_path / "pi"
    agent = source / "packages/agent"
    agent.mkdir(parents=True)
    (agent / "package.json").write_text("{}")
    (source / "package-lock.json").write_text(json.dumps({"lockfileVersion": 3, "packages": {
        "": {}, "packages/agent": {},
        "node_modules/@earendil-works/pi-agent-core": {"link": True, "resolved": link},
    }}))
    if error:
        with pytest.raises(ValueError, match=error):
            npm_runtime._inputs(source)
    else:
        assert [path for path, _ in npm_runtime._inputs(source)] == [
            "package-lock.json", "packages/agent/package.json",
        ]


def test_pi_npm_candidate_can_be_staged_for_an_improver(tmp_path):
    (tmp_path / "harness.json").write_text(json.dumps({"runtime": {"kind": "npm", "source": "pi"}}))
    assert bun_workspace.stage_candidate(tmp_path, None) is None
    assert not (tmp_path / ".state").exists()
