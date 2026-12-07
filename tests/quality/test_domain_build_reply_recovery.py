"""Offline coverage for extracting complete customization replies."""
from copy import deepcopy
import json
from types import SimpleNamespace

import pytest

from harnessgrad.customization.workflow import agents, data, timeline
from harnessgrad.customization.workflow.activity import record_activity
from harnessgrad.improvement.model import ModelReplyError

from test_domain_web_research import GUIDE, search_action, tool


MODEL = 'qwen4-35b-a3b'
ENV = {'HG_CUSTOMIZATION_BASE_URL': 'https://dashscope.aliyuncs.com/compatible-mode/v1',
       'HG_CUSTOMIZATION_API_KEY': 'synthetic-key', 'HG_CUSTOMIZATION_MODEL': MODEL}
PLAN = {'goal': 'Build a closed-ended tide table exercise.',
        'planned_scenarios': [{'id': 'scenario-7'}]}
SOURCE_TEXT = 'Recorded high: 3 m; low: 1 m.'
DRAFT = {'questions': {'scenario-7': {
    'sources': ['web-fixture'],
    'source_locations': {'web-fixture': [{'locator': 'content', 'offset': 0, 'length': len(SOURCE_TEXT)}]},
    'evidence': 'The high tide minus the low tide is 2 m.',
    'turns': [{'prompt': 'What was the recorded tidal range?', 'scoring': {
        'kind': 'exact', 'answers': ['2 m'], 'case_sensitive': False,
    }}],
}}}
DRAFT_TEXT = json.dumps(DRAFT)
QUESTIONS = [{'id': sid, **DRAFT['questions']['scenario-7']} for sid in ('scenario-7', 'scenario-8')]
REVIEW_CONTEXT = {'planned_review': True, 'review_contract': 'outcome_v2', 'questions': QUESTIONS}
REVIEW = {'reviews': [
    {'id': 'scenario-7', 'outcome': 'pass', 'reason': 'Private fixture includes a literal `{"brace": "]"}`.',
     'scorer_tests': {'0': [{'answer': '2 m', 'score': 1}, {'answer': '4 m', 'score': 0}]}},
    {'id': 'scenario-8', 'outcome': 'invalid', 'reason': 'An unsupported outcome.'},
]}
REVIEW_TEXT = json.dumps(REVIEW)


class Responses:
    def __init__(self, *outputs, status='completed'):
        self.outputs = iter(outputs)
        self.status = status
        self.requests = []

    def request_json(self, *, path, body, deadline):
        assert path == 'responses'
        self.requests.append((deepcopy(body), deadline))
        output = next(self.outputs)
        if isinstance(output, str):
            output = [{'type': 'message', 'role': 'assistant',
                       'content': [{'type': 'output_text', 'text': output}]}]
        payload = {'status': self.status, 'output': output,
                   'usage': {'input_tokens': 7, 'output_tokens': 3}}
        if self.status == 'incomplete':
            payload['incomplete_details'] = {'reason': 'max_output_tokens'}
        return payload, 1


class ResearchTools:
    web_policy = {'allowed_domains': ['docs.example']}
    definitions = [{'name': name, 'parameters': {'type': 'object'}}
                   for name in ('open_url', 'download_file', 'run_shell')]

    def __init__(self):
        self.calls = []
        self.searches = []

    def record_search(self, record):
        self.searches.append(record)
        return {**record, 'search_id': 'search-fixture'}

    def call(self, name, arguments, *, timeout):
        self.calls.append((name, arguments))
        return {'source_id': 'web-fixture', 'text': SOURCE_TEXT}


class PlainClient:
    def __init__(self, *replies, finish_reason='stop'):
        self.replies = iter(replies)
        self.finish_reason = finish_reason
        self.requests = []

    def complete(self, **request):
        self.requests.append(deepcopy(request))
        text = next(self.replies)
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=text),
                                                       finish_reason=self.finish_reason)],
                               transport_attempts=1, unknown_transport_attempts=0,
                               usage=SimpleNamespace(prompt_tokens=7, completion_tokens=3))


@pytest.mark.parametrize('fence', ['```json', '```'])
def test_complete_single_fenced_build_reply_needs_no_repair(fence):
    client = Responses(f'{fence}\n{DRAFT_TEXT}\n```')
    result = agents.invoke('build', PLAN, timeout=5, env=ENV, client=client, tools=ResearchTools())

    assert result['reply'] == DRAFT
    assert result['usage']['logical_calls'] == len(client.requests) == 1


