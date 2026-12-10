"""Tool budgeting and durable, private construction work with offline receipts."""
from pathlib import Path

import pytest

from harnessgrad.customization.workflow import agents, tool_runtime, web_sources
from harnessgrad.customization.workflow.contracts import ToolError
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import lock

from test_domain_customization import fixture_config, fixture_plan, fixture_questions, fixture_scorer_tests
from test_domain_main_repair import ENV
from test_domain_web_research import ModelInput, execute_inline, tool


def test_explicit_web_wait_leaves_the_agent_in_control_of_its_role_budget(monkeypatch):
    now = [100.0]
    monkeypatch.setattr(agents.time, 'monotonic', lambda: now[0])
    url = 'https://example.org/fixture'
    calls = [
        tool('open_url', url=url + '/available'),
        tool('open_url', url=url + '/short', wait_s=1.25),
        tool('open_url', url=url + '/slow', wait_s=2),
        tool('save_draft', scenario_id='scenario-1', question={}),
    ]
    final_reply = {'questions': {}}

    class Client:
        flags = []

        def request_json(self, *, path, body, deadline):
            assert path == 'chat/completions'
            assert deadline == 120
            context = ModelInput(body['messages'], body['tools'])
            if not context.exchanges:
                assert context['batch_time_remaining_s'] == 20
                now[0] += 3
                message = {'role': 'assistant', 'content': None, 'tool_calls': [
                    call.item(str(index)) for index, call in enumerate(calls)]}
                return {'choices': [{'message': message, 'finish_reason': 'tool_calls'}]}, 1
            assert context['batch_time_remaining_s'] == 13
            self.flags = ['result' if 'result' in item else item['error'] for _, item in context.exchanges]
            now[0] += 2
            return {'choices': [{'message': {'role': 'assistant', 'content': '{"questions":{}}'}}]}, 1

    class Tools:
        definitions = [{'name': name, 'parameters': {'type': 'object'}}
                       for name in ('open_url', 'download_file', 'save_draft')]
        timeouts = []

        def call(self, name, arguments, *, timeout):
            self.timeouts.append((name, timeout))
            if arguments.get('url', '').endswith('/available'):
                now[0] += 0.75
                return {'source_id': 'web-fixture'}
            if name == 'save_draft':
                return {'saved': True}
            now[0] += timeout
            raise TimeoutError

    client, tools = Client(), Tools()
    result = agents.invoke('build', {'planned_scenarios': [{'id': 'scenario-1'}]},
                           timeout=20, env=ENV, client=client, tools=tools)

    assert result['reply'] == final_reply
    assert tools.timeouts == [('open_url', 17), ('open_url', 1.25), ('open_url', 2), ('save_draft', 13)]
    assert client.flags[0] == client.flags[-1] == 'result'
    assert all('did not finish in time' in item for item in client.flags[1:3])


def runtime_with_source(tmp_path):
    run = tmp_path / 'run'
    job = run / 'jobs' / 'build-first'
    job.mkdir(parents=True)
    source = tmp_path / 'readings.csv'
    source.write_text('Station,Depth\nOne,32\n')
    original = tool_runtime.ResearchSources(run).snapshot(source)
    context = {'sources': [original], 'goal': 'List the depth at Station One.', 'protocol': {},
               'planned_scenarios': [{'id': 'scenario-1', 'family': 'station-one',
                                      'capability': 'depth', 'task_kind': 'text', 'purpose': 'train'}]}
    runtime = tool_runtime.ToolRuntime(run, job, 'build', web_policy={}, build_context=context,
                                       source_ids=[original['id']])
    runtime.workspace.mkdir(parents=True)
    return run, job, runtime, original


