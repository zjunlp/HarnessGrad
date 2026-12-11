"""Synthetic, offline Pi Console activity tests."""
import json

import pytest

from console.customization import pi_events
from harnessgrad.customization.workflow import pi_activity, timeline
from harnessgrad.customization.workflow.contracts import WorkflowPaused
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.customization.workflow.store import atomic


def text(message):
    return {'type': 'text', 'text': message}


def feed(observer, type, **event):
    observer.event({'type': type, **event})


def pi_events_for(run, operation):
    return [entry for entry in timeline.events(run)
            if entry['event'] == 'pi_activity' and entry['fields']['operation'] == operation]


def test_pi_only_records_visible_assistant_output_and_measured_usage(tmp_path):
    role_prompt = 'private role system instruction'
    assignment = 'private assignment with runtime inputs'
    key = 'test-model-key-fixture'
    observer = pi_activity.PiActivity(tmp_path / 'jobs' / 'main', 'main',
                                     {'HG_CUSTOMIZATION_API_KEY': key}, model='fixture/model',
                                     system_prompt=role_prompt)
    with observer:
        class Pi:
            def prompt(self, message):
                assert message == assignment

        observer.prompt(Pi(), assignment)
        feed(observer, 'agent_start')
        assert pi_events.current(tmp_path, 'main')['action'] == 'agent'
        feed(observer, 'message_end', message={'role': 'user', 'content': [text('private user input')]})
        feed(observer, 'turn_start')
        assert pi_events.current(tmp_path, 'main')['action'] == 'model'
        start = pi_events_for(tmp_path, 'message_start')[0]['at']
        feed(observer, 'message_start', message={'role': 'assistant'})
        feed(observer, 'message_end', message={'role': 'assistant', 'stopReason': 'toolUse',
            'usage': {'input': 12, 'output': 2, 'cacheRead': 3, 'cacheWrite': 1, 'totalTokens': 18},
            'content': [text('Visible plan'),
                        {'type': 'thinking', 'thinking': 'LLM reasoning never requested'},
                        {'type': 'toolCall', 'arguments': {'raw': 'unexecuted arguments'}},
                        text('<think>hidden in text</think>'),
                        text(role_prompt), text(assignment), text(key)]})
        feed(observer, 'message_end', message={'role': 'toolResult', 'content': [text('duplicate tool output')]})
        feed(observer, 'agent_settled')

    assert pi_events.current(tmp_path, 'main') == {}
    reply, = pi_events_for(tmp_path, 'message_end')
    fields = reply['fields']
    assert fields['kind'] == 'assistant' and fields['model'] == 'fixture/model'
    assert reply['status'] == 'completed'
    assert fields['elapsed_s'] >= 0 and reply['at'] >= start
    assert [fields[key] for key in ('prompt_tokens', 'completion_tokens', 'total_tokens',
                                   'cache_read_tokens', 'cache_write_tokens')] == [16, 2, 18, 3, 1]
    assert len(pi_events_for(tmp_path, 'message_start')) == 1
    record = pi_events.detail(tmp_path, {}, fields['artifact_id'])
    assert any('Visible plan' in block.get('text', '') for block in record['blocks'])
    assert {item['id'] for item in pi_events.rows(tmp_path, {})} == {record['id']}
    published = (tmp_path / pi_activity.ARTIFACTS / f"{record['id']}.json").read_text()
    for private in (role_prompt, assignment, key, 'hidden in text', 'LLM reasoning never requested',
                    'private user input', 'duplicate tool output', 'unexecuted arguments'):
        assert private not in published
        assert private not in (tmp_path / timeline.FILENAME).read_text()


