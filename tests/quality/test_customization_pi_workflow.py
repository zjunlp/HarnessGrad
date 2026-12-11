"""Offline controller regression with deterministic Pi, actual MCP and scoring."""
from contextlib import contextmanager
from http.client import HTTPConnection
import json
import os
import shutil
import socket
import subprocess

import pytest

from harnessgrad.customization.workflow import public_summary
from harnessgrad.customization.workflow.agents.roles import INSTRUCTIONS
from harnessgrad.customization.workflow.contracts import SCHEMA, TERMINAL_STAGES, configuration
from harnessgrad.customization.workflow.runs import Workflow, jobs
from harnessgrad.customization.workflow.store import atomic
from harnessgrad.entrypoints.domain_customization import main
from test_domain_customization import fixture_config


class _UnixConnection(HTTPConnection):
    def __init__(self, endpoint):
        super().__init__('localhost', timeout=30)
        self.endpoint = endpoint

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(os.fspath(self.endpoint))


class _ScriptedPi:
    """Use the same role-scoped MCP transport that an actual Pi session sees."""

    def __init__(self, workspace, *, endpoint, token, system_prompt, readonly, **_):
        self.workspace = workspace
        self.readonly = readonly
        self.inputs = readonly['/inputs']
        self.endpoint = endpoint
        self.token = token
        self.role, = [name for name, role in INSTRUCTIONS.items() if system_prompt.endswith(role)]
        self.calls = 0
        self.acted = False

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return None

    def prompt(self, message):
        self.assignment = json.loads(message.split('\n', 1)[1]) if not self.acted else None

    def wait(self, cancelled):
        if cancelled():
            return None
        if not self.acted:
            self.acted = True
            getattr(self, '_' + self.role)()
        return {'type': 'agent_settled'}

    def _rpc(self, method, params=None):
        self.calls += 1
        connection = _UnixConnection(self.endpoint)
        try:
            connection.request('POST', '/mcp', json.dumps({
                'jsonrpc': '2.0', 'id': self.calls, 'method': method, 'params': params or {},
            }), {'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'})
            response = connection.getresponse()
            payload = json.loads(response.read())
            assert response.status == 200 and 'error' not in payload, payload
            return payload['result']
        finally:
            connection.close()

    def _tool(self, name, /, **arguments):
        reply = self._rpc('tools/call', {'name': name, 'arguments': arguments})
        content = reply['content'][0]['text']
        assert not reply['isError'], f'{self.role}/{name}: {content}'
        return json.loads(content)

    def _await(self, job):
        outcome, = self._tool('wait_jobs', ids=[job['id']])['jobs']
        assert outcome['status'] == 'completed', outcome
        return outcome['result']

    def _main(self):
        task = 'Build independently graded label cases.'
        requested = self._tool('run_build', task=task, idempotency_key='initial')
        duplicate = self._tool('run_build', task=task, idempotency_key='initial')
        assert duplicate['id'] == requested['id']
        drafts = self._await(requested)['cases']
        assert self._tool('run_build', task=task, idempotency_key='initial')['id'] == requested['id']
        ids = [draft['id'] for draft in drafts]
        verified = self._await(self._tool('run_verify', ids=ids))
        assert not verified['unreviewed'], verified
        published = self._tool('publish_cases', ids=ids)
        assert published['counts'] == {'train': 1, 'validation': 5}
        assert self._await(self._tool('run_training'))['score'] == 0
        assert self._await(self._tool('run_validation'))['score'] == 0
        improve = 'Correct the label fixture by installing a plugin.'
        first = self._tool('run_improve', task=improve)
        (assembled,) = self._await(first)['jobs']
        rejected = self._await(self._tool('compare_candidate', candidate_id=assembled['result']['candidate_id']))
        assert rejected['adopted'] is False and rejected['candidate']['score'] == 0
        second = self._tool('run_improve', task=improve)
        assert second['id'] != first['id']
        improved = self._await(second)
        (assembled,) = improved['jobs']
        assert assembled['status'] == 'completed', assembled
        candidate = assembled['result']['candidate_id']
        compared = self._await(self._tool('compare_candidate', candidate_id=candidate))
        assert compared['adopted'] is True and compared['candidate']['score'] == 1
        intent = {'reason': 'The plugin addressed every authored case on the validation partition.', 'unresolved': []}
        finish = self._tool('request_finish', **intent)
        assert self._await(finish['review'])['verdict'] == 'approve'
        assert self._tool('request_finish', **intent)['frozen']

    def _build(self):
        assert 'guide' in self.assignment['sources']
        assert self._tool('read_source', source_id='guide', locator='content')['text'] == 'Reference labels.'
        for index in range(6):
            path = f'case-{index}.json'
            atomic(self.workspace / path, {
                'id': f'case-{index}', 'family': f'family-{index}', 'category': 'labels',
                'sources': [], 'evidence': 'The correct value is given in the question.',
                'turns': [{'prompt': f'For label record {index}, return only its stated value: yes.',
                           'scoring': {'kind': 'exact', 'answers': ['yes'], 'case_sensitive': True}}],
            })
            assert self._tool('submit_case', path=path, purpose='train' if index == 0 else 'validation')['id']

    def _verify(self):
        path = self.inputs / 'review_cases.json'
        rows = json.loads(path.read_text())['cases']
        example = rows[0]['id']
        assert self._await(self._tool('run_independent_trial', case_id=example)) == 'yes'
        for row in rows:
            case_id = row['id']
            filename = f'review-{case_id}.json'
            atomic(self.workspace / filename, {
                'verdict': 'pass', 'issue': 'none', 'subject': 'scorer',
                'reason': 'The question supplies the expected value and requires exact output.',
                'scorer_tests': {'0': [{'answer': 'yes', 'score': 1}, {'answer': 'no', 'score': 0}]},
            })
            assert self._await(self._tool('submit_review', case_id=case_id, path=filename))['state'] == 'approved'

    def _solve(self):
        row = json.loads((self.inputs / 'case.json').read_text())
        assert row['id'] == 'case-0'
        assert 'scoring' not in json.dumps(row)
        assert self._tool('submit_solution', answer='yes')['submitted']

    def _improve(self):
        feedback = json.loads((self.inputs / 'training.json').read_text())
        assert [row['question']['id'] for row in feedback] == ['case-0']
        assert feedback[0]['trials'][0]['score'] == 0
        feedback = self.assignment['last_candidate_feedback']
        name = 'label' if feedback else 'irrelevant'
        if feedback:
            assert feedback['comparison']['adopted'] is False
        plugin = self.workspace / name
        plugin.mkdir()
        (plugin / 'SKILL.md').write_text(f'---\nname: {name}\ndescription: Answer label cases.\n---\n\nUse yes.\n')
        draft = self._tool('save_plugin', directory=name, name=name)
        assert self._tool('save_plugin', directory=name, name=name) == draft
        self._tool('submit_candidate', hypothesis='Use the label read from the fixture.', install=[draft['ref']])

    def _finish(self):
        assert self.assignment['validation']['score'] == 1
        assert self.assignment['user_goal'] == 'Read and return the label from each fixture case.'
        assert self.assignment['protocol']['network'] == 'none'
        assert self.assignment['data_counts'] == {'train': 1, 'validation': 5}
        assert self.assignment['source_summary'][0]['id'] == 'guide'
        assert [item['adopted'] for item in self.assignment['history']] == [False, True]
        assert self.assignment['last_candidate_feedback']['attempt'] == 2
        assert '/candidate' in self.readonly
        assert 'per_task' not in json.dumps(self.assignment)
        assert 'scorer_tests' not in json.dumps(self.assignment)
        assert self._tool('submit_finish_review', verdict='approve', basis='scope_complete',
                          reason='The measured effect covers the stated scope.')['submitted']