def test_derived_source_and_saved_draft_survive_later_tool_failure_and_reuse(tmp_path):
    run, job, tools, original = runtime_with_source(tmp_path)
    relative = Path('extracted/depth.csv')
    extracted = tools.workspace / relative
    extracted.parent.mkdir()
    extracted.write_text('Depth\n32\n')
    registered = tools.call('register_evidence', {
        'path': relative.as_posix(), 'source_ids': [original['id']],
        'method': 'Selected the Depth column and the row for Station One.',
    }, timeout=5)
    parent_id = registered['source_id']
    followup = tools.workspace / 'depth-value.txt'
    followup.write_text('32\n')
    sid = tools.call('register_evidence', {
        'path': f'/work/{followup.name}', 'source_ids': [parent_id],
        'method': 'Converted the selected Depth cell to plain text.',
    }, timeout=5)['source_id']
    draft = {'sources': [sid], 'source_locations': {sid: [{'locator': 'rows 1–2'}]},
             'evidence': 'Station One is measured at a depth of 32.',
             'turns': [{'prompt': 'Give the depth at Station One.',
                        'scoring': {'kind': 'exact', 'answers': ['32'], 'case_sensitive': True}}]}
    assert tools.call('save_draft', {'scenario_id': 'scenario-1', 'question': draft}, timeout=5) == {
        'scenario_id': 'scenario-1', 'saved': True}
    with pytest.raises(ToolError, match='unknown source'):
        tools.call('save_draft', {'scenario_id': 'scenario-1',
                                 'question': {**draft, 'sources': ['unknown-source']}}, timeout=5)

    saved, = tool_runtime.read_draft_checkpoints(job)
    derived, parent = saved['research_sources']
    assert saved['question'] == draft and saved['scorers'] == {}
    assert derived['provenance']['source_ids'] == [parent_id]
    assert derived['provenance']['artifact_ids'] == [parent_id, original['id']]
    assert parent['provenance']['source_ids'] == parent['provenance']['artifact_ids'] == [original['id']]
    assert 'Selected the Depth column' in parent['provenance']['method']
    assert tools.sources.original(sid).read_text() == followup.read_text()
    resumed_job = run / 'jobs' / 'build-resumed'
    resumed_job.mkdir()
    resumed = tool_runtime.ToolRuntime(run, resumed_job, 'build', web_policy={}, research_jobs=[job.name])
    assert {original['id'], parent_id, sid} <= resumed.source_ids
    restored = {source['id']: source for source in resumed.previous_research['sources']}
    assert restored[sid]['provenance'] == derived['provenance']


def test_draft_tool_advertises_fields_and_infers_sources_from_citations(tmp_path):
    run, _, tools, original = runtime_with_source(tmp_path)
    job = run / 'jobs' / 'aliased-source'
    job.mkdir()
    source_id = 'provided-depth'
    source = {**original, 'id': source_id}
    context = {**tools._build_context, 'sources': [source]}
    tools = tool_runtime.ToolRuntime(run, job, 'build', source_ids=[original['id']],
                                     source_aliases={source_id: original['id']}, build_context=context)
    spec = next(item['parameters'] for item in tools.definitions if item['name'] == 'save_draft')
    assert spec['properties']['scenario_id']['enum'] == ['scenario-1']
    question = spec['properties']['question']
    assert set(question['required']) == {'evidence', 'turns'} and 'case' not in question['properties']
    assert question['properties']['turns']['items']['required'] == ['prompt', 'scoring']
    outline = tools.call('read_source', {'source_id': source_id}, timeout=5)
    locator = outline['sections'][0]['locator']
    excerpt = tools.call('read_source', {'source_id': source_id, 'section': locator}, timeout=5)
    assert excerpt['source_id'] == source_id and 'One,32' in excerpt['text']
    draft = {'source_locations': {source_id: excerpt['citation']},
             'evidence': 'The cited table gives the depth.',
             'turns': [{'prompt': 'Give the depth at Station One.',
                        'scoring': {'kind': 'exact', 'answers': ['32'], 'case_sensitive': True}}]}
    assert tools.call('save_draft', {'scenario_id': 'scenario-1', 'question': draft}, timeout=5)['saved']
    with pytest.raises(ToolError, match='missing scenario_id.*unexpected scenario'):
        tools.call('save_draft', {'scenario': 'scenario-1', 'question': draft}, timeout=5)


def test_search_result_paging_keeps_each_hit_and_its_metadata(tmp_path, monkeypatch):
    _, _, tools, _ = runtime_with_source(tmp_path)
    monkeypatch.setattr(tool_runtime, '_admit_url', lambda *_args: None)
    hits = [{'url': f'https://example.org/{index}', 'title': f'Document {index}',
             'snippet': 'A whole sentence.', 'provider_fields': {'rank': index}} for index in range(3)]
    stored = tools.record_search({'provider': 'mock', 'queries': ['sample query'], 'results': hits})
    first = tools.call('read_search_results', {'search_id': stored['search_id'], 'result_count': 2}, timeout=5)
    last = tools.call('read_search_results', {'search_id': stored['search_id'], 'result_count': 2,
                                              'result_offset': first['next_result_offset']}, timeout=5)
    assert first['results'] + last['results'] == hits
    assert last['next_result_offset'] is None


def test_derived_evidence_refuses_paths_outside_workspace(tmp_path):
    _, _, tools, original = runtime_with_source(tmp_path)
    outside = tmp_path / 'outside.csv'
    outside.write_text('outside data')
    (tools.workspace / 'alias').symlink_to(tmp_path, target_is_directory=True)

    with pytest.raises(ToolError, match='could not be read'):
        tools.call('register_evidence', {'path': 'alias/outside.csv', 'source_ids': [original['id']],
                                         'method': 'Synthetic path traversal check.'}, timeout=5)


