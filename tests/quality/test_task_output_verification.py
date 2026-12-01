"""Safe output bytes and private verifier forwarding stay distinct from actor payloads."""
from copy import deepcopy
import json
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from eval.run import runner
from eval.run.task_output import TaskOutputCapture, protect_agent_output
from eval.run.task_session import TaskSession
from eval.run.task_verification import VerifySpec, verify_output, with_tool_recording
from eval.run.task_workspace import TaskWorkspace


def test_safe_archive_retains_raw_newlines_while_feedback_is_normalized(tmp_path):
    (tmp_path / 'answer.txt').write_bytes(b'answer\r\nline\r')
    (tmp_path / 'trace.jsonl').write_bytes(b'{"step":1}\r\n')
    evidence = {}
    capture = TaskOutputCapture(tmp_path, evidence)
    capture.attempted = True
    capture.process = subprocess.CompletedProcess([], 0, b'raw stdout', b'raw stderr')
    output = capture.collect(stepwise=False)
    assert output.answer == 'answer\nline\n' and output.trace == '{"step":1}\n'
    assert evidence['answer'] == 'answer\r\nline\r' and evidence['trace'] == '{"step":1}\r\n'
    assert evidence['launch_attempted'] is True and evidence['stdout'] == 'raw stdout'
    original = deepcopy(evidence)
    (tmp_path / 'answer.txt').write_text('later mutation')
    capture.capture_pending()
    assert evidence == original


def test_pending_capture_keeps_launch_exception_without_following_actor_alias(tmp_path):
    private = tmp_path / 'private'
    private.mkdir()
    (private / 'sentinel').write_text('must not read')
    (tmp_path / 'answer.txt').symlink_to(private / 'sentinel')
    evidence = {}
    capture = TaskOutputCapture(tmp_path, evidence)
    capture.attempted = True
    capture.error = OSError('authored launch failure')
    capture.capture_pending()
    assert evidence['launch_error'] == {'type': 'OSError', 'detail': 'authored launch failure'}
    assert evidence['answer_status'] != 'captured'
    assert 'must not read' not in str(evidence)


@pytest.mark.parametrize(("url", "credential", "mock", "public"), [
    ("http://127.0.0.1:1/v1", "local", False, True),
    ("https://127.0.0.1:1/v1", "local", False, False),
    ("http://example.invalid/v1", "local", False, False),
    ("http://127.0.0.1:1/v1", "fixture-secret", False, False),
    ("", "harnessgrad-mock-key", True, True),
])
def test_public_key_marker_comes_from_model_route(url, credential, mock, public):
    env = {"HG_AGENT_API_KEY": credential, "HG_AGENT_BASE_URL": url, "HG_AGENT_PUBLIC_CREDENTIAL": "1"}
    assert protect_agent_output("pi", env, platform_mock=mock) == (None if public else credential)
    assert env.get("HG_AGENT_PUBLIC_CREDENTIAL") == ("1" if public else None)
    assert env["HG_AGENT_API_KEY"] == credential