def test_provider_incomplete_fenced_build_reply_is_not_repaired():
    client = Responses(f'Here are the drafts.\n```json\n{DRAFT_TEXT}\n```', status='incomplete')

    with pytest.raises(ModelReplyError) as error:
        agents.invoke('build', PLAN, timeout=5, env=ENV, client=client, tools=ResearchTools())

    reason = error.value.diagnostics
    assert reason['failure'] == 'incomplete_response'
    assert reason['incomplete_reason'] == 'max_output_tokens'
    assert error.value.usage['logical_calls'] == len(client.requests) == 1


@pytest.mark.parametrize('envelope', ['fenced', 'extra_closing_delimiter'])
def test_main_reply_is_recovered_without_another_model_request(envelope):
    decision = {'action': 'retry', 'reason': 'The archived source is now available.',
                'objective': 'Construct with the archived source.', 'confidence': 0.9}
    rendered = json.dumps(decision)
    delivered = f'```json\n{rendered}\n```' if envelope == 'fenced' else rendered + ']'
    client = PlainClient(delivered)

    result = agents.invoke('main', {'allowed_actions': ['retry']}, timeout=5, env=ENV, client=client)

    assert result['reply'] == decision
    assert len(client.requests) == 1


def test_main_can_correct_the_action_after_deterministic_format_recovery():
    decision = {'action': 'retry', 'reason': 'The archived source is now available.',
                'objective': 'Construct with the archived source.', 'confidence': 0.9}
    client = PlainClient('{"confidence":0.8}]', json.dumps(decision))

    result = agents.invoke('main', {'allowed_actions': ['retry']}, timeout=5, env=ENV, client=client)

    assert result['reply'] == decision
    assert result['usage']['logical_calls'] == len(client.requests) == 2
    repair = json.loads(client.requests[1]['messages'][1]['content'])
    assert repair['decision_repair']['previous_decision'] == {'confidence': 0.8}


def test_build_preserves_draft_content_after_a_responses_tool_turn():
    tools = ResearchTools()
    broken = DRAFT_TEXT + ']'
    call = tool('open_url', url=GUIDE).item('fixture-open', responses=True)
    client = Responses([search_action([GUIDE]), call], broken)

    result = agents.invoke('build', PLAN, timeout=5, env=ENV, client=client, tools=tools)

    assert result['reply'] == DRAFT
    assert result['usage']['logical_calls'] == result['usage']['transport_attempts'] == 2
    assert len(tools.searches) == 1
    assert tools.calls == [('open_url', {'url': GUIDE})]
    (initial, deadline), (continued, continued_deadline) = client.requests
    assert deadline == continued_deadline
    assert initial['model'] == continued['model'] == MODEL
    assert {item.get('name', item['type']) for item in initial['tools']} >= {
        'web_search', 'open_url', 'download_file', 'run_shell'}
    assert any(item['type'] == 'function_call_output' and item['call_id'] == 'fixture-open'
               for item in continued['input'])


def test_build_without_native_search_uses_the_same_deterministic_recovery():
    client = PlainClient(DRAFT_TEXT + ']')

    result = agents.invoke('build', PLAN, timeout=5, env=ENV, client=client)

    assert result['reply'] == DRAFT
    assert result['usage']['logical_calls'] == len(client.requests) == 1


@pytest.mark.parametrize(('raw', 'code'), [
    ('{"secret":"synthetic-only","questions": ]}', 'expected_value'),
    (DRAFT_TEXT + '{"secret":"synthetic-only"}', 'extra_data'),
    ('{"secret":"synthetic-only","questions":{},"questions":{}}]', 'duplicate_key'),
])
def test_build_ambiguous_replies_are_unmeasured_after_one_request(raw, code):
    client = Responses(raw)
    with pytest.raises(ModelReplyError) as error:
        agents.invoke('build', PLAN, timeout=5, env=ENV, client=client, tools=ResearchTools())
    assert len(client.requests) == error.value.usage['logical_calls'] == 1
    assert error.value.diagnostics['json_error'] == code
    assert 'synthetic-only' not in repr(error.value.diagnostics)


