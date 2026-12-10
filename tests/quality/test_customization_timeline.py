"""Offline coverage of the run activity timeline from workers to Console."""
from concurrent.futures import ThreadPoolExecutor
import json

import pytest

from harnessgrad.customization.workflow import agents, timeline, worker
from harnessgrad.customization.workflow.store import Store, atomic

from test_console_domain_workflow import console, request
from test_domain_main_repair import Client, ENV


RUN_ID = 'a' * 32
RUN_URL = f'/api/domain/{RUN_ID}'
ACTIVITY_URL = RUN_URL + '/activity'


def register_run(runs):
    run = runs / RUN_ID
    control = run / 'jobs' / '.console'
    atomic(control / 'command.json', {'created_at': 1, 'title': 'Timeline fixture',
                                      'action': 'init', 'status': 'completed'})
    (control / 'controller.lock').touch()
    return run


def activity(port, url=ACTIVITY_URL):
    status, payload = request(port, 'GET', url)
    assert status == 200, payload
    return payload


def record_call(run, count):
    timeline.record('model_request', 'completed', directory=run, role='build', call=count)


def test_public_timeline_is_unavailable_when_only_a_private_journal_exists(console):
    port, runs = console
    assert request(port, 'GET', ACTIVITY_URL)[0] == 404
    run = register_run(runs)
    atomic(run / 'state.json', {'stage': 'build'})
    atomic(run / 'jobs' / 'build' / 'activity.jsonl', {'text': 'private-model-reply'})

    payload = activity(port)
    assert payload['available'] is False
    assert payload['events'] == [] and payload['before'] is None
    assert payload['incomplete'] is False
    for endpoint in (RUN_URL, RUN_URL + '/summary'):
        status, detail = request(port, 'GET', endpoint)
        assert status == 200, detail
        assert detail['activity']['available'] is False
        assert detail['activity']['latest'] is None


@pytest.mark.parametrize('query', ['?before=', '?before=-1', '?before=no', '?before=3&before=4', '?path=secret'])
def test_timeline_rejects_malformed_cursor_queries(console, query):
    port, runs = console
    register_run(runs)
    assert request(port, 'GET', ACTIVITY_URL + query)[0] == 400


def test_timeline_paginates_stably_across_an_interrupted_append_and_new_events(console):
    port, runs = console
    run = register_run(runs)
    for count in range(1, 97):
        record_call(run, count)
    with (run / timeline.FILENAME).open('ab') as stream:
        stream.write(b'{"event": "model_request",')

    first = activity(port)
    assert first['available'] is True
    assert [entry['fields']['call'] for entry in first['events']] == list(range(96, 56, -1))
    cursor = first['before']
    assert type(cursor) is int and cursor > 0

    record_call(run, 97)

    older = activity(port, f'{ACTIVITY_URL}?before={cursor}')
    assert [entry['fields']['call'] for entry in older['events']] == list(range(56, 16, -1))
    oldest = activity(port, f"{ACTIVITY_URL}?before={older['before']}")
    assert [entry['fields']['call'] for entry in oldest['events']] == list(range(16, 0, -1))
    assert oldest['before'] is None
    assert len({entry['id'] for entry in first['events'] + older['events'] + oldest['events']}) == 96
    assert [entry['fields']['call'] for entry in activity(port)['events']] == list(range(97, 57, -1))


def test_timeline_does_not_follow_another_runs_journal(console, tmp_path):
    port, runs = console
    run = register_run(runs)
    other_run = tmp_path / 'other-run'
    other_run.mkdir()
    record_call(other_run, 99)
    foreign = other_run / timeline.FILENAME
    original = foreign.read_bytes()
    (run / timeline.FILENAME).symlink_to(foreign)

    record_call(run, 1)

    payload = activity(port)
    assert payload['available'] is False and payload['incomplete'] is True
    assert payload['events'] == []
    assert foreign.read_bytes() == original


def test_timeline_preserves_each_concurrent_append(console):
    port, runs = console
    run = register_run(runs)
    expected = set(range(1, 33))
    with ThreadPoolExecutor(max_workers=6) as writers:
        list(writers.map(lambda count: record_call(run, count), expected))

    entries = activity(port)['events']
    assert {entry['fields']['call'] for entry in entries} == expected
    assert len({entry['id'] for entry in entries}) == len(expected)


def test_worker_activity_is_public_while_raw_job_records_remain_private(console, monkeypatch):
    port, runs = console
    run = register_run(runs)
    raw_reply = 'synthetic raw model output'
    raw_prompt = 'synthetic case details'
    credential = 'private-model-key-fixture'
    client = Client([{'answer': raw_reply}])
    invoke = agents.invoke
    monkeypatch.setattr(agents, 'invoke', lambda role, context, **options: invoke(
        role, context, env=ENV, client=client, **options))

    def launch_inline(self, jid, *, input_sha256, env):
        assert worker.main([str(self.root / 'jobs' / jid), input_sha256]) == 0

    monkeypatch.setattr(Store, 'launch', launch_inline)
    state = {'events': [], 'stage': 'build', 'awaiting': 'build'}
    Store(run).submit(state, 'agent', {'role': 'build', 'timeout': 5, 'context': {'goal': raw_prompt}}, env={})
    job = state['pending']['id']
    timeline.record('model_request', 'completed', directory=run, role='build', job=job, call=2,
                    prompt=raw_prompt, text=raw_reply, stdout='synthetic command output', model=credential)

    response = activity(port)
    entries = response['events']
    job_events = [row for row in reversed(entries) if row.get('job') == job]
    (scheduled,) = [row for row in job_events if (row['event'], row['status']) == ('job', 'scheduled')]
    (started,) = [row for row in job_events if (row['event'], row['status']) == ('job', 'started')]
    (persisted,) = [row for row in job_events if row['event'] == 'worker' and row['status'] == 'completed'
                    and row['fields'].get('phase') == 'persist_result']
    assert scheduled['id'] < started['id'] < persisted['id']
    assert any(row['event'] == 'model_request' and row['fields']['call'] == 1 for row in entries)
    assert entries[0]['fields']['call'] == 2
    status, summary = request(port, 'GET', RUN_URL + '/summary')
    assert status == 200, summary
    assert summary['activity']['available'] is True
    assert summary['activity']['latest']['id'] == entries[0]['id']
    assert request(port, 'GET', f'{RUN_URL}/jobs/{job}/activity.jsonl')[0] == 404

    journal = (run / 'jobs' / job / 'activity.jsonl').read_text()
    assert raw_reply in journal
    for payload in (response, summary):
        public = json.dumps(payload)
        assert raw_reply not in public and raw_prompt not in public
        assert 'synthetic command output' not in public
        assert credential not in public
    timeline_text = (run / timeline.FILENAME).read_text()
    assert raw_reply not in timeline_text and credential not in timeline_text