def test_native_search_is_visible_and_readable_only_by_the_job_that_searched(tmp_path):
    job = 'build-fixture'
    state = {'work': {job: {'kind': 'build'}}}
    key = 'native-fixture-secret'
    metadata = {'provider': 'openai', 'protocol': 'openai-responses', 'elapsed_s': 3}
    with pi_activity.PiActivity(tmp_path / 'jobs' / job, 'build', {'HG_CUSTOMIZATION_API_KEY': key}) as observer:
        observer.native_search({**metadata, 'observed': True,
                                'sources': [{'url': 'https://docs.example/tides', 'title': 'Tides',
                                             'snippet': f'Public passage {key}'}],
                                'actions': [{'type': 'search', 'status': 'completed'}]})
        observer.native_search({**metadata, 'observed': True, 'sources': [],
                                'actions': [{'type': 'search', 'status': 'failed'}]})
        observer.native_search({**metadata, 'observed': True, 'sources': [],
                                'actions': [{'type': 'search', 'status': 'in_progress'}]})
        assert observer.read_native_search()['status'] == 'incomplete'
        assert observer.read_native_search(1)['status'] == 'failed'
        complete = observer.read_native_search(2)
        assert complete['status'] == 'completed'
        assert complete['search']['sources'][0]['url'] == 'https://docs.example/tides'
        assert key not in json.dumps(complete)
        assert observer.read_native_search(3)['search'] is None
    with pi_activity.PiActivity(tmp_path / 'jobs' / 'build-other', 'build', {}) as other:
        assert other.read_native_search()['search'] is None

    partial, failed, completed = pi_events_for(tmp_path, 'native_search')
    assert [row['status'] for row in (partial, failed, completed)] == ['incomplete', 'failed', 'completed']
    record = pi_events.detail(tmp_path, state, completed['fields']['artifact_id'])
    assert any('https://docs.example/tides' in block.get('text', '') for block in record['blocks'])
    assert completed['fields']['result_count'] == 1
    assert key not in json.dumps(record)


def test_tool_detail_tracks_command_duration_result_and_private_calls(tmp_path):
    job = 'build-fixture'
    state = {'work': {job: {'kind': 'build'}}}
    with pi_activity.PiActivity(tmp_path / 'jobs' / job, 'build', {}) as observer:
        feed(observer, 'tool_execution_start', toolName='bash', toolCallId='cmd',
             args={'command': "python3 check.py https://user:password@example.test/tide?q=query-secret#fragment",
                   'cwd': '/workspace/analysis'})
        current = pi_events.current(tmp_path, job)
        artifact = current['artifact_id']
        assert current['action'] == 'command' and current['tool'] == 'bash'
        assert pi_events.detail(tmp_path, state, artifact)['status'] == 'started'
        feed(observer, 'tool_execution_end', toolCallId='cmd', result={
            'stdout': 'rows: 3; working in /mnt/server/work',
            'stderr': 'Cookie: session=header-secret\nrow mismatch',
            'output': '{"result": "usable", "thinking": "hidden diagnostic"}',
            'details': {'exitCode': 3, 'truncation': {'truncated': True}},
        })
        assert pi_events.current(tmp_path, job) == {}
        feed(observer, 'tool_execution_start', toolName='read', toolCallId='read',
             args={'path': '/hg/sessions/main.jsonl'})
        feed(observer, 'tool_execution_end', toolName='read', toolCallId='read',
             result={'content': [text('raw private journal')]})

    internal, command = pi_events_for(tmp_path, 'tool_execution_end')
    assert command['status'] == 'failed'
    assert command['fields']['elapsed_s'] >= 0 and command['fields']['exit_code'] == 3
    assert command['fields']['artifact_id'] == artifact
    command_record = pi_events.detail(tmp_path, state, artifact)
    blocks = {block['label']['en']: block.get('text', block.get('rows')) for block in command_record['blocks']}
    assert 'python3 check.py https://example.test/tide' == blocks['Command']
    assert blocks['Standard output'] == 'rows: 3; working in [local path]'
    assert 'row mismatch' in blocks['Standard error']
    assert json.loads(blocks['Tool output']) == {'result': 'usable'}
    assert any(value == '/workspace/analysis' for _, value in blocks['Recorded data'])
    assert 'Output coverage' in blocks
    private = pi_events.detail(tmp_path, state, internal['fields']['artifact_id'])
    assert private['blocks'][-1]['label']['en'] == 'Visibility'
    published = ''.join(path.read_text() for path in (tmp_path / pi_activity.ARTIFACTS).glob('*.json'))
    for value in ('password', 'query-secret', 'fragment', '/mnt/server/work', 'header-secret', 'raw private journal',
                  'hidden diagnostic'):
        assert value not in published
    compact = (tmp_path / timeline.FILENAME).read_text()
    assert 'python3 check.py' not in compact and 'row mismatch' not in compact


