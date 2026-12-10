"""Public status events from an offline customization role."""
from io import BytesIO
import json
from urllib.error import HTTPError

from harnessgrad.customization.workflow import agents, timeline
from harnessgrad.customization.workflow.activity import record_activity
from methods import endpoint_client


ENV = {
    'HG_CUSTOMIZATION_BASE_URL': 'https://open.bigmodel.cn/api/paas/v4',
    'HG_CUSTOMIZATION_API_KEY': 'synthetic-private-api-key',
    'HG_CUSTOMIZATION_MODEL': 'glm-5.3-flash',
}
SOURCE_ID = 'web-' + 'a' * 32
PRIVATE_URL = 'https://docs.example/undisclosed'


def chat(content=None, *, calls=(), search_results=()):
    message = {'role': 'assistant', 'content': content}
    if calls:
        message['tool_calls'] = [
            {'type': 'function', 'id': f'call-{index}', 'function': {
                'name': name, 'arguments': json.dumps({'url': PRIVATE_URL})}}
            for index, name in enumerate(calls)
        ]
    return {
        'choices': [{'message': message, 'finish_reason': 'tool_calls' if calls else 'stop'}],
        'usage': {'prompt_tokens': 12, 'completion_tokens': 3},
        'web_search': list(search_results),
    }


class FakeResponse(BytesIO):
    status = 200


def offline_client(*replies, base_url=ENV['HG_CUSTOMIZATION_BASE_URL']):
    client = endpoint_client.Client(
        base_url=base_url, api_key=ENV['HG_CUSTOMIZATION_API_KEY'])
    results = iter(replies)

    class Opener:
        def open(self, request, *, timeout):
            reply = next(results)
            if isinstance(reply, HTTPError):
                raise reply
            return FakeResponse(json.dumps(reply).encode())

    client.opener = Opener()
    return client


def job_directory(tmp_path):
    job = tmp_path / 'jobs' / 'test-job'
    job.mkdir(parents=True)
    return job


def recorded(tmp_path):
    result = timeline.page(tmp_path)
    assert not result['incomplete'] and result['before'] is None
    return list(reversed(result['events']))


def test_tool_queue_and_outcomes_are_visible_without_exposing_tool_content(tmp_path):
    job = job_directory(tmp_path)

    class Tools:
        web_policy = {}
        definitions = ({'name': 'open_url', 'parameters': {'type': 'object'}},)
        calls = 0

        def record_search(self, result):
            return {**result, 'search_id': 'fixture-search'}

        def call(self, name, arguments, *, timeout):
            self.calls += 1
            with timeline.span('web_fetch', phase='response'):
                if self.calls == 2:
                    raise TimeoutError('private timeout detail')
                return {'source_id': SOURCE_ID, 'text': 'private tool output'}

    client = offline_client(
        chat(calls=['open_url', 'open_url', 'private-unrecognized-name'],
             search_results=[{'link': PRIVATE_URL, 'title': 'Private title'}]),
        chat('```json\n{"questions":{}}\n```'),
    )
    with timeline.bind(job), record_activity(job, env=ENV):
        context = {'goal': 'private goal', 'sources': [{'id': 'declared-source', 'text': 'private reference'}]}
        output = agents.invoke('build', context, timeout=10, env=ENV, client=client, tools=Tools())

    assert output['reply'] == {'questions': {}}
    events = recorded(tmp_path)
    tools = [(row['status'], row['fields']) for row in events if row['event'] == 'tool']
    assert [status for status, _ in tools] == ['scheduled', 'started', 'completed', 'started', 'timeout', 'rejected']
    assert tools[0][1]['call_count'] == 3 and tools[0][1]['call'] == 1
    assert tools[2][1]['source_ids'] == [SOURCE_ID]
    assert tools[4][1]['code'] == 'tool_timeout' and tools[4][1]['call_index'] == 2
    assert tools[-1][1]['code'] == 'unregistered_tool' and 'tool' not in tools[-1][1]
    fetch = [row for row in events if row['event'] == 'web_fetch']
    assert [row['status'] for row in fetch] == ['started', 'completed', 'started', 'timeout']
    assert fetch[-1]['fields']['call_index'] == 2
    search, = [row['fields'] for row in events if row['event'] == 'native_search']
    assert search['search_id'] == 'fixture-search' and search['result_count'] == 1
    first, continued = [row['fields'] for row in events if row['event'] == 'model_request' and row['status'] == 'started']
    assert first['source_ids'] == continued['source_ids'] == ['declared-source']
    assert continued['search_ids'] == ['fixture-search']
    assert tools[2][1]['tool_call_id'] in continued['tool_call_ids']
    assert [row['fields']['code'] for row in events if row['event'] == 'reply_validation'] == ['markdown_unwrapped']
    assert all(row['job'] == job.name for row in events)
    reserialized = json.dumps(events)
    for private in (PRIVATE_URL, 'Private title', 'private tool output', 'private timeout detail',
                    'private goal', 'private reference', 'private-unrecognized-name', ENV['HG_CUSTOMIZATION_API_KEY']):
        assert private not in reserialized