def test_native_search_is_enabled_only_for_research_roles(tmp_path, monkeypatch):
    flow = Workflow(tmp_path / 'run', env={
        'HG_CUSTOMIZATION_MODEL': 'gpt-6-luna',
        'HG_CUSTOMIZATION_BASE_URL': 'https://api.openai.com/v1',
        'HG_CUSTOMIZATION_API_KEY': 'offline-model-key',
        'HG_CUSTOMIZATION_SEARCH_PROVIDER': 'native',
    })
    state = {'pi': {'api': 'openai-responses'}, 'stage': 'frozen',
             'config': {'execution': {'request_timeout_s': 40}}}
    monkeypatch.setattr(flow.store, 'read', lambda: state)
    monkeypatch.setattr(flow, 'check_runtime', lambda env: tmp_path / 'fake-pi')
    monkeypatch.setattr(flow.jobs.ops, 'inputs', lambda *_: ({}, '', {}))
    monkeypatch.setattr(flow.jobs.ops, 'agent_result', lambda _, role: role)
    monkeypatch.setattr(flow.jobs, '_start_turn', lambda *_, **__: set())
    monkeypatch.setattr(flow.jobs, '_acknowledge_turn', lambda *_: None)
    gateways = []
    original_gateway = jobs.SessionGateway

    @contextmanager
    def gateway(path, methods, route, **options):
        gateways.append((methods, route, options))
        with original_gateway(path, methods, route, **options) as opened:
            yield opened

    @contextmanager
    def session(*_, **__):
        class QuietPi:
            def wait(self, cancelled):
                return True
        yield QuietPi()

    monkeypatch.setattr(jobs, 'SessionGateway', gateway)
    monkeypatch.setattr(jobs, 'PiSession', session)
    for role in INSTRUCTIONS:
        assert flow.jobs.agent({'id': role, 'session': role}, role) == role
        methods, route, options = gateways[-1]
        expected = role in ('build', 'improve')
        assert bool(route.native_search) is expected
        assert bool(options['on_native_search']) is expected
        assert ('fetch_source' in methods) is expected
        assert ('read_native_search' in methods) is expected
        assert 'search_web' not in methods


