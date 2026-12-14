"""Console trace API retains structured and malformed JSONL without trusting its contents."""
import json

from console import server


def test_trace_preserves_unknown_json_primitives_and_raw_lines(tmp_path, monkeypatch):
    root = tmp_path / 'runs'
    traces = root / 'demo' / 'round0_traces'
    traces.mkdir(parents=True)
    (traces / 'task.jsonl').write_text('\n'.join([
        json.dumps({'reply': {'tool': 'bash', 'extra': '<script>'}, 'step': 1}),
        json.dumps({'event': 'new_schema', 'payload': {'nested': [1, False]}}),
        'null', '[1, 2]', 'not valid JSON <b>',
        json.dumps({'command': 'ls', 'exit': 0, 'output': 'line\n'}),
    ]) + '\n')
    monkeypatch.setattr(server, 'RUNS', root)
    listing = server.api_traces('demo', 0)
    assert listing['count'] == 1
    result = server.api_trace('demo', 0, 'task.jsonl')
    assert result['events'][0]['kind'] == 'reply'
    assert json.loads(result['events'][0]['text'])['extra'] == '<script>'
    assert result['events'][1] == {'kind': 'structured', 'line': 2,
                                   'value': {'event': 'new_schema', 'payload': {'nested': [1, False]}}}
    assert result['events'][2]['value'] is None
    assert result['events'][3]['value'] == [1, 2]
    assert result['events'][4] == {'kind': 'raw', 'line': 5, 'text': 'not valid JSON <b>'}
    assert result['events'][5]['output'] == 'line\n'
    assert server.api_trace('demo', 0, '../task.jsonl') is None
    assert server.api_run('demo')['pending_trace_rounds'] == [{'round': 0, 'traces': 1, 'live': False}]


def test_reply_truncation_is_explicit(tmp_path, monkeypatch):
    root = tmp_path / 'runs'
    traces = root / 'demo' / 'round0_traces'
    traces.mkdir(parents=True)
    (traces / 'task.jsonl').write_text(json.dumps({'reply': 'x' * 8001}) + '\n')
    monkeypatch.setattr(server, 'RUNS', root)
    event = server.api_trace('demo', 0, 'task.jsonl')['events'][0]
    assert event['truncated'] is True and len(event['text']) == 8000
    assert '8001' in event['note']


def test_unknown_or_malformed_lines_obey_event_limit(tmp_path, monkeypatch):
    root = tmp_path / 'runs'
    traces = root / 'demo' / 'round0_traces'
    traces.mkdir(parents=True)
    (traces / 'task.jsonl').write_text(('not-json\n' * 1201))
    monkeypatch.setattr(server, 'RUNS', root)
    events = server.api_trace('demo', 0, 'task.jsonl')['events']
    assert len(events) == 1201
    assert events[-1]['label'] == '截断'


def test_progress_traces_are_readable_without_publishing_a_round(tmp_path, monkeypatch):
    run = tmp_path / 'demo'
    run.mkdir()
    monkeypatch.setattr(server, 'RUNS', tmp_path)
    monkeypatch.setattr(server, 'live_drivers', lambda: {'demo': {}})
    (run / 'events.jsonl').write_text('{"kind":"task","status":"start","round":0,"total":4}\n')
    assert server.api_run('demo')['pending_trace_rounds'] == [{'round': 0, 'traces': 0, 'live': True}]
    assert server.api_traces('demo', 0)['tasks'] == []
    assert server.api_traces('demo', 7) is None
    partial = run / 'progress/round-0'
    traces = partial / 'traces/group'
    traces.mkdir(parents=True)
    for trial in (1, 2):
        (traces / f'q.trial{trial}.jsonl').write_text('{"step":2,"reply":"saved"}\n')
    name = 'group/q.trial2.jsonl'
    assert server.api_trace('demo', 0, name)['score'] is None
    receipt = partial / 'group/q.json'
    receipt.parent.mkdir()
    data = dict(task_id='group/q', round=0, complete=True, score=0.5, trial_scores=[0, 1])
    for override in ({'complete': False}, {'round': 1}, {'task_id': 'other'}, {'invalid': True}):
        receipt.write_text(json.dumps({**data, **override}))
        assert server.api_trace('demo', 0, name)['score'] is None
    receipt.write_text(json.dumps(data))
    detail = server.api_run('demo')
    assert detail['rounds'] == []
    assert detail['pending_trace_rounds'] == [{'round': 0, 'traces': 2, 'live': True}]
    listing = server.api_traces('demo', 0)
    assert [(t['task_id'], t['trial'], t['score']) for t in listing['tasks']] == [
        ('group/q', 1, 0), ('group/q', 2, 1)]
    assert server.api_trace('demo', 0, name)['events'][0]['text'] == 'saved'
    assert server.api_trace('demo', 0, name)['score'] == 1
    assert server.api_trace('demo', 0, 'group/../' + name) is None
    assert server.api_trace('demo', 0, '../group/q.json') is None
    monkeypatch.setattr(server, 'live_drivers', lambda: {})
    assert server.api_run('demo')['pending_trace_rounds'] == [{'round': 0, 'traces': 2, 'live': False}]
    assert server.api_traces('demo', 0)['count'] == 2


