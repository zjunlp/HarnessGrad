"""Loopback checks of the persisted customization records wired into Console."""

import json
import os
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest

from console.customization import workflow
from console.customization.workflow import _control_path
from harnessgrad.customization.workflow import evaluation
from harnessgrad.customization.workflow.pi_activity import PiActivity
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.customization.workflow.store import atomic, lock
from test_console_domain_workflow import console, request
from test_domain_customization import fixture_config, fixture_questions


_SECRET = 'private-model-key-fixture'
_ASSIGNMENT = f'Build a varied question set. Operator credential: {_SECRET}'


@pytest.fixture
def run(console, tmp_path, offline_pi_runtime):
    port, roots = console
    root = roots / ('1' * 32)
    flow = Workflow(root, env={
        'HG_AGENT_BACKEND': 'mock',
        'HG_PLUGIN_CATALOG_OFFLINE': '1',
        'HG_CUSTOMIZATION_MODEL': 'saved-workflow-model',
        'HG_CUSTOMIZATION_API_KEY': _SECRET,
    })
    flow.initialize(fixture_config(tmp_path))
    for jid in flow.store.read()['work']:
        flow.jobs.launch(jid)
    flow.jobs.join()
    control = _control_path(root)
    atomic(control / 'command.json', {
        'action': 'run', 'status': 'completed', 'title': 'Offline records fixture',
    })
    (control / 'controller.lock').touch()
    return port, flow


def _path(flow):
    return f'/api/domain/{flow.root.name}'


def _get(port, path):
    status, result = request(port, 'GET', path)
    assert status == 200, result
    return result


def _record(port, flow, section, **query):
    return _get(port, _path(flow) + '/records?' + urlencode({'section': section, **query}))


def _block(record, title):
    return next(block for block in record['blocks']
                if block['label'] == title or isinstance(block['label'], dict) and block['label'].get('en') == title)


def _links(record):
    return {(item['section'], item['id']) for item in record['links']}


def test_detail_and_summary_track_live_work_without_exposing_arguments(run):
    port, flow = run
    job_id = '2' * 32
    with flow.change() as state:
        state.update(stage='build', running_since=10.0)
        state['work'][job_id] = {
            'id': job_id, 'kind': 'build', 'parent': 'main', 'status': 'running',
            'created_at': 11.0, 'started_at': 12.0, 'inputs': {'task': _ASSIGNMENT},
        }
        state['drafts']['example'] = {'state': 'draft'}

    control = _control_path(flow.root)
    path = _path(flow)
    atomic(control / 'command.json', {'action': 'run', 'status': 'running', 'title': 'Offline records fixture'})
    with lock(control / 'controller.lock'), PiActivity(flow.root / 'jobs' / job_id, 'build', flow.env) as activity:
        activity.event({'type': 'agent_start'})
        detail = _get(port, path)
        assert detail['runner'] == 'pi' and detail['active']
        assert detail['insights']['drafts'] == {'draft': 1}
        assert detail['insights']['running_since'] == 10.0
        job, = detail['insights']['active_jobs']
        assert (job['id'], job['kind'], job['action']) == (job_id, 'build', 'agent')
        assert 'Build a varied question set' not in json.dumps(detail)

        activity.event({'type': 'turn_start'})
        summary = _get(port, path + '/summary')
        assert summary['detail_revision'] == detail['detail_revision']
        current, = summary['insights']['active_jobs']
        assert current['action'] == 'model'
        assert not {'inputs', 'result', 'blocks'} & current.keys()

        activity.event({'type': 'message_end', 'message': {
            'role': 'assistant', 'stopReason': 'stop',
            'content': [{'type': 'text', 'text': 'Draft plan submitted.'},
                        {'type': 'thinking', 'thinking': 'synthetic hidden reasoning'}],
            'usage': {'input': 6, 'output': 2, 'cacheRead': 3, 'cacheWrite': 0},
        }})
        activity.event({'type': 'agent_settled'})
        entries = _get(port, path + '/activity')['events']
        reply, = [entry for entry in entries if entry['fields'].get('operation') == 'message_end']
        artifact_id = reply['fields']['artifact_id']
        assert reply['job'] == job_id
        event = _record(port, flow, 'event', id=artifact_id)
        assert _links(event) == {('activity', job_id)}
        assert _block(event, 'Public reply')['text'] == 'Draft plan submitted.'
        assert 'synthetic hidden reasoning' not in json.dumps(event)
        history = _block(_record(port, flow, 'activity', id=job_id), 'Actions and outputs')['rows']
        assert ('event', artifact_id) in {(target['section'], target['id']) for target, *_ in history}
        usage = _block(_record(port, flow, 'overview', id='usage'), 'Pi model usage')['rows']
        assert len(usage) == 1 and usage[0][1:] == [1, 1, 9, 2]

    assert _get(port, path + '/summary')['insights']['active_jobs'] == []


