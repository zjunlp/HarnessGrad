"""Offline Pi transport controls; fake CLI events do not establish model readiness."""
import json
from pathlib import Path
import sys

import pytest

from methods import cli_improver, pi_improver
from harnessgrad.improvers import resolver


def declaration(path='/fake/pi'):
    return {'name': 'pi', 'kind': 'cli', 'argv_style': 'pi', 'path': path,
            'provider': 'harnessgrad', 'model': 'review-model',
            'base_url': 'https://example.invalid/v3', 'api_key_env': 'HG_METHOD_API_KEY',
            'wire': 'openai-completions'}


def events(*, model='review-model', reason='stop', settled=True):
    rows = [{'type': 'message_end', 'message': {'role': 'assistant',
             'provider': 'harnessgrad', 'model': model, 'stopReason': reason}}]
    if settled:
        rows.append({'type': 'agent_settled'})
    return '\n'.join(json.dumps(row) for row in rows)


def test_argv_pins_identity_and_excludes_ambient_resources():
    args = pi_improver.argv(['/fake/pi'], declaration(), '-literal task', effort='off')
    assert args[:7] == ['/fake/pi', '--mode', 'json', '--provider', 'harnessgrad', '--model', 'review-model']
    for flag in ('--no-session', '--offline', '--no-context-files', '--no-extensions',
                 '--no-skills', '--no-mcp'):
        assert flag in args
    assert args[-2:] == ['--', '-literal task']
    with pytest.raises(ValueError, match='identity overrides'):
        pi_improver.argv(['/fake/pi'], declaration(), 'task', extra=['--model', 'other'])


@pytest.mark.parametrize('patch', [
    {'api_key_env': 'HG_AGENT_API_KEY'}, {'api_key_env': 'literal-secret value'},
    {'base_url': 'https://user:password@example.invalid'}, {'base_url': 'https://example.invalid?key=x'},
    {'wire': 'responses'}, {'model': ''},
])
def test_incomplete_or_unsafe_declarations_are_rejected(patch):
    with pytest.raises(ValueError):
        pi_improver.identity({**declaration(), **patch})


def test_pi_home_contains_reference_and_no_inherited_configuration(tmp_path):
    env = {'HG_METHOD_API_KEY': 'synthetic-method-secret', 'HG_AGENT_API_KEY': 'synthetic-agent-secret',
           'PI_CODING_AGENT_DIR': '/operator/pi', 'CODEX_HOME': '/operator/codex', 'PATH': '/usr/bin'}
    cli_improver._restrict_env(env, declaration())
    home = pi_improver.seed_home(tmp_path, env, declaration())
    assert env['PI_CODING_AGENT_DIR'] == str(home)
    assert env['HG_METHOD_API_KEY'] == 'synthetic-method-secret'
    assert 'HG_AGENT_API_KEY' not in env and 'CODEX_HOME' not in env
    config = (home / 'models.json').read_text()
    assert 'synthetic-method-secret' not in config
    provider = json.loads(config)['providers']['harnessgrad']
    assert provider['apiKey'] == '$HG_METHOD_API_KEY'
    assert provider['baseUrl'] == 'https://example.invalid/v3'
    assert provider['models'] == [{'id': 'review-model'}]
    assert not (home / 'auth.json').exists()
    with pytest.raises(FileExistsError):
        pi_improver.seed_home(tmp_path, env, declaration())


def test_missing_credential_is_rejected_before_dispatch(tmp_path):
    with pytest.raises(ValueError, match='credential reference'):
        pi_improver.seed_home(tmp_path, {}, declaration())


def test_native_completion_checks_actual_model_and_terminal_events():
    assert pi_improver.completion_error(events(), declaration()) is None
    assert pi_improver.completion_error(events(model='wrong-model'), declaration())
    assert pi_improver.completion_error(events(reason='error'), declaration())
    assert pi_improver.completion_error(events(settled=False), declaration())
    assert pi_improver.completion_error(events(reason='length'), declaration())
    assert pi_improver.completion_error('ordinary text', declaration())


