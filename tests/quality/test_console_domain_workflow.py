"""Loopback integration for Console domain workflows, using only offline fixtures."""
from __future__ import annotations

from http.client import HTTPConnection
import json
from pathlib import Path
import threading
import time

import pytest

from console import server
from harnessgrad.customization.workflow.acceptance import compare
from harnessgrad.customization.workflow.contracts import digest
from harnessgrad.customization.workflow.store import atomic


@pytest.fixture
def console(tmp_path, monkeypatch):
    runs = tmp_path / "domain-runs"
    monkeypatch.setattr(server, "DOMAIN_RUNS", runs)
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_RUNS", str(runs))
    monkeypatch.delenv("HG_CONSOLE_DOMAIN_ENV_FILE", raising=False)
    monkeypatch.setenv("PYTHONDONTWRITEBYTECODE", "1")
    for name in tuple(server.os.environ):
        if name.startswith(("HG_AGENT_", "HG_METHOD_", "HG_JUDGE_")):
            monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HG_AGENT_BACKEND", "mock")
    monkeypatch.setenv("HG_METHOD_API_KEY", "private-model-key-fixture")
    httpd = server.ConsoleServer(("127.0.0.1", 0), server.Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield httpd.server_port, runs
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def request(port, method, path, value=None, *, raw=None, headers=None):
    headers = dict(headers or {})
    if value is not None or raw is not None:
        headers.setdefault("Content-Type", "application/json")
    body = json.dumps(value).encode() if value is not None else raw
    connection = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        return response.status, json.loads(response.read())
    finally:
        connection.close()


@pytest.fixture
def configuration(tmp_path):
    source = tmp_path / "my-harness"
    source.mkdir()
    (source / "harness.json").write_text(
        json.dumps({"name": "console-demo", "version": "1", "entrypoint": "agent.py",
                    "env_kinds": ["files"]}), encoding="utf-8",
    )
    (source / "agent.py").write_text(
        'raise RuntimeError("init must never run the harness")\n', encoding="utf-8",
    )
    return {
        "config": {
            "schema": "harnessgrad.domain.v1",
            "goal": "Adapt the demo to the supplied task.",
            "harness": source.name,
            "sources": [{"id": "manual", "text": "private-source-text-fixture"}],
            "protocol": {
                "description": "Answer from the stated rules.",
                "external_knowledge": False,
                "network": "none",
                "aggregation": "mean_task_score",
                "turn_aggregation": "mean",
            },
            "data": {"questions": 12, "validation_fraction": 0.5},
            "execution": {"request_timeout_s": 5, "actor_timeout_s": 5,
                          "verify_timeout_s": 5, "trials": 1},
            "acceptance": {"alpha": 0.05, "min_gain": 0},
        },
        "mode": "init",
        "base_dir": str(tmp_path),
    }


def wait_for_idle(port, run_id):
    path = f"/api/domain/{run_id}"
    deadline = time.monotonic() + 20
    while True:
        status, detail = request(port, "GET", path)
        assert status == 200, detail
        if not detail["active"]:
            return detail
        assert time.monotonic() < deadline, detail
        time.sleep(0.05)


def initialize(port, configuration):
    status, detail = request(port, "POST", "/api/domain", configuration)
    assert status == 202, detail
    assert "private-" not in json.dumps(detail)
    return wait_for_idle(port, detail["id"])


def test_domain_base_harness_catalogue_lists_shipped_names(console):
    port, runs = console
    root = server.PLATFORM_ROOT / "base_harness"
    declared = json.loads((root / "launchable.json").read_bytes())["harnesses"]
    assert {"codex", "loop"} <= set(declared)
    assert "oracle" not in declared
    assert request(port, "GET", "/api/domain/base-harnesses") == (200, {"harnesses": declared})
    assert not runs.exists()


def test_domain_base_harness_catalogue_excludes_other_sources(console, configuration, tmp_path, monkeypatch):
    port, runs = console
    platform = tmp_path / "platform"
    monkeypatch.setattr(server, "PLATFORM_ROOT", platform)
    root = platform / "base_harness"

    def write_manifest(path, role):
        path.mkdir(parents=True)
        manifest = path / "harness.json"
        manifest.write_text(json.dumps({"role": role}), encoding="utf-8")
        return manifest

    outside = tmp_path / "outside"
    outside_manifest = write_manifest(outside, "harness")
    write_manifest(root / "codex", "harness")
    write_manifest(root / "unlisted", "harness")
    write_manifest(root / "oracle", "control")
    write_manifest(root / "control", "control")
    (root / "outside").symlink_to(outside, target_is_directory=True)
    (root / "manifest-link").mkdir()
    (root / "manifest-link" / "harness.json").symlink_to(outside_manifest)
    (root / "launchable.json").write_text(json.dumps({
        "harnesses": ["codex", "codex", "oracle", "control", "missing", "outside",
                      "manifest-link", "../../outside", None],
    }), encoding="utf-8")

    assert request(port, "GET", "/api/domain/base-harnesses") == (200, {"harnesses": ["codex"]})
    for name in ("unlisted", "oracle", "control", "missing", "outside", "manifest-link", "../../outside", None):
        configuration["base_harness"] = name
        for endpoint in ("/api/domain/preview", "/api/domain"):
            status, problem = request(port, "POST", endpoint, configuration)
            assert (status, problem["error"], problem["field"]) == (
                400, "domain-input-unavailable", "config.harness")
    assert not runs.exists()


def test_domain_base_harness_uses_platform_source_independently_of_base_directory(console, configuration, tmp_path):
    port, runs = console
    source = (server.PLATFORM_ROOT / "base_harness" / "loop").resolve()
    guide = tmp_path / "reference.txt"
    guide.write_text("Synthetic development material.", encoding="utf-8")
    different_source = tmp_path / "base_harness" / "loop"
    different_source.mkdir(parents=True)
    (different_source / "agent.py").write_text("# Different source\n", encoding="utf-8")
    config = configuration["config"]
    config["sources"].append({"id": "guide", "path": guide.name})
    config["harness"] = "base_harness/loop"
    configuration["base_harness"] = "loop"

    assert request(port, "POST", "/api/domain/preview", configuration) == (200, {"ok": True})
    assert not runs.exists()
    initialized = initialize(port, configuration)
    assert initialized["command"]["status"] == "completed", initialized
    assert str(source) not in json.dumps(initialized)
    state = json.loads((runs / initialized["id"] / "state.json").read_bytes())
    assert state["config"]["harness"] == str(source)
    assert state["config"]["sources"][1]["path"] == str(guide)
    baseline = Path(state["current"]["path"])
    assert (baseline / "agent.py").read_bytes() == (source / "agent.py").read_bytes()


def test_external_domain_base_harness_uses_prepared_source_for_preview_and_init(console, configuration, tmp_path, monkeypatch):
    from tools.harness_setup import installation_store

    port, runs = console
    installed = tmp_path / "private-installed-source"
    installed.mkdir()
    (installed / "harness.json").write_text(json.dumps({
        "name": "codex", "version": "1.0.0", "entrypoint": "agent.py", "env_kinds": ["files"],
        "external_adapter": "codex", "_codex_runtime": {"version": "codex-cli 1.0.0"},
    }), encoding="utf-8")
    (installed / "agent.py").write_text('raise RuntimeError("initialization must not run an actor")\n', encoding="utf-8")
    local_env = tmp_path / "domain.env"
    local_env.write_text("HG_AGENT_MODEL=fixture-from-domain-dotenv\n", encoding="utf-8")
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(local_env))
    monkeypatch.setenv("HG_AGENT_MODEL", "different-ambient-fixture")
    store = tmp_path / "private-installations-store"
    monkeypatch.setenv("HG_CONSOLE_HARNESS_INSTALL_ROOT", str(store))
    selections = []

    def select(root, name, mode, version, *, env, **options):
        assert (root, name, mode, version) == (store, "codex", "fixed", "")
        assert env["HG_AGENT_MODEL"] == "fixture-from-domain-dotenv"
        selections.append(name)
        return {"argv": ["--harness-path", str(installed)]}

    monkeypatch.setattr(installation_store, "select", select)
    configuration["base_harness"] = "codex"
    assert request(port, "POST", "/api/domain/preview", configuration) == (200, {"ok": True})
    assert not runs.exists()
    detail = initialize(port, configuration)
    assert detail["command"]["status"] == "completed", detail
    state = json.loads((runs / detail["id"] / "state.json").read_bytes())
    assert state["config"]["harness"] == str(installed)
    assert (Path(state["current"]["path"]) / "agent.py").read_bytes() == (installed / "agent.py").read_bytes()
    assert selections == ["codex", "codex"]