def test_transport_retry_and_local_json_recovery_keep_distinct_public_events(tmp_path, monkeypatch):
    job = job_directory(tmp_path)
    monkeypatch.setattr(endpoint_client.time, 'sleep', lambda _: None)
    rejected = HTTPError(PRIVATE_URL, 429, 'private HTTP message', {'retry-after-ms': '250'},
                         BytesIO(b'private error body'))
    client = offline_client(rejected, chat('{"questions":{}}]'))
    with timeline.bind(job):
        assert agents.invoke('build', {}, timeout=10, env=ENV, client=client)['reply'] == {'questions': {}}

    events = recorded(tmp_path)
    model_calls = [row for row in events if row['event'] == 'model_request']
    assert [row['status'] for row in model_calls] == ['started', 'completed']
    assert model_calls[1]['fields']['prompt_tokens'] == 12
    assert model_calls[1]['fields']['transport_attempts'] == 2
    attempts = [row for row in events if row['event'] == 'transport_attempt']
    assert [row['status'] for row in attempts] == [
        'started', 'failed', 'scheduled', 'started', 'progress', 'completed',
    ]
    assert attempts[1]['fields']['status_code'] == 429
    assert attempts[0]['fields']['request_bytes'] > 0
    assert attempts[2]['fields']['attempt'] == 2 and attempts[2]['fields']['wait_s'] == 0.25
    validation = [row for row in events if row['event'] == 'reply_validation']
    assert [row['status'] for row in validation] == ['completed']
    assert [row['fields']['code'] for row in validation] == ['format_recovered']
    assert not any(row['event'] == 'native_search' for row in events)
    assert 'private' not in json.dumps(events)


def test_native_search_failure_is_visible_when_provider_reports_it(tmp_path):
    job = job_directory(tmp_path)
    base_url = 'https://api.openai.com/v1'
    env = {**ENV, 'HG_CUSTOMIZATION_BASE_URL': base_url, 'HG_CUSTOMIZATION_MODEL': 'gpt-6-luna'}
    client = offline_client({'status': 'completed', 'output': [
        {'type': 'web_search_call', 'status': 'failed', 'action': {'type': 'search', 'query': 'private search'}},
        {'type': 'message', 'role': 'assistant', 'content': [
            {'type': 'output_text', 'text': '{"questions":{}}'}]},
    ]}, base_url=base_url)

    class Tools:
        web_policy = {}
        definitions = ()

    with timeline.bind(job):
        assert agents.invoke('build', {}, timeout=10, env=env, client=client, tools=Tools())['reply'] == {'questions': {}}

    event, = (row for row in recorded(tmp_path) if row['event'] == 'native_search')
    assert event['status'] == 'failed'
    assert event['fields']['code'] == 'provider_search_failed' and event['fields']['count'] == 1
    assert event['fields']['protocol'] == 'responses'
    assert 'private search' not in json.dumps(event)