def test_host_wait_and_tool_wait_link_only_registered_jobs(tmp_path, monkeypatch):
    child = 'verified-job'
    workflow = Workflow(tmp_path, env={})
    with pi_activity.PiActivity(tmp_path / 'jobs' / 'main', 'main', {}) as observer:
        records = iter([[{'id': child, 'status': 'running'}], [{'id': child, 'status': 'completed'}]])
        monkeypatch.setattr(workflow.jobs, 'children', lambda jid: next(records))

        def observe_wait(_seconds):
            current = pi_events.current(tmp_path, 'main')
            assert current['action'] == 'wait_jobs' and current['job_ids'] == [child]

        monkeypatch.setattr(workflow.changed, 'wait', observe_wait)
        assert workflow.jobs._next_results('main', set(), activity=observer) == [child]
        past_wait, started = pi_events_for(tmp_path, 'wait_jobs')
        assert past_wait['status'] == 'completed'
        assert past_wait['fields']['artifact_id'] == started['fields']['artifact_id']
        assert pi_events.current(tmp_path, 'main') == {}
        feed(observer, 'tool_execution_start', toolName='mcp__harnessgrad__wait_jobs', toolCallId='wait',
             args={'ids': [child, 'unknown-job']})
        feed(observer, 'tool_execution_end', toolName='mcp__harnessgrad__wait_jobs', toolCallId='wait', result={
            'content': [text(json.dumps({'jobs': [{'id': child, 'status': 'completed',
                                                  'systemPrompt': 'raw system payload'}]}))],
        })
    artifact = pi_events_for(tmp_path, 'tool_execution_end')[0]['fields']['artifact_id']
    detail = pi_events.detail(tmp_path, {'work': {child: {'kind': 'verify'}}}, artifact)
    assert [link['id'] for link in detail['links']] == ['main', child]
    assert 'raw system payload' not in json.dumps(detail)
    assert 'raw system payload' not in (tmp_path / pi_activity.ARTIFACTS / f'{artifact}.json').read_text()


def test_model_failures_retries_and_missing_usage(tmp_path):
    with pytest.raises(WorkflowPaused), pi_activity.PiActivity(tmp_path / 'jobs' / 'main', 'main', {}) as observer:
        feed(observer, 'agent_start')
        feed(observer, 'turn_start')
        feed(observer, 'message_end', message={
            'role': 'assistant', 'stopReason': 'error', 'errorMessage': '429 private upstream diagnostic',
            'usage': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0, 'totalTokens': 0},
        })
        feed(observer, 'auto_retry_start', attempt=1, delayMs=100)
        assert pi_events.current(tmp_path, 'main')['action'] == 'retry'
        feed(observer, 'auto_retry_end', success=True)
        feed(observer, 'turn_start')
        raise WorkflowPaused()

    assert pi_events.current(tmp_path, 'main') == {}
    error, = pi_events_for(tmp_path, 'message_end')
    assert error['status'] == 'failed' and error['fields']['status_code'] == 429
    assert 'prompt_tokens' not in error['fields']
    assert 'private upstream diagnostic' not in json.dumps(pi_events.detail(tmp_path, {}, error['fields']['artifact_id']))
    retry, = pi_events_for(tmp_path, 'auto_retry_end')
    assert retry['status'] == 'completed' and retry['fields']['wait_s'] == 0.1
    interrupted, = pi_events_for(tmp_path, 'model_interrupted')
    assert interrupted['status'] == 'paused'
    assert pi_events_for(tmp_path, 'agent_settled')[0]['status'] == 'paused'