def test_unprepared_domain_base_harness_error_preserves_legacy_config(console, configuration, monkeypatch):
    from tools.harness_setup import installation_store

    port, runs = console

    def missing_installation(*args, **kwargs):
        raise ValueError("No verified installation in /private-installations-store")

    monkeypatch.setattr(installation_store, "select", missing_installation)
    configuration["base_harness"] = "codex"
    for endpoint in ("/api/domain/preview", "/api/domain"):
        status, error = request(port, "POST", endpoint, configuration)
        assert (status, error["error"], error["field"]) == (400, "domain-harness-unprepared", "config.harness")
        assert "private-" not in json.dumps(error)
    assert not runs.exists()

    del configuration["base_harness"]
    configuration["config"]["harness"] = str(server.PLATFORM_ROOT / "base_harness" / "codex")
    assert request(port, "POST", "/api/domain/preview", configuration) == (200, {"ok": True})


def test_domain_preview_checks_host_inputs_without_creating_a_run(console, configuration, monkeypatch):
    from console.domain import workflow

    port, runs = console
    configuration["title"] = "Offline test"
    config = configuration["config"]
    config["sources"].append({"id": "guide", "path": "private-source.txt"})
    config["data"]["imports"] = [{"id": "examples", "path": "private-import.json"}]
    config["plugins"] = {"library": "private-plugin-library"}

    def unexpected_process(*args, **kwargs):
        pytest.fail("Preview must not spawn a process")

    monkeypatch.setattr(workflow.subprocess, "Popen", unexpected_process)
    for field, name in (
        ("config.sources[1].path", "private-source.txt"),
        ("config.data.imports[0].path", "private-import.json"),
        ("config.plugins.library", "private-plugin-library"),
    ):
        status, problem = request(port, "POST", "/api/domain/preview", configuration)
        assert (status, problem["error"], problem["field"]) == (400, "domain-input-unavailable", field)
        assert "private-" not in json.dumps(problem)
        item = runs.parent / name
        if field == "config.plugins.library":
            item.mkdir()
        else:
            item.write_text("synthetic fixture", encoding="utf-8")

    assert request(port, "POST", "/api/domain/preview", configuration) == (200, {"ok": True})
    assert request(port, "GET", "/api/domain") == (200, {"runs": []})
    assert not runs.exists()

    config["harness"] = "."
    for path in ("/api/domain/preview", "/api/domain"):
        status, problem = request(port, "POST", path, configuration)
        assert status == 400
        assert problem["error"] == "domain-harness-overlap"
        assert problem["field"] == "config.harness"
        assert not runs.exists()