def test_record_links_config_and_validation_use_the_real_workflow_receipts(run, monkeypatch):
    port, flow = run
    train, validation = fixture_questions(2)
    score_answer = validation['turns'][0]['scoring']['answers'][0]
    builder = 'fixture-builder'

    def offline_measure(root, kind, payload, *, env, pause_requested, progress, job_id):
        assert kind == 'measure'

        def actor(*args, **kwargs):
            return {'answer': score_answer, 'exit_code': 0, 'trace': 'private evaluation trace', 'verdict': {}}

        return evaluation.execution.measure(payload, run_root=root, progress=progress,
                                            pause_requested=pause_requested, actor=actor)

    monkeypatch.setattr(evaluation, '_run_isolated', offline_measure)
    with flow.change() as state:
        state['dataset'] = {'train': [train], 'validation': [validation]}
        state['work'][builder] = {
            'id': builder, 'kind': 'build', 'status': 'completed', 'parent': 'main',
            'created_at': 1.0, 'inputs': {'task': _ASSIGNMENT},
        }
        flow.jobs.ops.cases.record_plan(state, builder, ['reverse'], 'Distinguish exact outputs from near misses.')
        flow.jobs.ops._record_decision(state, {
            'decision': 'Keep the existing coverage.',
            'basis': 'See https://reader:server-password@records.invalid/report?ticket=query-token#bookmark',
            'job_ids': [builder],
        })
        flow.store.event(state, 'resume_requested', note=f'Retain the fixture. {_SECRET}')
    job = flow.jobs.ops._evaluation_job('validate', {}, 'main')['id']
    flow.jobs.join()
    saved_state = flow.store.read()
    result = saved_state['work'][job]
    assert result['status'] == 'completed', result.get('error')

    detail = _get(port, _path(flow))
    assert detail['data_counts'] == {'train': 1, 'validation': 1}
    assert detail['validation'] == {'score': 1.0, 'count': 1}
    assert score_answer not in json.dumps(detail)

    config = _record(port, flow, 'overview', id='config')
    settings = {label if isinstance(label, str) else label['en']: value
                for label, value in _block(config, 'Run settings')['rows']}
    assert settings['Pi'] == 'fixture'
    assert settings['Workflow model'] == 'saved-workflow-model'
    assert settings['Trials per task'] == 1 and settings['Target'] == 1.0
    assert _block(config, 'Resume instructions')['text'] == 'Retain the fixture. [redacted]'

    plan = _record(port, flow, 'overview', id='plan')
    assert plan['version'] == 1 and _links(plan) == {('activity', builder)}
    assert _block(plan, 'Coverage and current question bank')['rows'] == [['reverse', True, 1, 1, 1, 1]]
    version_link = _block(plan, 'Plan history')['rows'][0][0]
    assert _record(port, flow, version_link['section'], id=version_link['id'])['version'] == plan['version']

    rows = _record(port, flow, 'activity', page=1)['rows']
    assert {item['id'] for item in rows} >= {builder, job}
    decision_entry, = [entry for entry in _get(port, _path(flow) + '/activity')['events']
                       if entry['event'] == 'decision_recorded']
    decision = _record(port, flow, 'event', id=decision_entry['fields']['artifact_id'])
    assert decision['title'] == 'Keep the existing coverage.'
    assert _links(decision) == {('activity', builder)}
    assert _block(decision, 'Basis')['text'] == 'See https://records.invalid/report'
    assert _record(port, flow, 'activity', id=builder)['subtitle'].endswith('[redacted]')
    assert ('evaluation', job) in _links(_record(port, flow, 'activity', id=job))

    listing = _record(port, flow, 'evaluation', page=1)
    item, = listing['rows']
    assert item['id'] == job and item['status'] == 'completed'
    assert listing['next_page'] is None
    summary = _record(port, flow, 'evaluation', id=job)
    assert _links(summary) == {('activity', job)}
    case_link = _block(summary, 'Case results')['rows'][0][0]
    case = _record(port, flow, case_link['section'], id=case_link['id'])
    assert _block(case, 'Submitted answer')['text'] == score_answer
    assert ('tasks', validation['id']) in _links(case)
    task = _record(port, flow, 'tasks', id=validation['id'])
    evaluation_links = [target for target, in _block(task, 'Evaluation results')['rows']]
    assert [(target['section'], target['id']) for target in evaluation_links] == [
        (case_link['section'], case_link['id'])]
    assert score_answer not in json.dumps(listing)
    wire = json.dumps([detail, config, plan, rows, decision, listing, summary, case, task])
    for omitted in (_SECRET, str(flow.root), 'server-password', 'query-token', 'bookmark', 'private evaluation trace'):
        assert omitted not in wire
    assert workflow._record_state(flow.root) == saved_state