def test_console_event_details_never_follow_paths_from_requests_or_artifacts(tmp_path):
    observer = pi_activity.PiActivity(tmp_path / 'run' / 'jobs' / 'main', 'main', {})
    feed(observer, 'message_end', message={'role': 'assistant', 'content': [text('visible')]})
    run = tmp_path / 'run'
    event, = pi_events_for(run, 'message_end')
    artifact = event['fields']['artifact_id']
    original = run / pi_activity.ARTIFACTS / f'{artifact}.json'
    foreign = tmp_path / 'private.json'
    original.rename(foreign)
    original.symlink_to(foreign)
    assert pi_events.detail(run, {}, artifact) is None
    assert pi_events.detail(run, {}, '../private') is None
    assert pi_events.current(run, '../private') == {}

    observer.directory.mkdir(parents=True, exist_ok=True)
    atomic(foreign, {'action': 'command', 'at': 12})
    (observer.directory / pi_activity.CURRENT).symlink_to(foreign)
    assert pi_events.current(run, 'main') == {}
    before = foreign.read_bytes()
    feed(observer, 'agent_start')
    assert foreign.read_bytes() == before
    assert pi_events.current(run, 'main')['action'] == 'agent'


def test_indirect_process_output_filters_sessions_prompts_and_environment(tmp_path):
    from harnessgrad.customization.workflow.agents.roles import COMMON

    private_lines = (
        json.dumps({'type': 'session', 'id': 'raw-session-id', 'version': 3}),
        'log: ' + json.dumps({'type': 'message', 'parentId': 'previous-raw', 'message': {
            'role': 'user', 'content': 'private turn payload',
        }}),
        '{"type":"message","message":{"role":"assistant","content":"raw truncated',
        COMMON.splitlines()[0],
        'Use the current assignment and available tools.\n{"goal":"seed runtime goal","cases":[]}',
        '{"PATH":"private path env","HOME":"private home env","LANG":"C.UTF-8"}',
        "environ({'OTHER': 'private repr env'})",
    )
    with pi_activity.PiActivity(tmp_path / 'jobs' / 'main', 'main', {}) as observer:
        feed(observer, 'tool_execution_start', toolName='read', toolCallId='indirect',
             args={'path': 'copied-diagnostics.txt'})
        feed(observer, 'tool_execution_end', toolName='read', toolCallId='indirect',
             result={'content': [text('\n'.join(('ordinary leading note', *private_lines,
                                                '{"samples": 42}', 'ordinary trailing note')))]})

    event, = pi_events_for(tmp_path, 'tool_execution_end')
    artifact_id = event['fields']['artifact_id']
    stored = (tmp_path / pi_activity.ARTIFACTS / f'{artifact_id}.json').read_text()
    public = json.dumps(pi_events.detail(tmp_path, {}, artifact_id))
    for private in ('raw-session-id', 'private turn payload', 'raw truncated', COMMON.splitlines()[0],
                    'seed runtime goal', 'private path env', 'private home env', 'private repr env'):
        assert private not in stored and private not in public
    assert 'copied-diagnostics.txt' in public
    for visible in ('ordinary leading note', 'samples', 'ordinary trailing note'):
        assert visible in public and visible in stored


@pytest.mark.parametrize('form', ['inline', 'multiline', 'truncated'])
def test_completed_job_prompt_echo_is_omitted_in_storage_and_console(tmp_path, form):
    marker = 'Completed job results:'
    rows = [{'id': 'fixture-job', 'kind': 'verify', 'result': {
        'note': 'private job assessment', 'messages': ['private follow-up'],
    }}]
    after = '\nVisible next step\n[1, 2]'
    if form == 'inline':
        frame = marker + ' ' + json.dumps(rows)
    elif form == 'multiline':
        frame = marker + '\r\n  ' + json.dumps(rows, indent=2)
    else:
        frame = marker + ' [{"result": {"note": "private job assessment'
    echoed = 'Visible introduction\n' + frame + after
    expected = ('Visible introduction\n[private runtime content omitted]'
                + (after if form != 'truncated' else ''))

    # Simulate a reply that repeats a controller prompt from an earlier turn.
    # It must be recognized even when there is no matching prompt in memory.
    with pi_activity.PiActivity(tmp_path / 'jobs' / 'main', 'main', {}) as observer:
        feed(observer, 'message_end', message={'role': 'assistant', 'content': [text(echoed)]})

    event, = pi_events_for(tmp_path, 'message_end')
    artifact = event['fields']['artifact_id']
    path = tmp_path / pi_activity.ARTIFACTS / f'{artifact}.json'
    record = json.loads(path.read_text())
    assert record['reply'] == expected

    # The same safeguard applies when Console opens a previously saved Pi record.
    atomic(path, {**record, 'reply': echoed})
    detail = pi_events.detail(tmp_path, {}, artifact)
    reply, = [block['text'] for block in detail['blocks'] if block['label']['en'] == 'Public reply']
    assert reply == expected