def test_domain_preview_hides_operator_settings_and_rejects_multiline_titles(console, configuration, monkeypatch):
    port, runs = console
    configuration["title"] = "name\nsecond line"
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (400, "bad-domain-title", "title")

    configuration["title"] = "Fixture"
    monkeypatch.setenv("HG_METHOD_BASE_URL", "https://user:private-secret@example.invalid/v1")
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (503, "domain-models-unavailable", "operator")
    assert "private-secret" not in json.dumps(problem)
    assert not runs.exists()


def test_run_preview_checks_model_roles_without_connecting(console, configuration, monkeypatch):
    from console.domain import workflow
    from harnessgrad.orchestration import readiness

    port, runs = console
    configuration["mode"] = "run"
    monkeypatch.setattr(workflow.shutil, "which", lambda name, **kwargs: f"/synthetic/{name}")
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (503, "domain-models-unavailable", "operator")
    monkeypatch.setenv("HG_METHOD_BASE_URL", "https://method.invalid/v1")
    monkeypatch.setenv("HG_METHOD_MODEL", "offline-fixture")
    monkeypatch.setattr(readiness, "sandbox_check", lambda: readiness.Check("bwrap", True, False, "fixture"))
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (503, "domain-platform-unavailable", "operator")
    monkeypatch.setattr(readiness, "sandbox_check", lambda: readiness.Check("bwrap", True, True, "fixture"))
    assert request(port, "POST", "/api/domain/preview", configuration) == (200, {"ok": True})

    configuration["config"]["protocol"]["turn_scoring"] = [{"kind": "rubric"}]
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"]) == (503, "domain-models-unavailable")
    monkeypatch.setenv("HG_JUDGE_BASE_URL", "https://judge.invalid/v1")
    monkeypatch.setenv("HG_JUDGE_MODEL", "offline-judge-fixture")
    monkeypatch.setenv("HG_JUDGE_API_KEY", "private-judge-key-fixture")
    assert request(port, "POST", "/api/domain/preview", configuration) == (200, {"ok": True})
    assert not runs.exists()


