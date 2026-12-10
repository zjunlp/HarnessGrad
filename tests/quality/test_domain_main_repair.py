"""Invalid control objects may be repaired only within their original role deadline."""
from copy import deepcopy
import json
from types import SimpleNamespace

import pytest

from harnessgrad.customization.workflow import agents, data, worker
from harnessgrad.customization.workflow.contracts import validate_main_decision, read_json
from harnessgrad.customization.workflow.engine import Workflow, resource_records
from methods.endpoint_client import EndpointError
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import endpoint, fixture_config, fixture_questions, drive


ENV = {'HG_CUSTOMIZATION_MODEL': 'offline-fixture', 'HG_CUSTOMIZATION_RESPONSE_FORMAT': 'json_object'}
VALID = {'action': 'retry', 'reason': 'Repair the failed job.', 'objective': 'Return all assigned records.',
         'confidence': 0.37}


class Client:
    def __init__(self, replies, tick=None):
        self.replies, self.tick, self.requests = replies, tick, []

    def complete(self, **kwargs):
        self.requests.append(kwargs)
        if self.tick:
            self.tick()
        reply = self.replies[min(len(self.requests) - 1, len(self.replies) - 1)]
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps(reply)),
                                                       finish_reason='stop')],
            transport_attempts=1, unknown_transport_attempts=0,
            usage=SimpleNamespace(prompt_tokens=7, completion_tokens=3))


def test_main_repairs_unavailable_action_and_missing_confidence_without_filling_values():
    client = Client([{**VALID, 'action': 'forbidden'}, {k: v for k, v in VALID.items() if k != 'confidence'}, VALID])
    context = {'allowed_actions': ['retry'], 'training_ids': [], 'error': 'Partial verifier reply'}
    before = deepcopy(context)
    result = agents.invoke('main', context, timeout=10, env=ENV, client=client)
    assert result['reply'] == VALID and result['reply']['confidence'] == 0.37
    assert len(result['decision_repairs']) == 2
    assert result['usage'] == {'logical_calls': 3, 'transport_attempts': 3, 'calls': [
        {'prompt_tokens': 7, 'completion_tokens': 3, 'transport_attempts': 1, 'unknown_transport_attempts': 0}] * 3}
    assert all(r['model'] == 'offline-fixture' and r['response_format'] == 'json_object' for r in client.requests)
    assert len({r['deadline'] for r in client.requests}) == 1
    second = json.loads(client.requests[1]['messages'][1]['content'])
    third = json.loads(client.requests[2]['messages'][1]['content'])
    assert second['decision_repair']['previous_decision']['action'] == 'forbidden'
    assert 'confidence' not in third['decision_repair']['previous_decision']
    assert context == before


def test_main_repair_deadline_is_shared_and_failure_evidence_survives_worker(tmp_path, monkeypatch):
    now = [100.0]
    monkeypatch.setattr(agents.time, 'monotonic', lambda: now[0])
    bad = {k: v for k, v in VALID.items() if k != 'confidence'}
    client = Client([bad], tick=lambda: now.__setitem__(0, now[0] + 1))
    monkeypatch.setattr(worker, 'execute', lambda *args: agents.invoke(
        'main', {'allowed_actions': ['retry']}, timeout=2, env=ENV, client=client))
    job = tmp_path / 'job'; job.mkdir()
    atomic(job / 'request.json', {'kind': 'agent', 'payload': {}})
    assert worker.main([str(job)]) == 1
    result = read_json(job / 'result.json')
    assert result['status'] == 'failed' and 'role deadline' in result['error']
    assert result['diagnostics']['rejected_proposals'] == 2
    assert result['output']['usage']['logical_calls'] == 2
    assert len(result['output']['decision_repairs']) == 2
    assert {r['deadline'] for r in client.requests} == {102.0}
    assert worker.main([str(job)]) == 0 and len(client.requests) == 2


@pytest.mark.parametrize('decision', [
    {**VALID, 'confidence': True}, {**VALID, 'confidence': 2}, {**VALID, 'unexpected': 'key'},
    {**VALID, 'action': 'build_train', 'count': 0},
    {**VALID, 'action': 'diagnostic', 'task_ids': ['unseen']},
    {**VALID, 'action': 'finish', 'attempted': [], 'unresolved': 'not a list'},
])
def test_main_shape_and_action_parameters_remain_strict(decision):
    with pytest.raises(ValueError):
        validate_main_decision(decision, allowed_actions=['retry', 'build_train', 'diagnostic', 'finish'],
                               training_ids=['known'])