def test_saved_draft_carries_only_referenced_shared_scorers(tmp_path):
    _, job, tools, _ = runtime_with_source(tmp_path)
    selected = {'kind': 'text', 'code': 'def score(answer, params):\n    return answer == params["expected"]'}
    unused = {'kind': 'text', 'code': 'def score(answer, params):\n    return 0'}
    draft = {'sources': [], 'evidence': '32 is supplied in the question.',
             'turns': [{'prompt': 'Return 32.', 'scoring': {
                 'kind': 'command', 'scorer': 'depth', 'params': {'expected': '32'},
             }}]}
    tools.call('save_draft', {'scenario_id': 'scenario-1', 'question': draft,
                              'scorers': {'depth': selected, 'unused': unused}}, timeout=5)
    with pytest.raises(ToolError, match='cannot change'):
        tools.call('save_draft', {'scenario_id': 'scenario-1', 'question': draft,
                                  'scorers': {'depth': unused}}, timeout=5)

    saved, = tool_runtime.read_draft_checkpoints(job)
    assert saved['scorers'] == {'depth': selected}


def test_open_url_wait_also_bounds_archive_lock(tmp_path, monkeypatch):
    _, _, tools, _ = runtime_with_source(tmp_path)
    now = [100.0]
    monkeypatch.setattr(web_sources.time, 'monotonic', lambda: now[0])
    monkeypatch.setattr(web_sources.time, 'sleep', lambda duration: now.__setitem__(0, now[0] + duration))
    monkeypatch.setattr(tools.sources, '_download', lambda *a, **k: pytest.fail('locked archive started a request'))
    with lock(tools.sources.root / '.lock'):
        with pytest.raises(TimeoutError):
            tools.call('open_url', {'url': 'https://example.org/fixture', 'wait_s': 1}, timeout=10)

    assert now[0] == pytest.approx(101)


@pytest.mark.parametrize('interrupted', [False, True], ids=['partial-success', 'timeout'])
def test_build_keeps_saved_case_for_review_and_retries_only_the_remainder(tmp_path, monkeypatch, interrupted):
    execute_inline(monkeypatch)
    config = fixture_config(tmp_path)
    config['data'] = {'questions': 2, 'validation_fraction': 0.5}
    questions = {f'scenario-{index}': {key: row[key] for key in ('sources', 'evidence', 'turns')}
                 for index, row in enumerate(fixture_questions(2), start=1)}
    built = []

    def invoke(role, context, *, timeout, tools=None, **options):
        if role == 'plan_data':
            return {'reply': fixture_plan(context)}
        if role == 'build':
            assigned = [item['id'] for item in context['planned_scenarios']]
            built.append(assigned)
            if len(built) == 1:
                tools.call('save_draft', {'scenario_id': 'scenario-1', 'question': questions['scenario-1']},
                           timeout=timeout)
                if interrupted:
                    raise agents.MainDecisionError('Synthetic late timeout.', usage={}, repairs=[],
                                                   role='build', failure='build_timeout')
                return {'reply': {'questions': {}}}
            return {'reply': {'questions': {sid: questions[sid] for sid in assigned}}}
        if role == 'main':
            assert interrupted
            recovery = context['build_reply_recovery']
            assert recovery['checkpointed_scenario_ids'] == ['scenario-1']
            assert recovery['scenario_ids'] == ['scenario-2']
            return {'reply': {'action': 'retry', 'reason': 'Resume after transient timeout.',
                              'objective': 'Draft the remaining question.', 'confidence': 1}}
        assert role == 'verify'
        return {'reply': {'reviews': [
            {'id': row['id'], 'family': row['family'], 'outcome': 'pass',
             'reason': 'Independently checked.', 'scorer_tests': fixture_scorer_tests(row)}
            for row in context['questions']
        ]}}

    monkeypatch.setattr(agents, 'invoke', invoke)
    flow = Workflow(tmp_path / 'workflow', env={})
    flow.initialize(config)
    for _ in range(32):
        state = flow.store.read()
        if state['stage'] == 'train' and state['pending'] is None:
            break
        failure = state['failed_operation'] or {}
        assert not state['error'] or (state['stage'] == 'plan' and
                                     failure.get('diagnostics', {}).get('failure') == 'build_timeout'), state['error']
        flow.step()
    else:
        pytest.fail('construction checkpoints did not reach publication')
    assert built == [['scenario-1', 'scenario-2'], ['scenario-2']]
    assert {row['id'] for rows in state['dataset'].values() for row in rows} == {'scenario-1', 'scenario-2'}