def test_pi_registry_never_binds_operator_codex_home(tmp_path, monkeypatch):
    launcher = tmp_path / 'fake-pi'
    launcher.write_text('#!/bin/sh\nprintf "1.6.0\\n"\n')
    launcher.chmod(0o755)
    monkeypatch.setattr(resolver, 'runtime_trees', lambda path: pytest.fail('read Codex home'))
    entry = {**declaration(str(launcher)), 'launcher': str(launcher), 'runtime': [str(tmp_path)]}
    resolved = resolver.resolve({'default': 'pi', 'improvers': {'pi': entry}})
    assert resolved['ok'] and resolved['version'] == '1.6.0'
    assert resolved['model'] == 'review-model'
    assert resolved['runtime'] == [str(tmp_path)]


@pytest.mark.parametrize('reason,expected_exit', [('stop', 0), ('error', 2)])
def test_real_local_subprocess_fake_pi_edits_candidate_and_reports_validity(tmp_path, monkeypatch,
                                                                           reason, expected_exit):
    parent = tmp_path / 'parent'
    parent.mkdir()
    (parent / 'harness.json').write_text('{}')
    (parent / 'agent.py').write_text('print("before")\n')
    launcher = tmp_path / 'fake-pi'
    launcher.write_text(f'''#!{sys.executable}
import json, os
from pathlib import Path
home = Path(os.environ['PI_CODING_AGENT_DIR'])
provider = json.loads((home / 'models.json').read_text())['providers']['harnessgrad']
assert provider['apiKey'] == '$HG_METHOD_API_KEY'
assert os.environ['HG_METHOD_API_KEY'] == 'synthetic-method-secret'
assert 'HG_AGENT_API_KEY' not in os.environ
Path('agent.py').write_text('print("after")\\n')
print({events(reason=reason)!r})
''')
    launcher.chmod(0o755)
    monkeypatch.setenv('HG_METHOD_API_KEY', 'synthetic-method-secret')
    monkeypatch.setenv('HG_AGENT_API_KEY', 'synthetic-agent-secret')
    monkeypatch.delenv('HG_IMPROVER', raising=False)
    monkeypatch.delenv('HG_IMPROVER_ARGS', raising=False)
    monkeypatch.delenv('HG_IMPROVER_EFFORT', raising=False)
    monkeypatch.setattr(cli_improver, '_stage_evidence', lambda *args, **kwargs: None)
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    result = cli_improver.propose({'workspace': str(workspace), 'candidate': str(tmp_path / 'candidate'),
        'improver': declaration(str(launcher))}, parent, prompt='Synthetic control: edit the harness')
    assert result['exit_code'] == expected_exit
    assert result['files'] == ['agent.py']
    assert result['transcript_archive']['complete']
    assert 'synthetic-method-secret' not in result['transcript']
    assert not (workspace / '.codex-home').exists()
    if expected_exit:
        assert result['reported']['process_exit_code'] == 0
        assert result['reported']['completion_error']


@pytest.mark.parametrize('reason,model,settled,process_exit,accepted', [
    ('stop', 'review-model', True, 0, True),
    ('stop', 'wrong-model', True, 0, False),
    ('error', 'review-model', True, 0, False),
    ('aborted', 'review-model', True, 0, False),
    ('stop', 'review-model', False, 0, False),
    ('stop', 'review-model', True, 7, False),
])
def test_editor_rejects_edits_from_failed_native_pi_turn(tmp_path, monkeypatch,
        reason, model, settled, process_exit, accepted):
    editor = cli_improver.editor
    parent = tmp_path / 'parent'
    parent.mkdir()
    (parent / 'harness.json').write_text('{}')
    (parent / 'agent.py').write_text('print("before")\n')
    launcher = tmp_path / 'fake-pi'
    launcher.write_text(f'''#!{sys.executable}
from pathlib import Path
Path('agent.py').write_text('print("after")\\n')
print({events(model=model, reason=reason, settled=settled)!r})
raise SystemExit({process_exit})
''')
    launcher.chmod(0o755)
    archive = tmp_path / 'method-archive'
    archive.mkdir()
    monkeypatch.setattr(editor, '_method_workspace', lambda: archive)
    monkeypatch.setattr(editor, '_TERMINAL_STOP', {})
    monkeypatch.setattr(editor, '_INVOCATION_TOKEN_LIMIT', None)
    monkeypatch.setenv('HG_METHOD_API_KEY', 'synthetic-method-secret')
    for name in ('HG_IMPROVER', 'HG_IMPROVER_ARGS', 'HG_IMPROVER_EFFORT'):
        monkeypatch.delenv(name, raising=False)
    if accepted:
        reply = editor._ask_cli('Synthetic control: edit the harness', parent, parent,
                                declaration(str(launcher)), evidence_channel=False)
        assert reply['files']
    else:
        with pytest.raises(editor.UnparseableReply, match='Pi improver turn failed'):
            editor._ask_cli('Synthetic control: edit the harness', parent, parent,
                            declaration(str(launcher)), evidence_channel=False)
        assert editor._LAST_IMPROVER['files_changed'] == 1
        assert editor._LAST_IMPROVER['exit_code'] != 0
        if process_exit == 0:
            assert editor._LAST_IMPROVER['process_exit_code'] == 0
            assert editor._LAST_IMPROVER['completion_error']
    assert (parent / 'agent.py').read_text() == 'print("before")\n'
    retained = list(archive.glob('*.log'))
    assert retained, 'full native evidence must survive both acceptance and rejection'
    assert any('message_end' in path.read_text() for path in retained)


