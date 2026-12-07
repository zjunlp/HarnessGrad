"""The Codex adapter translates `codex exec --json` into the contract's records.

Codex's stream is its own: `item.completed` carries `item.type` of `command_execution`
(`command`, `aggregated_output`, `exit_code`), `agent_message` (`text`) or `file_change`;
`turn.completed` closes a model turn and carries `usage`. The platform's one extractor counts
`reply` and `command`, so before this translation a Codex run that issued forty commands was
reported to the method as `0 steps, 0 commands` -- the motivating measurement in
`tests/quality/test_trace_contract.py`.

Two properties are pinned here because they are easy to get wrong and invisible when wrong:
**one record carries one fact** (a record with both `reply` and `command` is counted as a
turn *and* an action), and the raw event survives beside the translation, so a field the
contract does not name is still readable.
"""
from __future__ import annotations

import importlib.util
import json
import shlex
import shutil
import sys
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from eval.observe.tracing import loop_facts                                   # noqa: E402
from tools.configure_codex_harness import configure                           # noqa: E402

HARNESS = ROOT / "base_harness" / "codex"


@pytest.fixture(scope="module")
def codex():
    spec = importlib.util.spec_from_file_location("_codex_agent", HARNESS / "agent.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _feed(codex, events) -> tuple[list[dict], dict]:
    rows: list[dict] = []
    collector = codex.CodexTrace(rows.append)
    collector.feed("\n".join(event if isinstance(event, str) else json.dumps(event)
                             for event in events))
    facts = loop_facts("\n".join(json.dumps(row) for row in rows))
    return rows, facts


def test_a_command_becomes_a_command_and_an_observation(codex):
    rows, facts = _feed(codex, [
        {"type": "item.completed", "item": {"type": "agent_message", "text": "looking"}},
        {"type": "item.completed", "item": {"type": "command_execution", "command": "ls -a",
                                            "aggregated_output": "a b", "exit_code": 0}},
        {"type": "item.completed", "item": {"type": "command_execution", "command": "cat x",
                                            "aggregated_output": "no such file",
                                            "exit_code": 1}},
        {"type": "turn.completed", "usage": {"input_tokens": 100, "output_tokens": 10}},
    ])
    actions = [row for row in rows if "command" in row]
    assert [row["command"] for row in actions] == ["ls -a", "cat x"]
    assert actions[0]["observation"] == {"kind": "shell", "returncode": 0,
                                         "output_chars": 3, "truncated": False}
    assert actions[1]["observation"]["returncode"] == 1
    assert (facts["commands"], facts["observations"]) == (2, 2)
    assert facts["return_codes"] == {"0": 1, "1": 1}


def test_a_turn_is_one_record_and_actions_are_not_turns(codex):
    """A record carrying both `reply` and `command` is counted twice; the first shape of this
    adapter did exactly that and reported `model_calls: 4` for one turn with three commands."""
    rows, facts = _feed(codex, [
        {"type": "item.completed", "item": {"type": "agent_message", "text": "a"}},
        {"type": "item.completed", "item": {"type": "command_execution", "command": "ls",
                                            "aggregated_output": "", "exit_code": 0}},
        {"type": "item.completed", "item": {"type": "command_execution", "command": "pwd",
                                            "aggregated_output": "/", "exit_code": 0}},
        {"type": "turn.completed", "usage": {"input_tokens": 1, "output_tokens": 1}},
    ])
    assert facts["model_calls"] == 1, rows
    assert facts["commands"] == 2
    assert not [row for row in rows if "reply" in row and "command" in row]
    usage = [row["usage"] for row in rows if "usage" in row][-1]
    assert usage["calls"] == 1


def test_a_patch_is_named_for_what_it_is(codex):
    """`file_change` is Codex's own apply-patch tool, not a shell line: naming it as a
    command it never ran would make the trace read as if a shell had executed something."""
    rows, facts = _feed(codex, [
        {"type": "item.completed", "item": {"type": "file_change",
                                            "changes": [{"path": "a.txt", "kind": "add"}],
                                            "status": "completed"}},
    ])
    action = next(row for row in rows if "command" in row)
    assert action["command"] == codex.PATCH_ACTION
    assert action["observation"]["kind"] == "filesystem"
    assert action["observation"]["returncode"] is None
    assert facts["commands"] == 1


def test_the_raw_event_survives_beside_the_translation(codex):
    event = {"type": "item.completed",
             "item": {"type": "command_execution", "command": "ls", "exit_code": 0,
                      "duration_ms": 12, "process_id": 42}}
    rows, _ = _feed(codex, [event])
    assert {"codex_event": event} in rows, "a field the contract does not name is still there"


def test_subagent_usage_is_not_misreported_as_parent_total(codex):
    rows, facts = _feed(codex, [
        {"type": "item.started", "item": {"type": "collab_tool_call", "tool": "spawn_agent"}},
        {"type": "item.completed", "item": {"type": "collab_tool_call", "tool": "spawn_agent",
                                                  "receiver_thread_ids": ["child"]}},
        {"type": "item.completed", "item": {"type": "agent_message", "text": "done"}},
        {"type": "turn.completed", "usage": {"input_tokens": 100, "output_tokens": 10}},
    ])
    usage = [row['usage'] for row in rows if 'usage' in row][-1]
    assert usage['input_tokens'] is None and usage['output_tokens'] is None
    assert usage['parent_thread']['input_tokens'] == 100
    assert usage['scope'] == 'subagent_usage_incomplete'
    assert usage['calls'] == facts['model_calls'] == 1


def test_a_malformed_line_is_kept_and_does_not_stop_the_stream(codex):
    rows, facts = _feed(codex, [
        "not json at all",
        {"type": "item.completed", "item": {"type": "command_execution", "command": "ls",
                                            "aggregated_output": "", "exit_code": 0}},
    ])
    assert rows[0] == {"codex_event_raw": "not json at all"}
    assert facts["commands"] == 1


def test_the_manifest_still_conforms(codex):
    spec = importlib.util.spec_from_file_location(
        "_validate_harness", ROOT / "tools" / "validate_harness.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module.validate(HARNESS, smoke=False) == []


# --------------------------------------------------- who owns `answer.txt` ---
#
# The adapter used to hand Codex `-o <workdir>/answer.txt`, after deleting that file, so
# Codex's final message *became* the answer whether or not the task asked for a file. A
# dataset's goal is what asks for an answer (gsm8k's own goal names `answer.txt`), and the
# model narrates before answering, so the two cases have to be told apart rather than
# merged. These two tests pin the precedence with a stand-in CLI, because the real binary
# cannot be a unit test's dependency.

FAKE_CODEX = '''\
import json, os, sys, tomllib
from pathlib import Path
argv = sys.argv[1:]
if argv == ['--version']:
    print('codex-cli answer-fixture')
    raise SystemExit(0)
home = Path(os.environ['CODEX_HOME'])
expected_plugins = json.loads(os.environ.get('HG_AGENT_EXPECT_PLUGINS', '{}'))
activity_path = home / 'fixture-plugin-activity.json'
activity = (json.loads(activity_path.read_text()) if activity_path.exists()
            else {'marketplaces': [], 'plugins': []})
if argv[:1] == ['plugin']:
    assert expected_plugins
    assert argv[-1] == '--json'
    settings = tomllib.loads((home / 'config.toml').read_text())
    if argv[:3] == ['plugin', 'marketplace', 'add']:
        market_root = Path(argv[3])
        marketplace = json.loads((market_root / '.agents/plugins/marketplace.json').read_text())
        market = marketplace['name']
        assert market_root == home / 'plugins/.harnessgrad-marketplaces' / market
        configured_market = settings['marketplaces'][market]
        assert configured_market['source_type'] == 'local'
        assert configured_market['source'] == str(market_root)
        assert market not in activity['marketplaces']
        activity['marketplaces'].append(market)
    else:
        assert argv[:2] == ['plugin', 'add']
        plugin_id = argv[2]
        name, market = plugin_id.split('@')
        assert market in activity['marketplaces']
        assert plugin_id not in activity['plugins']
        market_root = Path(settings['marketplaces'][market]['source'])
        marketplace = json.loads((market_root / '.agents/plugins/marketplace.json').read_text())
        entry, = [entry for entry in marketplace['plugins'] if entry['name'] == name]
        assert entry['source']['source'] == 'local'
        package = market_root / entry['source']['path']
        assert package == market_root / 'packages' / name
        manifest = json.loads((package / '.codex-plugin/plugin.json').read_text())
        assert manifest['name'] == name
        skill = package / 'skills' / name / 'SKILL.md'
        assert expected_plugins[plugin_id] in skill.read_text()
        assert not (home / 'skills' / name).exists()
        activity['plugins'].append(plugin_id)
    activity_path.write_text(json.dumps(activity))
    print(json.dumps({'fixture_operation': argv[:2]}))
    raise SystemExit(0)
assert argv[0] == 'exec'
settings = tomllib.loads((home / 'config.toml').read_text())
model_fields = {'model_context_window', 'model_auto_compact_token_limit', 'model_reasoning_effort'}
overrides = {key: settings[key] for key in model_fields & settings.keys()}
assert overrides == json.loads(os.environ.get('HG_TEST_CODEX_MODEL_OVERRIDES', '{}'))
assert set(activity['plugins']) == expected_plugins.keys()
assert set(activity['marketplaces']) == {key.split('@')[1] for key in expected_plugins}
if os.environ.get('HG_AGENT_EXPECT_CODEX_ISOLATION'):
    assert not any(key.startswith(('OPENAI_', 'CODEX_', 'HG_METHOD_', 'HG_CUSTOMIZATION_', 'HG_ENV_', 'HG_JUDGE_'))
                   and key != 'CODEX_HOME' for key in os.environ)
    assert os.environ['HG_AGENT_API_KEY'] == 'task-fixture-key'
    assert os.environ['CODEX_HOME'] != os.environ['HG_AGENT_PERSONAL_HOME_FIXTURE']
if os.environ.get('HG_AGENT_EXPECT_PLUGIN_MCP'):
    server = settings['mcp_servers']['local_fixture']
    assert server['required'] and server['command'] == 'python3'
    assert Path(server['args'][0]).read_text() == '# Local fixture\\n'
target = argv[argv.index("-o") + 1] if "-o" in argv else None
sys.stdin.read()
if os.environ.get("FAKE_WRITES_ANSWER"):
    open("answer.txt", "w").write("42")
if "FAKE_ANSWER_CONTENT" in os.environ:
    Path("answer.txt").write_text(os.environ["FAKE_ANSWER_CONTENT"])
if os.environ.get("FAKE_UNREADABLE_FINAL"):
    Path(target).mkdir()
elif target and not os.environ.get("FAKE_NO_FINAL"):
    open(target, "w").write("The user wants 17*23.\\n\\n\\n391")
if os.environ.get("FAKE_EXEC_FAILED"):
    print(json.dumps({"type": "turn.failed", "error": {"message": "fixture service failure"}}))
    raise SystemExit(int(os.environ["FAKE_EXEC_FAILED"]))
print(json.dumps({"type": "item.completed",
                  "item": {"id": "i0", "type": "agent_message", "text": "done"}}))
print(json.dumps({"type": "turn.completed",
                  "usage": {"input_tokens": 10, "output_tokens": 2}}))
'''


def _invoke_fake(codex, tmp_path, monkeypatch, *, writes_answer=False, skill_library=None, mcp=False,
                 initial_answer=None):
    if shutil.which("bwrap") is None:
        pytest.skip("preparing Codex requires bubblewrap")
    with tempfile.TemporaryDirectory(prefix="hg-codex-answer-", dir="/var/tmp") as directory:
        fake = Path(directory) / "fake-codex.py"
        fake.write_text(FAKE_CODEX)
        harness = tmp_path / "candidate"
        if skill_library is not None or mcp:
            from harnessgrad.plugins import library as plugin_library
            from harnessgrad.plugins.assembly import assemble
            refs = []
            library = skill_library if skill_library is not None else tmp_path / 'library'
            if skill_library is not None:
                refs.append('unit-check@1.0.0')
                expected = {'unit-check@local': 'normalize quantities'}
                for publisher, name in (('k-dense', 'prepare-readings'), ('k-dense', 'compare-readings'),
                                        ('another-publisher', 'compare-readings')):
                    source = tmp_path / publisher / name
                    source.mkdir(parents=True)
                    body = f'Fixture instructions for {publisher}/{name}.'
                    (source / 'SKILL.md').write_text(
                        f'---\nname: {name}\ndescription: A synthetic Skill.\n---\n\n{body}\n')
                    package = plugin_library.import_package(source, library, publisher=publisher)
                    refs.append(package.receipt()['ref'])
                    expected[f'{name}@{publisher}'] = body
                monkeypatch.setenv('HG_AGENT_EXPECT_PLUGINS', json.dumps(expected))
            if mcp:
                source = tmp_path / 'package'
                source.mkdir()
                (source / 'fixture.py').write_text('# Local fixture\n')
                (source / 'plugin.json').write_text(json.dumps({
                    'schema': 'harnessgrad.plugin.v1', 'name': 'mcp-fixture',
                    'components': [{'kind': 'mcp', 'name': 'local_fixture', 'path': 'fixture.py',
                                    'config': {'command': 'python3'}}],
                }))
                refs.append(plugin_library.import_package(source, library).receipt()['ref'])
                monkeypatch.setenv('HG_AGENT_EXPECT_PLUGIN_MCP', '1')
            assemble(HARNESS, harness, refs, library=library)
        else:
            shutil.copytree(HARNESS, harness)
        raw = shlex.join([sys.executable, str(fake)])
        configure(harness, command=raw, env={"PATH": "/usr/bin:/bin"})
        monkeypatch.setattr(codex, "__file__", str(harness / "agent.py"))
        monkeypatch.setenv("HG_AGENT_CODEX_COMMAND", raw)
        monkeypatch.setenv("HG_AGENT_MODEL", "fake-model")
        monkeypatch.delenv("HG_AGENT_BASE_URL", raising=False)
        if writes_answer:
            monkeypatch.setenv("FAKE_WRITES_ANSWER", "1")
        work = tmp_path / "work"
        work.mkdir()
        answer = work / "answer.txt"
        if initial_answer is not None:
            answer.write_text(initial_answer)
        status = codex.run({"goal": "write the answer"}, work)
        rows = [json.loads(line) for line in (work / "trace.jsonl").read_text().splitlines()]
        identity = rows[0]["harness_identity"]
        assert identity["harness"] == "codex" and identity["agent_backend"] == "openai"
        return status, rows, answer


def _run_with_fake(codex, tmp_path, monkeypatch, **options):
    status, rows, answer = _invoke_fake(codex, tmp_path, monkeypatch, **options)
    assert status == 0
    return next(row for row in rows if row.get("submitted")), answer.read_text()


def test_model_overrides_only_include_explicit_values(codex, tmp_path, monkeypatch):
    overrides = {"model_context_window": 65536, "model_reasoning_effort": "high"}
    monkeypatch.setattr(codex, "MODEL_OVERRIDES", {**codex.MODEL_OVERRIDES, **overrides})
    monkeypatch.setenv("HG_TEST_CODEX_MODEL_OVERRIDES", json.dumps(overrides))
    submitted, _ = _run_with_fake(codex, tmp_path, monkeypatch)
    assert submitted["submitted"]


def test_a_task_written_answer_txt_is_kept_and_wins(codex, tmp_path, monkeypatch):
    submitted, on_disk = _run_with_fake(codex, tmp_path, monkeypatch, writes_answer=True)
    assert submitted["answer_source"] == "artifact"
    assert submitted["answer"] == "42"
    assert on_disk == "42", "the task's own deliverable is not overwritten by the CLI"


def test_installed_skills_load_from_private_codex_marketplaces(codex, tmp_path, monkeypatch, unit_check_library):
    submitted, _ = _run_with_fake(codex, tmp_path, monkeypatch, writes_answer=False,
                                  skill_library=unit_check_library)
    assert submitted['submitted'] is True


def test_installed_mcp_is_registered_in_the_private_codex_config(codex, tmp_path, monkeypatch):
    submitted, _ = _run_with_fake(codex, tmp_path, monkeypatch, writes_answer=False, mcp=True)
    assert submitted['submitted'] is True


def test_the_final_message_is_the_fallback_when_the_task_wrote_nothing(
        codex, tmp_path, monkeypatch):
    submitted, on_disk = _run_with_fake(codex, tmp_path, monkeypatch, writes_answer=False)
    assert submitted["answer_source"] == "final_message"
    assert submitted["answer"].endswith("391")
    assert on_disk == submitted["answer"]


@pytest.mark.parametrize("content", [None, " \n\N{NO-BREAK SPACE}"], ids=["missing", "blank"])
def test_successful_codex_exit_records_an_unsubmitted_text_answer(codex, tmp_path, monkeypatch, content):
    monkeypatch.setenv("FAKE_NO_FINAL", "1")
    if content is not None:
        monkeypatch.setenv("FAKE_ANSWER_CONTENT", content)
    status, rows, answer = _invoke_fake(codex, tmp_path, monkeypatch)

    assert status == 0
    assert rows[-1] == {"submitted": False, "submission_status": "missing"}
    if content is None:
        assert not answer.exists()
    else:
        assert answer.read_text() == content


def test_a_blank_answer_file_still_allows_the_final_message(codex, tmp_path, monkeypatch):
    monkeypatch.setenv("FAKE_ANSWER_CONTENT", "\N{NO-BREAK SPACE}")
    submitted, on_disk = _run_with_fake(codex, tmp_path, monkeypatch)

    assert submitted["answer_source"] == "final_message"
    assert on_disk == submitted["answer"]


@pytest.mark.parametrize("exit_status", [0, 2])
def test_a_native_failure_is_not_a_missing_submission(codex, tmp_path, monkeypatch, exit_status):
    monkeypatch.setenv("FAKE_NO_FINAL", "1")
    monkeypatch.setenv("FAKE_EXEC_FAILED", str(exit_status))
    status, rows, _ = _invoke_fake(codex, tmp_path, monkeypatch)

    assert status == (exit_status or 1)
    assert "error" in rows[-1]
    assert "submission_status" not in rows[-1]


def test_an_unreadable_final_message_is_an_execution_failure(codex, tmp_path, monkeypatch):
    monkeypatch.setenv("FAKE_UNREADABLE_FINAL", "1")
    status, rows, _ = _invoke_fake(codex, tmp_path, monkeypatch)

    assert status == 1
    assert rows[-1]["error"] == "last-message.txt must be a regular file with one link"


def test_an_untouched_answer_file_is_kept_when_the_final_message_is_missing(codex, tmp_path, monkeypatch):
    monkeypatch.setenv("FAKE_NO_FINAL", "1")
    status, rows, answer = _invoke_fake(codex, tmp_path, monkeypatch, initial_answer="Original input")

    assert status == 1
    assert "left the original answer file unchanged" in rows[-1]["error"]
    assert answer.read_text() == "Original input"


def test_personal_codex_settings_and_other_role_credentials_are_not_inherited(codex, tmp_path, monkeypatch):
    for key in ('OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_PROFILE', 'HG_METHOD_API_KEY',
                'HG_ENV_API_KEY', 'HG_JUDGE_API_KEY', 'HG_CUSTOMIZATION_API_KEY',
                'HG_CUSTOMIZATION_BASE_URL'):
        monkeypatch.setenv(key, 'synthetic-personal-value')
    personal_home = str(tmp_path / 'personal-codex')
    monkeypatch.setenv('CODEX_HOME', personal_home)
    monkeypatch.setenv('HG_AGENT_PERSONAL_HOME_FIXTURE', personal_home)
    monkeypatch.setenv('HG_AGENT_API_KEY', 'task-fixture-key')
    monkeypatch.setenv('HG_AGENT_EXPECT_CODEX_ISOLATION', '1')
    submitted, _ = _run_with_fake(codex, tmp_path, monkeypatch, writes_answer=False)
    assert submitted['submitted'] is True