def test_mcp_result_keeps_only_tool_fields_and_nested_receipt_metadata(tmp_path):
    with pi_activity.PiActivity(tmp_path / 'jobs' / 'main', 'main', {}) as observer:
        feed(observer, 'tool_execution_start', toolName='mcp__harnessgrad__status', toolCallId='status', args={})
        feed(observer, 'tool_execution_end', toolName='mcp__harnessgrad__status', toolCallId='status', stdout='unsafe',
             result={'content': [text(json.dumps({
                 'coverage': {'train': 3, 'validation': 5, 'other': 'raw hidden coverage'},
                 'goal': 'raw goal copy',
                 'jobs': [{'id': 'j', 'kind': 'verify', 'status': 'running', 'result': {
                     'answer': 'private evaluator answer', 'unexpected_field': 'internal data',
                 }}],
                 'recovery_note': 'private recovery data',
             }))], 'structuredContent': {'arbitrary': 'raw private structure'}})
        feed(observer, 'tool_execution_start', toolName='mcp__harnessgrad__read_source', toolCallId='source', args={})
        feed(observer, 'tool_execution_end', toolName='mcp__harnessgrad__read_source', toolCallId='source',
             result={'structuredContent': {'source_id': 'guide', 'text': 'A public excerpt',
                                           'extra': 'private source metadata'}})

    source, status = pi_events_for(tmp_path, 'tool_execution_end')
    status_id = status['fields']['artifact_id']
    stored = json.loads((tmp_path / pi_activity.ARTIFACTS / f'{status_id}.json').read_text())
    assert stored['result'] == {'coverage': {'train': 3, 'validation': 5},
                                'jobs': [{'id': 'j', 'kind': 'verify', 'status': 'running'}]}
    assert all(key not in stored for key in ('stdout', 'structured_result'))
    state = {'work': {'j': {'kind': 'verify'}}}
    detail = pi_events.detail(tmp_path, state, status_id)
    assert [link['id'] for link in detail['links']] == ['main', 'j']
    source_id = source['fields']['artifact_id']
    detail = pi_events.detail(tmp_path, state, source_id)
    assert 'A public excerpt' in json.dumps(detail) and 'private source metadata' not in json.dumps(detail)


def test_legacy_stored_artifacts_are_projected_again_on_read(tmp_path):
    transcript = '{"type":"message","message":{"role":"user","content":"raw older turn"}}'
    body = tmp_path / pi_activity.ARTIFACTS
    command, tools, direct = (digit * 32 for digit in 'abc')
    atomic(body / f'{command}.json', {'id': command, 'job': 'main', 'role': 'main', 'action': 'command',
                                     'stdout': 'normal output\n' + transcript,
                                     'arguments': {'environment': {'OTHER': 'private older env'}}})
    atomic(body / f'{tools}.json', {'id': tools, 'job': 'main', 'role': 'main', 'action': 'tool',
                                   'tool': 'mcp__harnessgrad__get_jobs',
                                   'output': 'legacy raw tool output',
                                   'result': {'jobs': [{'id': 'j', 'status': 'running',
                                                        'result': {'answer': 'legacy private result'}}]}})
    atomic(body / f'{direct}.json', {'id': direct, 'job': 'main', 'role': 'main', 'action': 'tool', 'tool': 'read',
                                    'arguments': {'path': '/hg/config/role.md'},
                                    'output': 'raw runtime instructions'})
    state = {'work': {'j': {'kind': 'verify'}}}
    responses = json.dumps([pi_events.detail(tmp_path, state, id) for id in (command, tools, direct)])
    for private in ('raw older turn', 'private older env', 'legacy raw tool output',
                    'legacy private result', 'raw runtime instructions'):
        assert private not in responses
    assert 'normal output' in responses
    assert 'running' in responses