@pytest.mark.skipif(shutil.which("bwrap") is None, reason="bubblewrap is unavailable")
@pytest.mark.parametrize("key", ["local", 'fixture-"credential"'])
def test_task_answer_uses_public_text_and_withholds_credentials(tmp_path, monkeypatch, key):
    monkeypatch.setenv("HG_AGENT_BACKEND", "openai")
    monkeypatch.setenv("HG_AGENT_BASE_URL", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("HG_AGENT_API_KEY", key)
    monkeypatch.setenv("HARNESSGRAD_WORK_ROOT", str(tmp_path))
    repo = tmp_path / "harness"
    repo.mkdir()
    (repo / "harness.json").write_text(json.dumps({
        "name": "opencode", "external_adapter": "opencode", "version": "fixture", "path": ".",
        "entrypoint": "agent.py", "backend": "cli",
    }))
    (repo / "agent.py").write_text('''import argparse, json, os, sys
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--task")
parser.add_argument("--workdir", type=Path)
work = parser.parse_args().workdir
key = os.environ["HG_AGENT_API_KEY"]
(work / "answer.txt").write_text(key)
row = {"harness_identity": {"agent_model": "qwen3-30b-local"}, "reply": key}
(work / "trace.jsonl").write_text(json.dumps(row) + "\\n")
print(key)
print(key, file=sys.stderr)
''')
    result = runner.run_one(repo, {"task_id": "t", "goal": "Answer the fixture."},
                            env={"kind": "files"},
                            verifier={"kind": "answer", "expected": "local",
                                      "trial_evidence": {"version": 1}})
    evidence = result["trial_evidence_output"]
    if key == "local":
        assert result["verdict"]["passed"]
        assert result["answer"] == evidence["answer"] == "local"
        assert result["identity"]["agent_model"] == "qwen3-30b-local"
    else:
        assert result["invalid"]["stage"] == "harness output"
        assert result["answer"] == "" and "verdict" not in result
        assert evidence["answer_status"] == "withheld" and evidence["answer"] is None
        assert evidence["stdout"].strip() == evidence["stderr"].strip() == "<redacted>"
        assert json.loads(evidence["trace"])["reply"] == "<redacted>"
        assert key not in str(result)


def test_private_verify_spec_forwards_only_to_canonical_verifier_and_returns_same_value(tmp_path):
    private = {'kind': 'command', 'inputs': [{'path': 'private', 'content': 'GOLD_SENTINEL'}]}
    environment = {'kind': 'files'}
    services, running = [{'name': 'trusted'}], object()
    spec = VerifySpec(private, environment, True, 9, 't', 'r', 'trial-1', ())
    calls = []
    verdict = {'passed': True, 'score': 0.5}

    def verify(*args, **kwargs):
        calls.append((args, kwargs))
        return verdict

    assert verify_output(tmp_path, spec, 'answer', service_specs=services, running=running, verify=verify) is verdict
    assert calls == [((tmp_path, private, 'answer'), {
        'sandbox': True, 'task_id': 't', 'run_id': 'r', 'trial_id': 'trial-1', 'timeout_s': 9,
        'env': environment, 'service_specs': services, 'running': running, 'immutable_runtimes': ()})]
    assert spec.declaration is private


def test_recording_input_is_added_privately_without_mutating_original_or_following_target_alias(tmp_path):
    workdir = tmp_path / 'task'
    workdir.mkdir()
    source = tmp_path / 'sealed'
    source.mkdir()
    (source / 'record.json').write_text('authored')
    entry = {'path': 'recording', 'from': str(source), 'immutable': True}
    tool = SimpleNamespace(recording_input=lambda **kwargs: entry)
    original = {'kind': 'command', 'inputs': [{'path': 'gold', 'content': 'PRIVATE'}]}
    before = deepcopy(original)
    updated = with_tool_recording(workdir, original, tool, archive_root=tmp_path)
    assert updated['inputs'] == [*original['inputs'], entry] and original == before
    (workdir / 'recording').rmdir()
    (workdir / 'recording').symlink_to(source, target_is_directory=True)
    with pytest.raises(ValueError, match='symlink'):
        with_tool_recording(workdir, original, tool, archive_root=tmp_path)
    assert (source / 'record.json').read_text() == 'authored'


def test_usage_and_gateway_evidence_are_read_while_backends_are_alive():
    workspace = TaskWorkspace()
    session = TaskSession(workspace)
    events = []
    session.services = SimpleNamespace(usage=lambda: events.append('services-usage') or {'reported': 'service'})
    session.tool = SimpleNamespace(model=SimpleNamespace(report=lambda: events.append('model-report') or {'raw': True}))
    session.model = SimpleNamespace(target=('127.0.0.1', 1), account=lambda: events.append('account') or {'connections': 2})
    try:
        result = session.environment_usage(project_model=lambda report: events.append('project') or {'projected': report})
        assert result == {'projected': {'raw': True}}
        assert session.model_evidence() == {'published': True, 'target': '127.0.0.1:1', 'connections': 2}
        assert events == ['services-usage', 'model-report', 'project', 'account']
    finally:
        workspace.remove_task()