def test_records_route_rejects_bad_queries_and_pages_activity(run):
    port, flow = run
    path = _path(flow) + '/records'
    for query in ('', 'section=overview&page=1', 'section=activity&page=0',
                  'section=activity&page=1&id=main', 'section=activity&section=tasks&page=1',
                  'section=event&id=..%2Fstate.json', 'section=activity&page=01',
                  'section=activity&page=1&q=one&q=two', 'section=tasks&page=1&unknown=1',
                  'section=tasks&revision_of=..%2Fstate.json', 'section=tasks&revision_of=main&page=1',
                  'section=sources&revision_of=a', 'section=tasks&id=main&q=term'):
        assert request(port, 'GET', path + '?' + query)[0] == 400, query
    assert request(port, 'GET', path + '?section=overview&id=absent')[0] == 404
    assert request(port, 'GET', '/api/domain/' + '9' * 32 + '/records?section=activity&page=1')[0] == 404
    assert request(port, 'GET', path + '?section=activity&page=1',
                   headers={'Origin': 'https://cross-site.invalid'})[0] == 403

    with flow.change() as state:
        for n in range(23):
            key = f'fixture-build-{n:02d}'
            state['work'][key] = {'id': key, 'kind': 'build', 'status': 'completed', 'created_at': n}
    first = _record(port, flow, 'activity', page=1)
    second = _record(port, flow, 'activity', page=first['next_page'])
    assert (first['next_page'], len(first['rows']), second['next_page']) == (2, 20, None)
    assert [item['id'] for item in first['rows'] + second['rows'] if item['kind'] == 'build'] == [
        f'fixture-build-{n:02d}' for n in reversed(range(23))]


def test_run_records_redact_server_and_saved_model_secrets(run, monkeypatch):
    from console import server

    port, flow = run
    process_key, file_key, saved_key, inherited_key = (
        'process-profile-fixture', 'dotenv-profile-fixture', 'saved-profile-fixture', 'inherited-profile-fixture')
    monkeypatch.setenv('HG_CUSTOMIZATION_API_KEY', process_key)
    with open(os.environ['HG_CONSOLE_DOMAIN_ENV_FILE'], 'w', encoding='utf-8') as env_file:
        env_file.write(f'HG_CUSTOMIZATION_API_KEY={file_key}\nHG_CUSTOMIZATION_JUDGE_API_KEY={inherited_key}\n')
    server.save_settings({
        'customization': {'base_url': 'https://fixture.invalid/v1', 'model': 'fixture-model', 'api_key': saved_key},
        'domain_judge': {'mode': 'inherit'},
    })

    job_id = 'synthetic-redaction-job'
    text = f'Credential fixture markers {process_key}, {file_key}, {saved_key}, {inherited_key}.'
    with flow.change() as state:
        state['work'][job_id] = {'id': job_id, 'kind': 'build', 'status': 'completed', 'created_at': 30.0,
                                 'inputs': {'task': text}}
    response = _record(port, flow, 'activity', id=job_id)
    assert response['subtitle'] == 'Credential fixture markers [redacted], [redacted], [redacted], [redacted].'
    listing = _record(port, flow, 'activity', page=1, q='Credential fixture markers')
    assert [row['subtitle'] for row in listing['rows']] == [response['subtitle']]
    assert _record(port, flow, 'activity', page=1, q=file_key)['rows'] == []