def test_other_roles_do_not_receive_automatic_control_repairs():
    client = Client([{'not_a_decision': True}])
    result = agents.invoke('analyze', {}, timeout=10, env=ENV, client=client)
    assert result['reply'] == {'not_a_decision': True}
    assert len(client.requests) == 1 and 'decision_repairs' not in result


@pytest.mark.parametrize('invalid', [
    {'trial_ids': []}, {'trial_ids': ['q1', 'q1']}, {'trial_ids': ['q0']},
    {'trial_ids': ['q1'], 'reviews': []},
])
def test_verify_repairs_invalid_trial_choices_within_the_audit_deadline(invalid):
    valid = {'trial_ids': ['q1']}
    client = Client([invalid, valid])
    result = agents.invoke('verify', {
        'review_contract': 'outcome_v2',
        'questions': fixture_questions(2),
        'available_trial_ids': ['q1'],
    }, timeout=10, env=ENV, client=client)
    assert result['reply'] == valid
    assert len(result['contract_repairs']) == 1
    assert len({request['deadline'] for request in client.requests}) == 1
    repair = json.loads(client.requests[1]['messages'][1]['content'])['contract_repair']
    assert repair['previous_reply'] == invalid


def test_transport_failure_after_control_rejection_keeps_evidence_and_unknown_usage():
    class FailingClient(Client):
        def complete(self, **kwargs):
            if self.requests:
                self.requests.append(kwargs)
                raise EndpointError('method endpoint HTTP 400 after 1 attempt(s)',
                                    response_received=True, attempts=1)
            return super().complete(**kwargs)
    client = FailingClient([{k: v for k, v in VALID.items() if k != 'confidence'}])
    with pytest.raises(agents.MainDecisionError) as caught:
        agents.invoke('main', {'allowed_actions': ['retry']}, timeout=10, env=ENV, client=client)
    error = caught.value
    assert len(error.repairs) == 1 and len(client.requests) == 2
    assert error.diagnostics['request_failure']['message'] == 'method endpoint HTTP 400 after 1 attempt(s)'
    assert error.usage['logical_calls'] == error.usage['transport_attempts'] == 2
    assert len(error.usage['calls']) == 1
    records = resource_records([{'kind': 'job_completed', 'job': 'main', 'status': 'failed',
                                'usage': error.usage}])
    assert records[0]['reported_input_tokens'] is None
    assert records[0]['reported_output_tokens'] is None


def test_partial_question_review_reports_counts_without_echoing_records():
    rows = fixture_questions(12)
    with pytest.raises(ValueError) as caught:
        data.review_result(rows, {'reviews': [{'id': row['id']} for row in rows[:3]]})
    assert 'expected 12 reviews, received 3' in str(caught.value)
    assert 'without re-importing' in str(caught.value)
    assert rows[0]['turns'][0]['scoring']['answers'][0] not in str(caught.value)
    with pytest.raises(ValueError, match='objects with question ids'):
        data.review_result(rows, {'reviews': [None] * 12})


def test_real_main_worker_repairs_its_own_control_object_before_any_action(tmp_path, endpoint):
    env, requests, mode = endpoint
    mode['main_missing_confidence_once'] = True
    flow = Workflow(tmp_path / 'run', env=env); flow.initialize(fixture_config(tmp_path))
    state = drive(flow)
    assert state['stage'] == 'frozen', state.get('error')
    main = [json.loads(r['messages'][1]['content']) for r in requests
            if 'global main agent' in r['messages'][0]['content']]
    assert 'confidence' not in main[1]['decision_repair']['previous_decision']
    results = [read_json(p) for p in flow.store.root.glob('jobs/*/result.json')]
    repaired = [x['output'] for x in results if x.get('output', {}).get('decision_repairs')]
    assert len(repaired) == 1 and repaired[0]['usage']['logical_calls'] == 2
    assert sum(e['kind'] == 'main_decision' and e['decision']['action'] == 'improve' for e in state['events']) == 1
    assert mode['edits'] == 1
    assert not any(e['kind'] == 'execution_failed' for e in state['events'])