def test_trace_source_switches_once_at_publication(tmp_path, monkeypatch):
    run = tmp_path / 'demo'
    monkeypatch.setattr(server, 'RUNS', tmp_path)
    partial = run / 'progress/round-0/traces'
    final = run / 'round0_traces'
    partial.mkdir(parents=True)
    final.mkdir()
    (run / 'run_meta.json').write_text('{"trials":1}')
    (partial / 'a.trial1.jsonl').write_text('{"step":0,"reply":"live"}\n')
    (final / 'a.jsonl').write_text('{"step":0,"reply":"archived"}\n')
    assert [t['name'] for t in server.api_traces('demo', 0)['tasks']] == ['a.trial1.jsonl']
    (run / 'curve.jsonl').write_text('{"round":0,"score":1,"per_task":{"a":1}}\n')
    result = server.api_run('demo')
    assert result['pending_trace_rounds'] == []
    assert result['rounds'][0]['traces'] == 1
    assert [t['name'] for t in server.api_traces('demo', 0)['tasks']] == ['a.jsonl']
    archived = server.api_trace('demo', 0, 'a.jsonl')
    assert archived['score'] == 1
    # The browser can still hold the live picker while the archive is published.
    assert server.api_trace('demo', 0, 'a.trial1.jsonl') == archived
    assert server.api_trace('demo', 0, 'a.trial2.jsonl') is None
    assert server.api_trace('demo', 0, '../a.trial1.jsonl') is None
    assert server.api_trace('demo', 1, 'a.trial1.jsonl') is None
    (run / 'run_meta.json').write_text('{"trials":2}')
    assert server.api_trace('demo', 0, 'a.trial1.jsonl') is None


def test_archived_trials_keep_individual_scores_and_count_the_last_trace_once(tmp_path, monkeypatch):
    monkeypatch.setattr(server, 'RUNS', tmp_path)
    run = tmp_path / 'demo'
    traces = run / 'round0_traces/group'
    receipts = run / 'verdicts/round-0/group'
    traces.mkdir(parents=True)
    receipts.mkdir(parents=True)
    for i in (1, 2):
        (traces / f'q.trial{i}.jsonl').write_text(json.dumps({'reply': str(i)}) + '\n')
    (traces / 'q.jsonl').write_bytes((traces / 'q.trial2.jsonl').read_bytes())
    assert server.api_run('demo')['pending_trace_rounds'][0]['traces'] == 2
    trials = [{'score': 0, 'kind': 'fail', 'detail': 'first'}, {'score': 1, 'kind': 'pass', 'detail': 'last'}]
    receipt = {'score': 0.5, 'detail': 'last', 'trials': trials, 'trial_scores': [0, 1]}
    (receipts / 'q.json').write_text(json.dumps(receipt))
    point = {'round': 0, 'score': 0.5, 'per_task': {'group/q': 0.5}, 'per_task_trials': {'group/q': [0, 1]}}
    (run / 'curve.jsonl').write_text(json.dumps(point) + '\n')

    result = server.api_run('demo')
    assert result['row']['progress']['done'] == result['rounds'][0]['traces'] == 2
    assert server.api_round('demo', 0)['traces'] == 2
    listing = server.api_traces('demo', 0)
    assert listing['count'] == 2
    for i, task in enumerate(listing['tasks'], 1):
        detail = server.api_trace('demo', 0, task['name'])
        assert task['trial'] == detail['trial'] == i
        assert task['score'] == detail['score'] == trials[i - 1]['score']
        assert task['detail'] == detail['detail'] == trials[i - 1]['detail']
        assert detail['verdict_kind'] == trials[i - 1]['kind']
    compat = server.api_trace('demo', 0, 'group/q.jsonl')
    assert (compat['trial'], compat['score']) == (2, 1)
    assert result['rounds'][0]['score'] == 0.5
    # Even with inconsistent metadata a missing trial 1 cannot use trial 2.
    (run / 'run_meta.json').write_text('{"trials":1}')
    (traces / 'q.trial1.jsonl').unlink()
    assert server.api_trace('demo', 0, 'group/q.trial1.jsonl') is None


def test_missing_trial_scores_never_use_the_task_average(tmp_path, monkeypatch):
    monkeypatch.setattr(server, 'RUNS', tmp_path)
    run = tmp_path / 'demo'
    folder = run / 'round0_traces'
    folder.mkdir(parents=True)
    (folder / 'q.trial1.jsonl').touch()
    (folder / 'q.trial2.jsonl').touch()
    point = {'round': 0, 'per_task': {'q': 0.5}}
    for scores, expected in ((None, [None, None]), ([0, None], [0, None]), ([1], [1, None])):
        point['per_task_trials'] = {'q': scores}
        (run / 'curve.jsonl').write_text(json.dumps(point) + '\n')
        rows = server.api_traces('demo', 0)['tasks']
        assert [row['score'] for row in rows] == expected
        assert [server.api_trace('demo', 0, row['name'])['score'] for row in rows] == expected


def test_trace_lookup_rejects_links_and_non_trace_files(tmp_path, monkeypatch):
    run = tmp_path / 'demo'
    monkeypatch.setattr(server, 'RUNS', tmp_path)
    folder = run / 'progress/round-1/traces'
    folder.mkdir(parents=True)
    outside = tmp_path / 'outside'
    outside.mkdir()
    (outside / 'other.jsonl').write_text('{}\n')
    (folder / 'private.json').write_text('{}')
    assert server.api_trace('demo', 1, 'private.json') is None
    try:
        (folder / 'link').symlink_to(outside, target_is_directory=True)
        (folder / 'task.jsonl').symlink_to(outside / 'other.jsonl')
    except OSError as error:
        import pytest
        pytest.skip(f'Symlinks unavailable: {error}')
    assert server.api_trace('demo', 1, 'link/other.jsonl') is None
    assert server.api_trace('demo', 1, 'task.jsonl') is None
    assert server.api_traces('demo', 1) is None
    assert server.api_run('demo')['pending_trace_rounds'] == []