@pytest.mark.parametrize('envelope', [
    pytest.param('下面是验题结果。\n%s', id='prose-prefix'),
    pytest.param('Here are the results.\n```json\n%s\n```', id='prefaced-fence'),
    pytest.param('Here are the results.\n%s}]', id='extra-closing-delimiters'),
])
def test_verify_extracts_a_complete_reply_and_keeps_valid_reviews(envelope, tmp_path):
    original = envelope % REVIEW_TEXT
    client = PlainClient(original)
    job = tmp_path / 'jobs' / 'question-review'
    job.mkdir(parents=True)

    with record_activity(job, env=ENV):
        result = agents.invoke('verify', REVIEW_CONTEXT, timeout=5, env=ENV, client=client)

    assert result['reply'] == REVIEW
    assert result['usage']['logical_calls'] == len(client.requests) == 1
    reviews, approved, problems = data.planned_reviews(QUESTIONS, result['reply'])
    assert reviews['scenario-7']['verdict'] == 'pass'
    assert approved == {'scenario-7': QUESTIONS[0]}
    assert set(problems) == {'scenario-8'}

    journal = [json.loads(line) for line in (job / 'activity.jsonl').read_text().splitlines()]
    reply, = (record for record in journal if record['event'] == 'model_reply')
    assert reply['text'] == original
    events = timeline.page(tmp_path)['events']
    assert any(row['event'] == 'reply_validation' and row['status'] == 'completed'
               and row['fields']['code'] == 'format_recovered' for row in events)
    assert 'Private fixture' not in json.dumps(events)


@pytest.mark.parametrize(('raw', 'recovery'), [
    pytest.param('Here are two alternatives.\n' + REVIEW_TEXT + '\n' + REVIEW_TEXT,
                 'multiple_json_containers', id='two-objects'),
    pytest.param('Here are the results.\n[' + REVIEW_TEXT + ']', 'non_object_container', id='array'),
    pytest.param('Here are the results.\n{"data":' + REVIEW_TEXT,
                 'invalid_or_incomplete_container', id='truncated-wrapper'),
    pytest.param('Here are the results.\n' + REVIEW_TEXT + '\n{"reviews":[',
                 'multiple_json_containers', id='second-result-truncated'),
    pytest.param('Here are the results.\n' + REVIEW_TEXT[:-1],
                 'invalid_or_incomplete_container', id='result-truncated'),
    pytest.param('Here are the results.\n{"reviews": {}}',
                 'unexpected_verify_envelope', id='wrong-envelope'),
    pytest.param('Here are the results.', 'no_json_object', id='no-object'),
])
def test_verify_leaves_an_ambiguous_or_incomplete_reply_for_workflow_recovery(raw, recovery):
    client = PlainClient(raw)

    with pytest.raises(ModelReplyError) as error:
        agents.invoke('verify', REVIEW_CONTEXT, timeout=5, env=ENV, client=client)

    assert error.value.usage['logical_calls'] == len(client.requests) == 1
    assert error.value.diagnostics['json_error'] == 'expected_value'
    assert error.value.diagnostics['json_recovery'] == recovery
    assert 'Private fixture' not in repr(error.value.diagnostics)


@pytest.mark.parametrize('finish_reason', ['length', 'content_filter'])
def test_verify_does_not_extract_from_a_provider_interrupted_reply(finish_reason):
    client = PlainClient('Here are the results.\n' + REVIEW_TEXT, finish_reason=finish_reason)

    with pytest.raises(ModelReplyError) as error:
        agents.invoke('verify', REVIEW_CONTEXT, timeout=5, env=ENV, client=client)

    assert error.value.usage['logical_calls'] == len(client.requests) == 1
    assert error.value.diagnostics['finish_reason'] == finish_reason


@pytest.mark.parametrize(('context', 'reply'), [
    pytest.param({**REVIEW_CONTEXT, 'available_trial_ids': ['scenario-7']},
                 {'trial_ids': ['scenario-7']}, id='request-trial'),
    pytest.param({'verify_mode': 'independent_trial', 'planned_trial': True, 'questions': QUESTIONS[:1]},
                 {'solutions': [{'id': 'scenario-7', 'answers': ['2 m'],
                                 'evidence': 'Subtract 1 m from 3 m.', 'ambiguities': []}]}, id='submit-trial'),
])
def test_verify_recovers_independent_trial_messages(context, reply):
    client = PlainClient('Here is my response.\n' + json.dumps(reply))

    result = agents.invoke('verify', context, timeout=5, env=ENV, client=client)

    assert result['reply'] == reply
    assert result['usage']['logical_calls'] == len(client.requests) == 1
