"""H0 reuse binds a recipient to the donor's recorded and measured agent identity."""
import json

import pytest


def _donor(tmp_path):
    agent = {"model": "agent-a", "backend": "openai", "base_url": "http://local-a/v1"}
    metadata = {"config": {"agent": dict(agent)}}
    point = {"measured_by_platform": True,
             "identity": {"agent_model": "agent-a", "agent_backend": "openai"}}
    (tmp_path / "run_meta.json").write_text(json.dumps(metadata), encoding="utf-8")
    (tmp_path / "curve.jsonl").write_text(json.dumps(point) + "\n", encoding="utf-8")
    return agent, metadata, point


def _problems(run, agent, *, env=None):
    from harnessgrad.provenance.h0_identity import agent_problems
    point = json.loads((run / "curve.jsonl").read_text(encoding="utf-8"))
    return agent_problems(run, point, model=agent["model"], backend=agent["backend"],
                          endpoint=agent["base_url"], env=env)


def test_matching_recorded_and_measured_agent_identity_can_be_reused(tmp_path):
    agent, _, _ = _donor(tmp_path)
    assert _problems(tmp_path, agent) == []


@pytest.mark.parametrize("name,trace_name,legacy_backend,details", [
    ("codex", "codex-agent", "codex", {}),
    ("deepseek-harness", "deepseek-harness", "dsh-headless",
     {"model_patch": "/task/model.patch.yml", "agent_base_url": "http://local-a/v1"}),
    ("hermes-agent", "hermes-agent", "hermes-agent", {"cli_version": "0.23.4"}),
    ("oh-my-pi", "oh-my-pi", "oh-my-pi", {"cli_version": "19.2.0"}),
    ("pi", "pi", "pi", {"cli_version": "1.6.0"}),
])
def test_known_legacy_cli_labels_match_only_their_own_trace(tmp_path, name, trace_name, legacy_backend, details):
    agent, _, point = _donor(tmp_path)
    trace = {"harness": trace_name, "agent_backend": legacy_backend, **details}
    point["identity"].update(harness_name=name, agent_backend=legacy_backend, harness_identity=trace)
    curve = tmp_path / "curve.jsonl"
    curve.write_text(json.dumps(point) + "\n")
    assert _problems(tmp_path, agent) == []
    assert _problems(tmp_path, {**agent, "base_url": "http://other/v1"})
    trace["harness"] = "unrecognized-adapter"
    curve.write_text(json.dumps(point) + "\n")
    assert _problems(tmp_path, agent)


def test_legacy_deepseek_without_the_model_patch_has_unknown_backend(tmp_path):
    agent, _, point = _donor(tmp_path)
    point["identity"].update(harness_name="deepseek-harness", agent_backend="dsh-headless", harness_identity={
        "harness": "deepseek-harness", "agent_backend": "dsh-headless", "model_patch": None,
        "agent_base_url": agent["base_url"],
    })
    (tmp_path / "curve.jsonl").write_text(json.dumps(point) + "\n")
    assert _problems(tmp_path, agent)


@pytest.mark.parametrize("harness,backend,runtime", [
    ("opencode", "openai", {"runtime": {"schema": 4}}),
    ("opencode-agent", "opencode", {"runtime": {"schema": 3}}),
    ("opencode-agent", "opencode", {"runtime": {"schema": 4}}),
    ("opencode-agent", "opencode", {"runtime": {"editable": True, "version": "2.4.2"}}),
    ("opencode-agent", "opencode",
     {"source": "opencode/packages/cli/src/index.ts", "source_in_candidate": True, "source_sha256": "a" * 64}),
])
@pytest.mark.parametrize("wire", ["chat", "responses"])
def test_opencode_requires_matching_wire_for_both_trace_spellings(tmp_path, harness, backend, runtime, wire):
    agent, _, point = _donor(tmp_path)
    trace = {"harness": harness, "agent_backend": backend, "wire": wire, **runtime}
    point["identity"].update(harness_name="opencode", agent_backend=backend, harness_identity=trace)
    curve = tmp_path / "curve.jsonl"
    curve.write_text(json.dumps(point) + "\n")
    env = {"HG_AGENT_OPENCODE_WIRE": wire} if wire == "responses" else {}
    assert _problems(tmp_path, agent, env=env) == []
    other_wire = "responses" if wire == "chat" else "chat"
    assert _problems(tmp_path, agent, env={"HG_AGENT_OPENCODE_WIRE": other_wire})
    del trace["wire"]
    curve.write_text(json.dumps(point) + "\n")
    assert _problems(tmp_path, agent, env=env)