def test_initialize_domain_run_through_console_and_keep_public_views_aggregate(console, configuration):
    port, runs = console
    assert request(port, "GET", "/api/domain") == (200, {"runs": []})
    initialized = initialize(port, configuration)
    run_id = initialized["id"]
    assert initialized["stage"] == "sources", initialized
    assert initialized["title"] is None
    assert initialized["base_harness_name"] == "console-demo"
    assert initialized["summary"] == {"source_count": 1, "import_count": 0, "questions": 12, "trials": 1}
    assert initialized["phase"] == 1 and initialized["attempt"] == 0
    assert initialized["data_counts"] == {"train": 0, "validation": 0}
    assert initialized["data_plan"] is None
    assert initialized["validation"] is None

    source = Path(configuration["base_dir"]) / configuration["config"]["harness"]
    state_path = runs / run_id / "state.json"
    state = json.loads(state_path.read_bytes())
    assert state["config"]["harness"] == str(source)
    baseline = Path(state["current"]["path"])
    assert (baseline / "agent.py").read_bytes() == (source / "agent.py").read_bytes()
    assert state["pending"] is None
    assert not list((state_path.parent / "jobs").glob("*/result.json"))

    row = {
        "category": "private-category-fixture",
        "sources": ["manual"],
        "evidence": "private-evidence-fixture",
        "turns": [{"prompt": "private-task-prompt-fixture",
                   "scoring": {"kind": "exact", "answers": ["private-gold-answer-fixture"],
                               "case_sensitive": True}}],
    }
    validation = [
        {**row, "id": f"private-task-id-{index}", "family": f"private-family-{index}"}
        for index in range(5)
    ]
    state["dataset"]["validation"] = validation
    state["validation_version"] = {"sha256": digest(validation), "count": len(validation)}
    incumbent = {question["id"]: [{"status": "scored", "score": 0}] for question in validation}
    measured = {
        question["id"]: [{"status": "scored", "score": 1, "answer": "private-actor-answer-fixture"}]
        for question in validation
    }
    state["validation_measurements"] = measured
    decision = compare(validation, incumbent, measured, trials=1, policy=state["config"]["acceptance"])
    state["history"].append({"kind": "acceptance", "attempt": 1, **decision})
    state["events"].append({"kind": "acceptance", "decision": decision})
    state["error"] = "private-error-context-fixture"
    state["failed_operation"] = {"awaiting": "validate_candidate", "diagnostics": {"raw": "private-operation"}}
    state["base_harness"]["name"] = str(source)
    atomic(state_path, state)
    atomic(state_path.parent / "jobs" / "private.json", row)

    status, detail = request(port, "GET", f"/api/domain/{run_id}")
    assert status == 200
    assert detail["base_harness_name"] is None
    assert detail["data_counts"] == {"train": 0, "validation": 5}
    assert detail["validation"] == {"score": 1, "count": 5}
    assert detail["progress"] == {"completed_comparisons": 1, "adopted_candidates": 1}
    assert detail["comparison"] == {
        "attempt": 1, "adopted": True, "incumbent_score": 0, "candidate_score": 1,
        "gain": 1, "p_value": 0.03125, "reason": "accepted",
    }
    assert detail["comparisons"] == [detail["comparison"]]
    assert detail["issue"]
    assert detail["failed_operation"] == "validate_candidate"
    status, listing = request(port, "GET", "/api/domain")
    assert status == 200
    assert len(listing["runs"]) == 1
    assert listing["runs"][0]["id"] == run_id
    assert listing["runs"][0]["validation"] == detail["validation"]
    assert request(port, "GET", f"/api/domain/{run_id}/jobs/private.json")[0] == 404
    for payload in (initialized, detail, listing):
        public = json.dumps(payload)
        assert "private-" not in public
        assert str(source) not in public and str(baseline) not in public
        assert configuration["config"]["goal"] not in public