def test_records_filter_before_paging_and_include_facets_from_the_full_section(run):
    port, flow = run
    with flow.change() as state:
        for n in range(25):
            case_id = f'case-{n:02d}'
            state['drafts'][case_id] = {
                'row': {'turns': [{'prompt': f'海洋测量 by tide gauge {n}\nPrivate second line'}],
                        'category': '潮位' if n < 24 else '海温'},
                'purpose': 'train' if n < 22 else 'validation',
                'state': 'draft' if n != 24 else 'approved',
                'version': 'v1', 'revision': 1,
            }
    first = _record(port, flow, 'tasks', page=1)
    assert first['total'] == 25
    assert '海温' not in {row['category'] for row in first['rows']}
    filters = {'q': '  TIDE GAUGE ', 'purpose': 'train', 'category': '潮位', 'status': 'draft'}
    filtered = _record(port, flow, 'tasks', page=1, **filters)
    second = _record(port, flow, 'tasks', page=2, **filters)
    assert filtered['facets'] == first['facets'] == second['facets'] == {
        'category': ['海温', '潮位'], 'kind': [], 'purpose': ['train', 'validation'],
        'status': ['approved', 'draft'],
    }
    assert filtered['total'] == second['total'] == 22
    assert filtered['next_page'] == 2
    assert [row['id'] for row in second['rows']] == ['case-20', 'case-21']
    assert second['next_page'] is None
    assert _record(port, flow, 'tasks', page=1, q='海洋测量', category='海温')['total'] == 1
    assert _record(port, flow, 'tasks', page=1, q='Private second line')['total'] == 0


def test_records_searches_redacted_metadata_and_keeps_both_languages(run):
    port, flow = run
    with flow.change() as state:
        state['sources'] = [
            {'id': 'source-a',
             'title': _ASSIGNMENT + ' See https://reader:server-password@docs.invalid/tide?token=query-token',
             'origin': 'https://docs.invalid/tide'},
            {'id': 'source-b', 'title': 'Second source'},
        ]
        state['drafts']['case-a'] = {
            'row': {'turns': [{'prompt': 'Describe the tide'}], 'sources': ['source-a']},
            'purpose': 'train', 'state': 'draft',
        }

    filtered = _record(port, flow, 'sources', page=1, purpose='cited', kind='fetch', q='DOCS.INVALID')
    assert [row['id'] for row in filtered['rows']] == ['source-a']
    assert _SECRET not in json.dumps(filtered)
    assert filtered['facets']['purpose'] == ['cited']
    for phrase in ('引用题目 1 道', '1 citing case'):
        assert _record(port, flow, 'sources', page=1, q=phrase, purpose='cited')['total'] == 1
    for secret in (_SECRET, 'server-password', 'query-token'):
        assert _record(port, flow, 'sources', page=1, q=secret)['total'] == 0


def test_source_list_counts_one_acquired_reference_without_reading_artifacts(run, monkeypatch):
    from console.customization import records

    port, flow = run

    safe_open = records.safe_open
    reads = []

    def observe_read(root, relative):
        reads.append(relative)
        return safe_open(root, relative)

    monkeypatch.setattr(records, 'safe_open', observe_read)
    with flow.change() as state:
        declaration = {'id': 'tide-guide', 'url': 'https://docs.invalid/tide', 'title': 'Tide guide'}
        state['added_references'] = [declaration]
        state['sources'] = [dict(declaration, origin=declaration['url'])]
        state['work']['reference-job'] = {
            'id': 'reference-job', 'kind': 'reference', 'status': 'completed',
            'inputs': {'source': declaration}, 'result': {'source_id': 'tide-guide'},
        }
    references = _record(port, flow, 'sources', page=1, kind='reference', q='Tide guide')
    assert references['total'] == 1
    assert [(row['id'], row['status']) for row in references['rows']] == [('tide-guide', 'acquired')]
    assert reads == ['state.json']