def test_public_summary_projects_current_pi_stages_and_plan_revision():
    stages = {'plan'} | TERMINAL_STAGES | set(jobs.STAGE.values())
    for stage in stages:
        summary = public_summary.build({'runner': 'pi', 'stage': stage})
        assert summary['runner'] == 'pi'
        assert summary['stage'] == stage
        assert summary['insights']['plan_revision'] is None
    assert public_summary.STAGES == stages
    assert 'runner' not in public_summary.build({})

    job_id = 'a' * 32
    summary = public_summary.build({
        'runner': 'pi', 'stage': 'check_scorers', 'awaiting': 'check_scorers',
        'case_plans': [{'revision': 1}, {'revision': 2, 'reason': 'Private planning note.'}],
        'pending': {'id': job_id, 'kind': 'review'},
        'data_plan': {'counts': {'train': 2, 'validation': 2}}, 'failed_operation': {'stage': 'build'},
    })
    assert summary['pending'] == job_id
    assert summary['job_operation'] == 'check_scorers'
    assert summary['insights']['plan_revision'] == 2
    assert 'data_plan' not in summary
    assert 'failed_operation' not in summary
    assert 'Private planning note.' not in json.dumps(summary)


@pytest.mark.parametrize('imports', [[], [{'path': 'fixture.json'}]])
def test_pi_configuration_rejects_removed_import_fields(tmp_path, imports):
    config = fixture_config(tmp_path)
    config['data']['imports'] = imports
    with pytest.raises(ValueError, match='invalid development data configuration'):
        configuration(config, base=tmp_path)