def test_unrecognized_opencode_legacy_runtime_is_refused(tmp_path):
    agent, _, point = _donor(tmp_path)
    point["identity"].update(harness_name="opencode", agent_backend="opencode", harness_identity={
        "harness": "opencode-agent", "agent_backend": "opencode", "runtime": {"schema": 2}, "wire": "chat",
    })
    (tmp_path / "curve.jsonl").write_text(json.dumps(point) + "\n")
    assert _problems(tmp_path, agent, env={})


def test_same_named_custom_harness_has_no_opencode_wire_requirement(tmp_path):
    agent, _, point = _donor(tmp_path)
    point["identity"].update(harness_name="opencode", harness_identity={"harness": "opencode"})
    curve = tmp_path / "curve.jsonl"
    curve.write_text(json.dumps(point) + "\n")
    assert _problems(tmp_path, agent, env={}) == []

    point["env"] = {"harness_runtime": [{"opencode": {"wire": "chat"}}]}
    curve.write_text(json.dumps(point) + "\n")
    assert _problems(tmp_path, agent, env={})


@pytest.mark.parametrize("field,value", [("model", "agent-b"), ("backend", "mock"),
                                         ("base_url", "http://local-b/v1")])
def test_recipient_agent_must_match_donor_measurement(tmp_path, field, value):
    agent, _, _ = _donor(tmp_path)
    agent[field] = value
    assert _problems(tmp_path, agent)


@pytest.mark.parametrize("missing", ["metadata", "agent", "model", "backend", "base_url"])
def test_unknown_legacy_agent_identity_is_not_assumed_comparable(tmp_path, missing):
    agent, metadata, _ = _donor(tmp_path)
    if missing == "metadata":
        (tmp_path / "run_meta.json").unlink()
    else:
        if missing == "agent":
            metadata["config"].pop("agent")
        else:
            metadata["config"]["agent"].pop(missing)
        (tmp_path / "run_meta.json").write_text(json.dumps(metadata), encoding="utf-8")
    assert _problems(tmp_path, agent)


@pytest.mark.parametrize("change", ["model", "backend", "missing", "unverified"])
def test_curve_must_verify_the_recorded_agent_identity(tmp_path, change):
    agent, _, point = _donor(tmp_path)
    if change == "missing":
        point.pop("identity")
    elif change == "unverified":
        point["measured_by_platform"] = False
    else:
        point["identity"]["agent_" + change] = "different"
    (tmp_path / "curve.jsonl").write_text(json.dumps(point), encoding="utf-8")
    assert _problems(tmp_path, agent)


def test_explicit_mock_model_and_endpoint_absences_are_valid_recorded_facts(tmp_path):
    agent, metadata, point = _donor(tmp_path)
    agent.update(model=None, backend="mock", base_url="")
    metadata["config"]["agent"] = dict(agent)
    point["identity"].update(agent_model=None, agent_backend="mock")
    (tmp_path / "run_meta.json").write_text(json.dumps(metadata), encoding="utf-8")
    (tmp_path / "curve.jsonl").write_text(json.dumps(point), encoding="utf-8")
    assert _problems(tmp_path, agent) == []


def test_reused_point_requires_the_original_donor_endpoint_evidence(tmp_path):
    agent, metadata, point = _donor(tmp_path)
    # A historical consumer may have inherited a point from a different endpoint.
    agent["base_url"] = "http://recipient-b/v1"
    metadata["config"]["agent"] = dict(agent)
    point["shared_from"] = {"run_id": "original-donor-a"}
    (tmp_path / "run_meta.json").write_text(json.dumps(metadata), encoding="utf-8")
    (tmp_path / "curve.jsonl").write_text(json.dumps(point), encoding="utf-8")
    assert any("original donor" in problem for problem in _problems(tmp_path, agent))
