"""Evidence handoff through the host's role-scoped Pi tools and durable run state."""
import json
from threading import Event
from unittest.mock import Mock

import pytest

from harnessgrad.customization.workflow import evaluation
from harnessgrad.customization.workflow.contracts import ToolError, digest
from harnessgrad.customization.workflow.research import SEARCH_URL_ENV
from harnessgrad.customization.workflow.research.config import SEARCH_ENGINE_ENV, SEARCH_KEY_ENV, SEARCH_PROVIDER_ENV
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.customization.workflow.runs import jobs
from harnessgrad.customization.workflow.store import atomic
from harnessgrad.customization.workflow.web_sources import ResearchSources

from test_domain_customization import fixture_config, fixture_questions


@pytest.fixture
def builder(tmp_path, offline_pi_runtime):
    config = fixture_config(tmp_path)
    config['sources'] = []
    flow = Workflow(tmp_path / 'run', env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    config['plugins'] = {'available': [], 'library': str(tmp_path / 'library')}
    flow.initialize(config)
    original = tmp_path / 'readings.csv'
    original.write_text('Station,Depth\nOne,32\n')
    source = ResearchSources(flow.root).snapshot(original)
    with flow.change() as state:
        state['sources'].append({**source, 'id': 'depth-table'})
        state['sources'].append({'id': 'other', 'title': 'Unrelated source', 'text': 'Unrelated text.'})
    workspace = flow.root / 'jobs' / 'builder' / 'workspace'
    workspace.mkdir(parents=True)
    tools = flow.jobs.ops.tools({'id': 'builder'}, 'build', workspace, {'depth-table'})
    return flow, workspace, tools


def test_declared_research_tools_follow_role_and_search_configuration(tmp_path):
    flow = Workflow(tmp_path / 'run', env={})

    def advertised(role):
        return flow.jobs.ops.tools({'id': role}, role, tmp_path, set()).keys()

    assert 'search_web' not in advertised('build')
    assert 'fetch_source' in advertised('build')
    flow.env[SEARCH_URL_ENV] = 'https://search.example'
    research_tools = {'search_web', 'fetch_source', 'register_evidence'}
    for role in ('build', 'improve'):
        assert research_tools <= advertised(role)
    for role in ('main', 'verify', 'solve', 'finish'):
        assert research_tools.isdisjoint(advertised(role))
    assert 'read_source' in advertised('verify')


def test_search_jobs_reuse_only_the_same_provider_and_engine(builder, monkeypatch):
    flow, workspace, _ = builder
    flow.env.update({SEARCH_PROVIDER_ENV: 'zhipu', SEARCH_KEY_ENV: 'offline-test-search-key'})
    tools = flow.jobs.ops.tools({'id': 'builder'}, 'build', workspace, set())
    saved = []

    def search(kind, inputs, **kwargs):
        assert kind == 'search'
        saved.append(inputs)
        return {'query': inputs['query'], 'results': [], **inputs['search_service']}

    monkeypatch.setattr(jobs, 'research_job', search)
    args = {'query': 'local datum'}
    basic = tools['search_web'].handler(args)
    same = tools['search_web'].handler(args)
    flow.env[SEARCH_ENGINE_ENV] = 'search_pro_quark'
    quark = tools['search_web'].handler(args)
    assert basic['status'] == same['status'] == quark['status'] == 'completed'
    assert basic['id'] == same['id'] != quark['id']
    assert [row['search_service'] for row in saved] == [
        {'provider': 'zhipu', 'engine': 'search_std'}, {'provider': 'zhipu', 'engine': 'search_pro_quark'},
    ]
    assert flow.env[SEARCH_KEY_ENV] not in json.dumps(flow.store.read())


def test_improvement_mount_and_tools_share_source_partition(builder, monkeypatch):
    flow, workspace, build_tools = builder
    build_workspace = workspace
    workspace = workspace.parent.parent / 'improver' / 'workspace'
    workspace.mkdir(parents=True)
    # Sentinels represent independent sources and known provenance chains.
    train, validation, draft = fixture_questions(3)
    train['sources'] = ['training-derived', 'mixed', 'shared']
    train['source_locations'] = {'training-derived': [{'locator': 'content', 'quote': 'Visible quotation'}],
                                 'mixed': [{'locator': 'content', 'quote': 'Restricted quotation'}]}
    train['evidence'] = 'Description that mixes visible and restricted material'
    validation['sources'] = ['validation-derived', 'shared']
    draft['sources'] = ['unpublished']
    source_rows = {'provided': [], 'added': [], 'shared': [], 'training-base': [],
                   'training-derived': ['training-base'], 'validation-base': [],
                   'validation-derived': ['validation-base'], 'mixed': ['validation-base'],
                   'unpublished': [], 'earlier-draft': [], 'unrelated': []}
    entry = {'id': 'improver', 'kind': 'improve', 'inputs': {'task': 'Improve fixture'},
             'status': 'running', 'parent': 'main'}
    with flow.change() as state:
        state['work'][entry['id']] = entry
        state['work']['other-session'] = {**entry, 'id': 'other-session'}
        state['work']['old-fetch'] = {'id': 'old-fetch', 'kind': 'fetch', 'parent': entry['id'],
                                      'status': 'completed', 'result': {'source_id': 'validation-derived'}}
        state['config']['sources'] = [{'id': 'provided'}, {'id': 'shared'}]
        state['added_references'] = [{'id': 'added'}]
        state['sources'].extend({'id': name, 'title': name, 'text': 'fixture ' + name,
                                 'provenance': {'source_ids': parents}}
                                for name, parents in source_rows.items())
        state['dataset'] = {'train': [train], 'validation': [validation]}
        state['drafts'] = {draft['id']: {'state': 'approved', 'purpose': 'train', 'row': draft},
                           train['id']: {'state': 'published', 'purpose': 'train',
                                         'row': {**train, 'evidence': 'pre-review wording'}}}
        state['draft_history'] = {draft['id']: [{'purpose': 'validation', 'sources': ['earlier-draft']}]}
        state['train_binding'] = evaluation.measure_spec(flow.root, state, 'train', state['current'], env=flow.env)
        state['train_measurements'] = {train['id']: [{'identity': 'fixture-trial', 'status': 'scored',
            'score': 1.0, 'trial': 0, 'sample': 'formal', 'question_sha256': digest(train),
            'candidate_sha256': state['current']['sha256'], 'turns': [{'score': 1.0, 'answer': 'answer'}]}]}
    (workspace.parent / 'sources' / 'validation-derived').mkdir(parents=True)
    stale = workspace.parent / 'improvement-sources' / 'unpublished'
    stale.mkdir(parents=True)
    (stale / 'content.txt').write_text('Stale projection')

    ops = flow.jobs.ops
    mounts, assignment, visible = ops.inputs(entry, 'improve', workspace, flow.store.read())
    assert visible == {'provided', 'added', 'training-base', 'training-derived'}
    assert set(json.loads(assignment.split('\n', 1)[1])['sources']) == visible
    assert {path.name for path in mounts['/sources'].iterdir()} == visible
    feedback, = json.loads((mounts['/inputs'] / 'training.json').read_text())
    assert feedback['question']['turns'] == train['turns']
    assert feedback['question']['sources'] == ['training-derived']
    assert feedback['question']['source_locations'] == {'training-derived': train['source_locations']['training-derived']}
    assert 'evidence' not in feedback['question']
    persisted = flow.store.read()
    assert persisted['dataset']['train'] == [train]
    original, = evaluation.training_feedback(persisted, {'binding': persisted['train_binding'],
                                                          'measurements': persisted['train_measurements']})
    assert feedback['trials'] == original['trials']
    tools = ops.tools(entry, 'improve', workspace, visible)
    for source_id in source_rows:
        args = {'source_id': source_id, 'locator': 'content'}
        if source_id in visible:
            assert tools['read_source'].handler(args)['text'] == 'fixture ' + source_id
        else:
            with pytest.raises(ToolError, match='outside this session'):
                tools['read_source'].handler(args)
    assert 'result' not in tools['get_jobs'].handler({'ids': ['old-fetch']})['jobs'][0]

    def fetch(kind, args, **kwargs):
        assert kind == 'fetch'
        return {'source': {'id': 'validation-derived', 'title': 'New public data', 'text': 'Fresh downloads'},
                'result': {'source_id': 'validation-derived'}}

    monkeypatch.setattr(jobs, 'research_job', fetch)
    receipt = tools['fetch_source'].handler({'url': 'https://public.example/notes'})
    assert receipt['status'] == 'completed'
    source_id = receipt['result']['source_id']
    assert source_id != 'validation-derived'
    assert (mounts['/sources'] / source_id / 'content.txt').read_text() == 'Fresh downloads'
    assert tools['read_source'].handler({'source_id': source_id, 'locator': 'content'})['text'] == 'Fresh downloads'
    registered = {source['id']: source for source in flow.store.read()['sources']}
    assert registered['validation-derived']['text'] == 'fixture validation-derived'
    other = ops.tools({'id': 'other-session'}, 'improve', workspace, set())
    with pytest.raises(ToolError, match='outside this session'):
        other['read_source'].handler({'source_id': source_id})
    (workspace / 'analysis.txt').write_text('A training error counts as one observation.')
    notes = tools['register_evidence'].handler({'source_ids': [source_id], 'path': 'analysis.txt',
                                               'method': 'Summarize training errors'})
    assert tools['read_source'].handler({'source_id': notes['source_id']})['source_id'] == notes['source_id']
    with pytest.raises(ToolError, match='outside this session'):
        other['read_source'].handler({'source_id': notes['source_id']})

    parallel = {**train, 'id': 'parallel', 'family': 'independent-family', 'sources': ['unrelated'],
                'source_locations': {}}
    path = build_workspace / 'case.json'
    atomic(path, parallel)
    assert build_tools['submit_case'].handler({'path': 'case.json', 'purpose': 'validation'})['id'] == 'parallel'
    atomic(path, {**parallel, 'id': 'would-restrict', 'sources': ['training-base']})
    with pytest.raises(ToolError, match='restrict sources in an active improvement session'):
        build_tools['submit_case'].handler({'path': 'case.json', 'purpose': 'validation'})
    assert 'would-restrict' not in flow.store.read()['drafts']
    with flow.change() as state:
        state['work'][entry['id']]['status'] = 'paused'
        state['work']['other-session']['status'] = 'completed'
    with pytest.raises(ToolError, match='restrict sources in an active improvement session'):
        build_tools['submit_case'].handler({'path': 'case.json', 'purpose': 'validation'})
    with flow.change() as state:
        state['work'][entry['id']]['status'] = 'completed'
    assert build_tools['submit_case'].handler({'path': 'case.json', 'purpose': 'validation'})['id'] == 'would-restrict'


@pytest.mark.parametrize('tool_name,arguments', [
    ('search_web', {'query': 'tide datum'}),
    ('fetch_source', {'url': 'https://data.example/tides'}),
])
def test_research_returns_fast_results_or_leaves_one_background_job(builder, monkeypatch, tool_name, arguments):
    flow, workspace, _ = builder
    flow.env[SEARCH_URL_ENV] = 'https://search.example'
    tools = flow.jobs.ops.tools({'id': 'builder'}, 'build', workspace, set())
    release = Event()
    calls = []

    def research(kind, inputs, **kwargs):
        calls.append(inputs)
        assert release.wait(5)
        if kind == 'search':
            return {'query': inputs['query'], 'results': [{'url': 'https://data.example/tides'}]}
        source = {'id': 'tides', 'text': 'Levels in meters', 'title': 'Tide table'}
        return {'source': source, 'result': {'source_id': source['id']}}

    monkeypatch.setattr(jobs, 'research_job', research)
    wait = Mock(wraps=flow.jobs.wait_jobs)
    monkeypatch.setattr(flow.jobs, 'wait_jobs', wait)
    assert tools[tool_name].schema['properties']['wait_s']['default'] == 5
    request = tools[tool_name].handler
    try:
        pending = request({**arguments, 'wait_s': 0})
        assert pending['status'] in ('queued', 'running')
        assert request({**arguments, 'wait_s': 0.01})['id'] == pending['id']
    finally:
        release.set()
    completed = request(arguments)
    assert [call.kwargs['wait_s'] for call in wait.call_args_list] == [0, 0.01, 5]
    assert completed['id'] == pending['id']
    assert completed['status'] == 'completed' and len(calls) == 1
    if tool_name == 'fetch_source':
        assert completed['result']['path'] == '/sources/tides/content.txt'
        assert tools['read_source'].handler({'source_id': 'tides', 'locator': 'content'})['text'] == 'Levels in meters'
    else:
        assert completed['result']['results'][0]['url'] == 'https://data.example/tides'
    assert flow.jobs._next_results('builder', {completed['id']}) == []


def test_derived_evidence_survives_rejected_revision_and_reaches_independent_review(builder):
    flow, workspace, tools = builder
    (workspace / 'selected.csv').write_text('Depth\n32\n')
    selected = tools['register_evidence'].handler({
        'path': 'selected.csv', 'source_ids': ['depth-table'],
        'method': 'Select the Depth column and the row for Station One.',
    })['source_id']
    (workspace / 'depth.txt').write_text('32\n')
    derived = tools['register_evidence'].handler({
        'path': '/workspace/depth.txt', 'source_ids': [selected],
        'method': 'Export the value as plain text.',
    })['source_id']
    outline = tools['read_source'].handler({'source_id': derived})
    excerpt = tools['read_source'].handler({'source_id': derived, 'locator': outline['sections'][0]['locator']})
    row = {'id': 'depth', 'family': 'station-one', 'category': 'depth',
           'sources': [derived], 'source_locations': {derived: [excerpt['citation']]},
           'evidence': 'Station One is measured at a depth of 32.',
           'turns': [{'prompt': 'Give the depth at Station One.',
                      'scoring': {'kind': 'exact', 'answers': ['32'], 'case_sensitive': True}}]}
    args = {'path': 'case.json', 'purpose': 'train'}
    atomic(workspace / 'case.json', row)
    receipt = tools['submit_case'].handler(args)
    atomic(workspace / 'case.json', {**row, 'sources': ['unknown-source']})
    with pytest.raises(ValueError, match='unknown source'):
        tools['submit_case'].handler(args)

    restored = Workflow(flow.root, env=flow.env)
    state = restored.store.read()
    by_id = {item['id']: item for item in state['sources']}
    original_id = by_id['depth-table']['artifact']['id']
    assert by_id[derived]['provenance']['source_ids'] == [selected]
    assert by_id[derived]['provenance']['artifact_ids'] == [selected, original_id]
    assert by_id[selected]['provenance']['source_ids'] == ['depth-table']
    assert state['drafts']['depth']['row'] == row
    reviewer = flow.root / 'jobs' / 'reviewer' / 'workspace'
    reviewer.mkdir(parents=True)
    entry = {'id': 'reviewer', 'inputs': {'cases': {'depth': receipt['version']}}}
    mounts, _, visible = restored.jobs.ops.inputs(entry, 'verify', reviewer, state)
    assert visible == {derived, selected, 'depth-table'}
    assert {item.name for item in mounts['/sources'].iterdir()} == {derived, selected, original_id}
    assert (mounts['/sources'] / derived / 'depth.txt').read_text() == '32\n'
    review, = json.loads((mounts['/inputs'] / 'review_cases.json').read_text())['cases']
    assert review['source_excerpts'][derived][0]['text'] == '32\n'


def test_registration_rejects_an_origin_replaced_during_archival(builder, monkeypatch):
    flow, workspace, tools = builder
    (workspace / 'depth.txt').write_text('32\n')
    original = ResearchSources.derived

    def replace_origin(archive, *args, **kwargs):
        result = original(archive, *args, **kwargs)
        with flow.change() as state:
            source = next(item for item in state['sources'] if item['id'] == 'depth-table')
            source.update(artifact={'id': 'replacement'})
        return result

    monkeypatch.setattr(ResearchSources, 'derived', replace_origin)
    with pytest.raises(ToolError, match='source changed during archival'):
        tools['register_evidence'].handler({'path': 'depth.txt', 'source_ids': ['depth-table'],
                                            'method': 'Select the first row.'})
    assert not any('provenance' in source for source in flow.store.read()['sources'])


def test_registration_requires_a_visible_origin_and_an_owned_workspace_file(builder, tmp_path):
    _, workspace, tools = builder
    outside = tmp_path / 'outside.csv'
    outside.write_text('outside data')
    (workspace / 'alias').symlink_to(tmp_path, target_is_directory=True)
    register = tools['register_evidence'].handler
    args = {'path': 'alias/outside.csv', 'source_ids': ['depth-table'], 'method': 'Select a row.'}
    with pytest.raises(ToolError, match='symbolic link'):
        register(args)
    with pytest.raises(ToolError, match='available to this session'):
        register({**args, 'source_ids': ['other']})
    with pytest.raises(ToolError, match='outside this session'):
        tools['read_source'].handler({'source_id': 'other'})


def test_reference_retry_preserves_successful_sources_and_only_retries_the_failed_job(tmp_path, offline_pi_runtime):
    flow = Workflow(tmp_path / 'run', env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    config = fixture_config(tmp_path)
    original, = config['sources']
    missing = tmp_path / 'missing.csv'
    config['sources'].append({'id': 'missing', 'path': str(missing)})
    config['plugins'] = {'available': [], 'library': str(tmp_path / 'library')}
    flow.initialize(config)
    for job_id in flow.store.read()['work']:
        flow.jobs.launch(job_id)
    flow.jobs.join()
    state = flow.store.read()
    assert {item['id'] for item in state['sources']} == {original['id']}
    assert [row['id'] for row in state['source_failures']] == ['missing']
    failed, = [work for work in state['work'].values() if work['status'] == 'failed']

    missing.write_text('Station,Depth\nOne,32\n')
    flow.store.request_pause()
    flow.retry_reference('missing', base=tmp_path)
    restored = flow.store.read()
    retry, = [work for work in restored['work'].values() if work.get('retry_of') == failed['id']]
    assert retry['status'] == 'completed'
    assert flow.store.pause_requested()
    assert not restored['source_failures']
    assert len(restored['work']) == 3
    assert {row['id']: row['text'] for row in restored['sources']} == {
        original['id']: original['text'], 'missing': missing.read_text(),
    }
