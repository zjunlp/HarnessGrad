"""Offline Codex exec receipts, including the real archived subprocess path."""
import json
import sys

import pytest

from methods import cli_improver, editor


def completed(**counts):
    return json.dumps({"type": "turn.completed", "usage": counts})


def test_archived_codex_edit_and_usage(tmp_path, monkeypatch):
    parent = tmp_path / "parent"
    parent.mkdir()
    (parent / "harness.json").write_text("{}")
    (parent / "agent.py").write_text("old")
    fake = tmp_path / "fake-codex"
    fake.write_text(f"#!{sys.executable}\n" + r'''
import json, sys
from pathlib import Path
assert sys.argv[1] == "exec" and sys.argv.count("--json") == 1
Path("agent.py").write_text("edited")
print(json.dumps({"type": "thread.started", "thread_id": "fixture"}))
print(json.dumps({"type": "turn.started"}))
for kind, text in [("agent_message", "Working"), ("agent_message", "Updated agent.py"),
                   ("reasoning", "private text")]:
    print(json.dumps({"type": "item.completed", "item": {"type": kind, "text": text}}))
print(json.dumps({"type": "turn.completed", "usage": {"input_tokens": 110,
    "cached_input_tokens": 80, "output_tokens": 12, "reasoning_output_tokens": 5,
    "extra": "not for the ledger"}}))
print('{"type":"turn.completed","usage":{"input_tokens":999}}', file=sys.stderr)
print('dsh-usage {"input_tokens":999,"output_tokens":999}', file=sys.stderr)
''')
    fake.chmod(0o700)
    monkeypatch.setenv("HG_CODEX_HOME_SOURCE", str(tmp_path / "empty"))
    monkeypatch.delenv("HG_IMPROVER", raising=False)
    monkeypatch.delenv("HG_IMPROVER_ARGS", raising=False)
    monkeypatch.setattr(editor, "_method_workspace", lambda: tmp_path)
    monkeypatch.setattr(editor.tempfile, "tempdir", str(tmp_path))
    monkeypatch.setattr(editor, "_INVOCATION_TOKEN_LIMIT", None)
    monkeypatch.setattr(editor, "_TERMINAL_STOP", {})
    monkeypatch.setattr(editor, "_LAST_IMPROVER", {})
    monkeypatch.setattr(editor, "_PAST_META_USAGE", {"reported_total": 0, "complete": True})
    monkeypatch.setattr(editor, "_SPENT", editor._SPENT.copy())
    editor.reset_spent()
    editor._PAST_META_USAGE.update(reported_total=0, complete=True)

    reply = editor._ask_cli("edit", parent, parent, {"path": str(fake)}, evidence_channel=False)
    assert reply["hypothesis"] == "Updated agent.py"
    assert editor.spent_tokens() == 42
    assert editor.cache_read_tokens() == 80
    assert editor.method_usage()["observed_total_tokens_lower_bound"] == 122
    assert editor.method_usage()["total_tokens"] is None
    raw = next(tmp_path.glob("*usage-ledger.log")).read_text()
    assert "private text" not in raw and "not for the ledger" not in raw
    ledger = json.loads(raw)
    assert ledger["usage"] == ledger["canonical_usage_aggregate"] == {
        "input": 30, "output": 12, "cache_read": 80, "calls": 1}
    record, = ledger["records"]
    assert record["line_index"] == 5
    assert record["codex_turn_usage"]["reasoning_output_tokens"] == 5
    assert record["provider_calls"] is None
    assert "dsh-usage" in next(tmp_path.glob("*-full.log")).read_text()


@pytest.mark.parametrize("cache", [None, True, -1, 101, "5", 0, 100])
def test_cache_presence_and_independent_total(cache):
    raw = {"input_tokens": 100, "output_tokens": 9, "total_tokens": 109}
    if cache is not None:
        raw["cached_input_tokens"] = cache
    _, usage = cli_improver._codex_output(completed(**raw))
    obs = editor._cli_usage_observation("", codex_usage=usage)
    assert obs["total_tokens"] == 109
    if type(cache) is int and 0 <= cache <= 100:
        assert obs["cache_read_complete"]
        assert obs["lower_bounds"]["input"] == 100 - cache
        assert obs["lower_bounds"]["cache_read"] == cache
    else:
        assert not obs["cache_read_complete"]
        assert editor._canonical_split(obs) is None


@pytest.mark.parametrize("extra", [
    '{"type":"turn.failed"}',
    '{"type":"item.completed","item":{"type":"collab_tool_call","tool":"spawn_agent"}}',
    completed(input_tokens=30, cached_input_tokens=10, output_tokens=1),
    '{"type":"turn.completed","usage":',
])
def test_ambiguous_or_partial_exec_never_claims_complete_usage(extra):
    stdout = completed(input_tokens=30, cached_input_tokens=10, output_tokens=1) + "\n" + extra
    summary, usage = cli_improver._codex_output(stdout)
    assert not summary
    assert not editor._cli_usage_observation(stdout, codex_usage=usage)["canonical_complete"]


def test_failed_capture_preserves_only_a_lower_bound():
    _, usage = cli_improver._codex_output(completed(
        input_tokens=100, cached_input_tokens=80, output_tokens=12, total_tokens=112))
    obs = editor._cli_usage_observation("", capture_complete=False, codex_usage=usage)
    assert obs["reported_total_lower_bound"] == 112
    assert obs["total_tokens"] is None
    assert editor._canonical_split(obs) is None


def test_existing_json_flag_is_not_added_twice(tmp_path, monkeypatch):
    monkeypatch.setenv("HG_IMPROVER_ARGS", "--json")
    monkeypatch.setattr(cli_improver, "_improver_command", lambda req: ["codex"])
    assert cli_improver._cli_argv({}, tmp_path, "test").count("--json") == 1