def test_pi_entry_points_reject_earlier_run_without_changes(tmp_path, capsys):
    flow = Workflow(tmp_path / 'run', env={})
    state = flow.root / 'state.json'
    old = {'stage': 'frozen', 'data_plan': {'counts': {'train': 3, 'validation': 2}}}
    atomic(state, old)

    for command in (flow.status, flow.resume, flow.step):
        with pytest.raises(ValueError, match='Start a new Pi run'):
            command()
    for command in ('status', 'pause', 'resume'):
        assert main([command, '--run-dir', str(flow.root)], env={}) == 1
        assert 'Start a new Pi run' in capsys.readouterr().err

    assert flow.store.read() == old
    assert not flow.store.pause_requested()


def test_pi_workflow_registers_comparison_and_delivers_once(tmp_path, monkeypatch):
    bwrap = shutil.which('bwrap')
    if bwrap is None:
        pytest.skip('Bubblewrap is unavailable for the synthetic answer Harness')
    if subprocess.run([bwrap, '--unshare-all', '--ro-bind', '/', '/', '--', '/bin/true'],
                      capture_output=True, check=False).returncode:
        pytest.skip('Bubblewrap namespaces are unavailable for the synthetic answer Harness')
    monkeypatch.setattr(jobs, 'PiSession', _ScriptedPi)
    pi = tmp_path / 'pi'
    pi.write_text('#!/bin/sh\nprintf "fixture-pi-version\\n"\n')
    pi.chmod(0o700)
    base = tmp_path / 'base'
    atomic(base / 'harness.json', {
        'name': 'fixture', 'version': '1', 'entrypoint': 'agent.py', 'env_kinds': ['files'],
        'plugin_capabilities': {'skill': {'format': 'agent-skills', 'directory': 'skills'}},
    })
    (base / 'agent.py').write_text("""import argparse
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument('--task')
parser.add_argument('--workdir')
args = parser.parse_args()
skill = Path(__file__).parent / 'skills' / 'label' / 'SKILL.md'
(Path(args.workdir) / 'answer.txt').write_text('yes' if skill.is_file() else 'no')
""")
    config = configuration({
        'schema': SCHEMA, 'goal': 'Read and return the label from each fixture case.',
        'sources': [{'id': 'guide', 'text': 'Reference labels.'}],
        'harness': str(base), 'plugins': {'library': str(tmp_path / 'library')},
        'protocol': {'network': 'none', 'external_knowledge': False,
                     'aggregation': 'mean_task_score', 'turn_aggregation': 'mean'},
        'execution': {'trials': 1, 'request_timeout_s': 10, 'actor_timeout_s': 15, 'verify_timeout_s': 10},
        'acceptance': {'alpha': 0.05, 'min_gain': 0, 'hard_floors': {}}, 'data': {},
    }, base=tmp_path)
    env = {'HOME': os.environ['HOME'], 'PATH': os.environ['PATH'], 'HG_AGENT_BACKEND': 'mock',
           'HG_PLUGIN_CATALOG_OFFLINE': '1', 'HG_CUSTOMIZATION_PI_BIN': str(pi),
           'HG_CUSTOMIZATION_MODEL': 'fixture-model', 'HG_CUSTOMIZATION_BASE_URL': 'http://127.0.0.1:1/v1'}
    workflow = Workflow(tmp_path / 'run', env=env)
    workflow.initialize(config)
    assert workflow.step() == 'frozen', workflow.store.read()
    state = workflow.store.read()
    assert state['validation_summary']['score'] == 1
    assert [row['adopted'] for row in state['history']] == [False, True]
    assert len({job['session'] for job in state['work'].values() if job['kind'] == 'improve'}) == 2
    assert sum(job['kind'] == 'build' for job in state['work'].values()) == 1
    assert len(list((workflow.root / 'observations').glob('*.json'))) == 16
    assert (workflow.root / 'delivery' / 'plugin-bundle.json').is_file()