def test_records_reads_latest_case_revision_independent_of_page(run):
    port, flow = run
    with flow.change() as state:
        for n in range(21):
            state['drafts'][f'case-{n:02d}'] = {
                'row': {'turns': [{'prompt': 'Fixture question'}]}, 'purpose': 'train',
                'state': 'draft', 'version': 'v1', 'revision': 1,
            }
        state['dataset'] = {'train': [{'id': 'imported', 'turns': []}], 'validation': []}

    assert 'case-20' not in {row['id'] for row in _record(port, flow, 'tasks', page=1)['rows']}
    assert _record(port, flow, 'tasks', revision_of='case-20') == {'latest_version': 1}
    assert _record(port, flow, 'tasks', revision_of='imported') == {'latest_version': None}
    with flow.change() as state:
        state['drafts']['case-20'].update(version='v2', revision=2)
    assert _record(port, flow, 'tasks', revision_of='case-20') == {'latest_version': 2}
    assert request(port, 'GET', _path(flow) + '/records?section=tasks&revision_of=missing')[0] == 404


def test_records_cache_reuses_a_read_only_snapshot_and_reloads_on_state_changes(run, monkeypatch):
    port, flow = run
    job_id = 'cache-fixture-job'
    with flow.change() as state:
        state['work'][job_id] = {'id': job_id, 'kind': 'build', 'status': 'queued', 'created_at': 1}
    decodes = []

    def tracked_decode(value):
        decodes.append(len(value))
        return json.loads(value)

    monkeypatch.setattr(workflow, 'json', SimpleNamespace(loads=tracked_decode))
    monkeypatch.setattr(workflow, '_record_state_cache', None)
    state_path = flow.root / 'state.json'
    path_data = state_path.read_bytes()
    assert _record(port, flow, 'activity', id=job_id)['status'] == 'queued'
    assert _record(port, flow, 'activity', page=1)['rows']
    assert _record(port, flow, 'overview', id='config')['blocks']
    snapshot = workflow._record_state(flow.root)
    assert snapshot is workflow._record_state(flow.root)
    assert snapshot == json.loads(path_data)
    assert len(decodes) == 1

    original = state_path.stat()
    modified = path_data.replace(b'"status": "queued"', b'"status": "paused"')
    assert modified != path_data and len(modified) == len(path_data)
    state_path.write_bytes(modified)
    os.utime(state_path, ns=(original.st_atime_ns, original.st_mtime_ns))
    assert _record(port, flow, 'activity', id=job_id)['status'] == 'paused'
    assert len(decodes) == 2

    with flow.change() as state:
        state['work'][job_id]['status'] = 'running'
    assert state_path.stat().st_ino != original.st_ino
    assert _record(port, flow, 'activity', id=job_id)['status'] == 'running'
    assert len(decodes) == 3

    copied = state_path.with_suffix('.old')
    state_path.rename(copied)
    state_path.symlink_to(copied)
    url = _path(flow) + '/records?section=activity&id=' + job_id
    assert request(port, 'GET', url)[0] == 503
    assert len(decodes) == 3


def test_records_state_cache_retains_only_the_last_snapshot(tmp_path, monkeypatch):
    decodes = []

    def tracked_decode(value):
        decodes.append(value)
        return json.loads(value)

    monkeypatch.setattr(workflow, 'json', SimpleNamespace(loads=tracked_decode))
    monkeypatch.setattr(workflow, '_record_state_cache', None)
    one, other = (tmp_path / name for name in ('first', 'second'))
    atomic(one / 'state.json', {'goal': 'first'})
    atomic(other / 'state.json', {'goal': 'second'})
    assert workflow._record_state(one) is workflow._record_state(one)
    assert len(decodes) == 1
    assert workflow._record_state(other) is workflow._record_state(other)
    assert len(decodes) == 2
    assert workflow._record_state(one)['goal'] == 'first'
    assert len(decodes) == 3