def test_model_metadata_survives_resolution_identity_and_native_configuration(tmp_path, monkeypatch):
    from harnessgrad.provenance.identity import _improver_identity
    monkeypatch.setenv('HG_IMPROVER_EFFORT', 'off')
    options = {'reasoning': True, 'maxTokens': 32768,
        'compat': {'thinkingFormat': 'deepseek', 'maxTokensField': 'max_tokens',
                   'supportsReasoningEffort': True}}
    launcher = tmp_path / 'fake-pi'
    launcher.write_text('#!/bin/sh\nprintf "1.6.0\\n"\n')
    launcher.chmod(0o755)
    entry = {**declaration(str(launcher)), 'launcher': str(launcher), 'model_options': options}
    resolved = resolver.resolve({'default': 'pi', 'improvers': {'pi': entry}})
    identity = _improver_identity(resolved)
    assert identity['model_options'] == options
    assert identity['effort'] == 'off'
    home = pi_improver.seed_home(tmp_path, {'HG_METHOD_API_KEY': 'synthetic-method-secret'}, identity)
    model = json.loads((home/'models.json').read_text())['providers']['harnessgrad']['models'][0]
    assert model == {'id': 'review-model', **options}
    assert '--thinking' in pi_improver.argv(['/fake/pi'], identity, 'task', effort='low')


@pytest.mark.parametrize('options', [[], '', False, {'id':'other'}, {'apiKey':'literal'},
    {'maxTokens':True}, {'maxTokens':0}, {'reasoning':'yes'}, {'samplingParams':{}},
    {'compat':{'baseUrl':'https://other.invalid'}}, {'compat':{'thinkingFormat':'unrecognized'}},
    {'thinkingLevelMap':{'low':'unsafe value'}}, {'contextWindow':-1}])
def test_model_metadata_rejects_identity_and_unvalidated_options(options):
    with pytest.raises(ValueError):
        pi_improver.model_options({**declaration(), 'model_options':options})


def test_formal_driver_accepts_off_and_records_its_environment_override():
    from harnessgrad.entrypoints.run_parser import build_parser
    from harnessgrad.orchestration.improver_readiness import ImproverRequest
    args = build_parser().parse_args(['--improver', 'pi', '--improver-effort', 'off'])
    assert args.improver_effort == 'off'
    request = ImproverRequest(args.improver, args.improver_model, args.improver_effort)
    assert request.environment_patch()['HG_IMPROVER_EFFORT'] == 'off'


def test_invalid_model_metadata_never_reaches_public_identity(tmp_path):
    from harnessgrad.provenance.identity import _improver_identity
    marker = 'SYNTHETIC_UNTRUSTED_CREDENTIAL'
    entry = {**declaration(), 'launcher':'/does/not/matter', 'model_options':{'apiKey':marker}}
    result = resolver.resolve({'default':'pi','improvers':{'pi':entry}})
    assert not result['ok']
    assert marker not in json.dumps(result)
    assert 'model_options' not in _improver_identity(result)