def test_domain_reports_question_plan_counts_for_an_auto_sized_run(console, configuration):
    port, runs = console
    configuration["config"]["data"] = {}
    assert request(port, "POST", "/api/domain/preview", configuration) == (200, {"ok": True})
    detail = initialize(port, configuration)
    assert detail["summary"] == {"source_count": 1, "import_count": 0, "questions": None, "trials": 1}
    assert detail["data_plan"] is None
    assert detail["data_counts"] == {"train": 0, "validation": 0}

    run_id = detail["id"]
    path = f"/api/domain/{run_id}"
    state_path = runs / run_id / "state.json"
    state = json.loads(state_path.read_bytes())
    state.update(stage="plan_data", awaiting="plan_data", pending={"id": "a" * 32, "kind": "agent"})
    atomic(state_path, state)
    status, planning = request(port, "GET", path)
    assert status == 200
    assert planning["stage"] == "plan_data"
    assert planning["job"]["operation"] == "plan_data"

    counts = {"train": 1, "validation": 1}
    plan = {
        "scenarios": [{"id": f"scenario-{index}", "capability": "private-capability",
                       "description": f"private-description-{index}", "purpose": purpose}
                      for index, purpose in enumerate(counts, 1)],
        "counts": counts,
    }
    state.update(stage="build", awaiting=None, pending=None, data_plan=plan)
    atomic(state_path, state)
    status, planned = request(port, "GET", path)
    assert status == 200
    assert planned["summary"]["questions"] == sum(counts.values())
    assert planned["data_plan"] == counts
    assert planned["data_counts"] == {"train": 0, "validation": 0}
    status, listing = request(port, "GET", "/api/domain")
    assert status == 200
    assert listing["runs"][0]["data_plan"] == counts
    assert "private-" not in json.dumps([planned, listing])


def test_domain_actions_validate_and_dispatch_one_local_step(console, configuration):
    import fcntl

    port, runs = console
    configuration["title"] = "  Domain fixture  "
    initialized = initialize(port, configuration)
    assert initialized["title"] == "Domain fixture"
    run_id = initialized["id"]
    path = f"/api/domain/{run_id}"
    run_root = runs / run_id
    state_path = run_root / "state.json"
    before = state_path.read_bytes()

    assert request(port, "POST", path + "/test",
                   {"dataset": str(runs.parent / "does-not-exist.json")}) == (404, {"error": "unknown endpoint"})
    assert request(port, "POST", path + "/resume", {"dataset": "not-an-option"})[0] == 400
    assert request(port, "POST", path + "/step", {"recovery_note": "not-an-option"})[0] == 400
    with (run_root / "jobs" / ".console" / "controller.lock").open("rb") as controller:
        fcntl.flock(controller, fcntl.LOCK_EX | fcntl.LOCK_NB)
        assert request(port, "GET", path)[1]["active"]
        status, busy = request(port, "POST", path + "/step", {})
        assert status == 409 and busy["error"] == "domain-run-active"

    assert state_path.read_bytes() == before

    status, accepted = request(port, "POST", path + "/step", {})
    assert status == 202, accepted
    detail = wait_for_idle(port, run_id)
    assert detail["title"] == initialized["title"]
    assert detail["summary"] == initialized["summary"]
    state = json.loads(state_path.read_bytes())
    assert state["pending"]["kind"] == "sources"
    assert detail["job"]["operation"] == "sources"
    assert "private-source-text-fixture" not in json.dumps(detail)
    result = run_root / "jobs" / state["pending"]["id"] / "result.json"
    deadline = time.monotonic() + 15
    while not result.exists():
        assert time.monotonic() < deadline
        time.sleep(0.05)
    assert json.loads(result.read_bytes())["status"] == "completed"


@pytest.mark.parametrize(
    "method,path,raw,headers,expected",
    [
        ("GET", "/api/domain?other=1", None, {}, 400),
        ("POST", "/api/domain", b'{}', {"Origin": "https://foreign.invalid"}, 403),
        ("POST", "/api/domain/preview", b'{}', {"Origin": "https://foreign.invalid"}, 403),
        ("POST", "/api/domain", b'{}', {"Host": "foreign.invalid"}, 400),
        ("POST", "/api/domain", b'{}', {"Content-Type": "text/plain"}, 415),
        ("GET", "/api/domain/f123456789abcdef0123456789abcdef", None, {}, 404),
        ("GET", "/api/domain/%2E%2E", None, {}, 404),
    ],
)
def test_invalid_domain_http_requests_do_not_create_state(console, method, path, raw, headers, expected):
    port, runs = console
    status, payload = request(port, method, path, raw=raw, headers=headers)
    assert status == expected, payload
    assert not runs.exists() or not any(runs.iterdir())


def test_duplicate_keys_are_rejected_in_an_otherwise_valid_domain_configuration(console, configuration):
    port, runs = console
    raw = json.dumps(configuration).replace('"min_gain": 0', '"min_gain": 1, "min_gain": 0')
    assert request(port, "POST", "/api/domain", raw=raw.encode()) == (400, {"error": "bad-json"})
    assert not runs.exists() or not any(runs.iterdir())
