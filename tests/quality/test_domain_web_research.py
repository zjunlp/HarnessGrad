"""Offline coverage of Agent-directed research and public source handoff."""
from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
import json
from types import SimpleNamespace
import time
from uuid import uuid4

import pytest

from eval.service import web_gateway
from harnessgrad.customization.workflow import agents, data, store, tool_runtime, worker
from harnessgrad.customization.workflow.contracts import ToolError, checkpoint_pause, configuration, read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import Store, atomic
from harnessgrad.customization.workflow.tool_runtime import ToolRuntime
from harnessgrad.customization.workflow.web_sources import ResearchSources
from methods.endpoint_client import EndpointError

from test_domain_customization import (fixture_config, fixture_difficulty_plan, fixture_plan, fixture_questions,
                                       fixture_scorer_tests)
from test_domain_main_repair import ENV, VALID


HOST = 'https://docs.example'
POLICY = {'allowed_domains': ['docs.example']}
PUBLIC_QUERY = 'Public meter calibration and missing value conventions'
METHOD = 'Calibration methods'
PASSAGE = 'Reverse labels character by character.'
SECRET = 'PRIVATE task cases stay with the builder'
GUIDE = HOST + '/portal/meter'
TABLE = HOST + '/files/calibration.csv'
DATASET = HOST + '/files/observations.nc'
FILE = b'ID,scale\nA,3\n'
NETCDF = b'CDF\x01synthetic-original-observation-data'
SEARCH_SNIPPET = 'Instrument handbook, including an observations download.'
NATIVE_ENV = {**ENV, 'HG_CUSTOMIZATION_BASE_URL': 'https://api.openai.com/v1',
              'HG_CUSTOMIZATION_MODEL': 'gpt-6-luna', 'HG_CUSTOMIZATION_API_KEY': 'synthetic-key'}


def execute_inline(monkeypatch):
    def launch(self, jid, *, input_sha256, env):
        job = self.root / 'jobs' / jid
        worker.main([str(job), input_sha256])

    monkeypatch.setattr(Store, 'launch', launch)


class Response(BytesIO):
    def __init__(self, status, body, headers):
        super().__init__(body)
        self.code, self.length, self.headers = status, len(body), headers


class InlineFetchTasks:
    """Keep workflow HTTP fixtures in the process with the mocked transport."""

    def __init__(self, job):
        self.job = job
        self.active = {}

    def start(self, tool, arguments, *, runtime, deadline):
        task_id = uuid4().hex
        directory = self.job / 'tool-tasks' / task_id
        atomic(directory / 'request.json', {'tool': tool, 'arguments': arguments, 'started': time.monotonic()})
        self.active[task_id] = (tool, arguments, runtime, deadline)
        return {'task_id': task_id, 'tool': tool, 'status': 'queued'}

    def status(self, task_id, *, wait_s=None, pause_requested=None):
        checkpoint_pause(pause_requested)
        receipt = self.job / 'tool-tasks' / task_id / 'result.json'
        if not receipt.is_file():
            tool, arguments, runtime, deadline = self.active[task_id]
            tools = ToolRuntime(self.job.parent.parent, self.job, **runtime)
            result = tools.call(tool, arguments, timeout=deadline - time.monotonic())
            atomic(receipt, {'task_id': task_id, 'tool': tool, 'status': 'completed',
                             'source_id': result['source_id'], 'result': result})
        return read_json(receipt)

    def close(self):
        self.active.clear()


def bind_http(monkeypatch, pages):
    connections = []

    def opened(request, *, timeout):
        target = request.full_url
        connections.append(target)
        status, contents, headers = pages[target]
        return Response(status, contents, headers)

    monkeypatch.setattr(web_gateway, '_public_target', lambda *_args: ('docs.example', 443, '93.184.216.34'))
    monkeypatch.setattr(web_gateway, '_fetch_opener', lambda *_: SimpleNamespace(open=opened))
    monkeypatch.setattr(tool_runtime, 'ToolTasks', InlineFetchTasks)
    return connections


def search_action(candidates, *, status='completed'):
    return {'type': 'web_search_call', 'id': 'ws-fixture', 'status': status, 'action': {
        'type': 'search', 'queries': [PUBLIC_QUERY],
        'sources': [{'url': url, 'title': 'Public result'} for url in candidates],
    }}


@dataclass
class FunctionCall:
    name: str
    arguments: dict | str

    def item(self, call_id, *, responses=False):
        arguments = self.arguments if isinstance(self.arguments, str) else json.dumps(self.arguments)
        spec = {'name': self.name, 'arguments': arguments}
        if responses:
            return {'type': 'function_call', 'call_id': call_id, **spec}
        return {'type': 'function', 'id': call_id, 'function': spec}


def tool(name, **arguments):
    return FunctionCall(name, arguments)


def tool_exchanges(messages):
    calls = {}
    exchanges = []
    for message in messages:
        kind = message.get('type')
        if kind == 'function_call':
            calls[message['call_id']] = message['name']
        elif kind == 'function_call_output':
            exchanges.append((calls[message['call_id']], json.loads(message['output'])))
        elif message.get('role') == 'assistant':
            for item in message.get('tool_calls', []):
                calls[item['id']] = item['function']['name']
        elif message.get('role') == 'tool':
            exchanges.append((calls[message['tool_call_id']], json.loads(message['content'])))
    return exchanges


def tool_result(context, name):
    tool_name, exchange = context.exchanges[-1]
    assert tool_name == name
    assert 'error' not in exchange, exchange
    return exchange['result']


def wait_for_fetch(name):
    def wait(context):
        queued = tool_result(context, name)
        assert queued['status'] == 'queued'
        return tool('tool_status', task_id=queued['task_id'])
    return wait


def fetch_result(context):
    receipt = tool_result(context, 'tool_status')
    assert receipt['status'] == 'completed', receipt
    return receipt['result']


def native_search_record(context):
    return next(entry for entry in context['untrusted_tool_history'] if entry.get('name') == 'native_web_search')


class ModelInput(dict):
    def __init__(self, messages, definitions=()):
        super().__init__(json.loads(next(message['content'] for message in messages
                                         if message.get('role') == 'user')))
        self.tools = {entry.get('function', entry)['name'] for entry in definitions if entry['type'] == 'function'}
        self.exchanges = tool_exchanges(messages)


def chat_reply(reply, call_id):
    message = {'role': 'assistant'}
    if isinstance(reply, (FunctionCall, tuple)):
        calls = ([reply.item(call_id)] if isinstance(reply, FunctionCall) else
                 [call.item(f'{call_id}-{i}') for i, call in enumerate(reply)])
        message.update(content=None, tool_calls=calls)
        finish_reason = 'tool_calls'
    else:
        message['content'] = json.dumps(reply)
        finish_reason = 'stop'
    return {'choices': [{'message': message, 'finish_reason': finish_reason}],
            'usage': {'prompt_tokens': 7, 'completion_tokens': 3}}, 1


class Script:
    def __init__(self, *steps, tick=None):
        self.steps = iter(steps)
        self.tick = tick
        self.calls = []
        self.requests = []

    def _reply(self, messages, definitions=()):
        context = ModelInput(messages, definitions)
        self.calls.append(context)
        if self.tick:
            self.tick()
        return next(self.steps)(context)

    def complete(self, **request):
        assert 'tools' not in request
        assert 'web_search_options' not in request
        self.requests.append(request)
        reply = json.dumps(self._reply(request['messages']))
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=reply),
                                                       finish_reason='stop')],
                               transport_attempts=1, unknown_transport_attempts=0,
                               usage=SimpleNamespace(prompt_tokens=7, completion_tokens=3))

    def request_json(self, *, path, body, deadline):
        assert path == 'chat/completions'
        assert all(tool['type'] == 'function' and 'function' in tool for tool in body['tools'])
        assert 'web_search_options' not in body
        self.requests.append({**body, 'deadline': deadline})
        reply = self._reply(body['messages'], body['tools'])
        return chat_reply(reply, f'call-{len(self.requests)}')


class NativeScript(Script):
    def __init__(self, *steps, search=None):
        super().__init__(*steps)
        self.search = search

    def complete(self, **request):
        pytest.fail('search-enabled role bypassed the inline native web route')

    def request_json(self, *, path, body, deadline):
        assert path == 'responses'
        assert any(tool['type'] == 'web_search' for tool in body['tools'])
        self.requests.append(body)
        reply = self._reply(body['input'], body['tools'])
        output = [self.search] if self.search is not None and len(self.requests) == 1 else []
        if isinstance(reply, FunctionCall):
            output.append(reply.item(f'call-{len(self.requests)}', responses=True))
        else:
            output.append({'type': 'message', 'role': 'assistant',
                           'content': [{'type': 'output_text', 'text': json.dumps(reply)}]})
        return {'status': 'completed', 'output': output, 'usage': {'input_tokens': 7, 'output_tokens': 3}}, 1


def use_scripted_models(monkeypatch, scripts, *, env=ENV):
    invoke = agents.invoke
    scripts = {'plan_data': Script(fixture_plan), **scripts}

    def scripted(role, context, **options):
        assert role in scripts, role
        return invoke(role, context, env=env, client=scripts[role], **options)

    monkeypatch.setattr(agents, 'invoke', scripted)


def planned_drafts(context, rows):
    return {'questions': {scenario['id']: {key: value for key, value in row.items()
                                         if key not in ('id', 'family', 'category')}
                          for scenario, row in zip(context['planned_scenarios'], rows, strict=True)}}


def drive_to(flow, stage):
    for _ in range(16):
        state = flow.store.read()
        assert state['error'] is None, state['error']
        if state['stage'] == stage and state['pending'] is None:
            return state
        flow.step()
    pytest.fail(f'workflow did not reach {stage}')


@pytest.mark.parametrize('external_downloads', [False, True], ids=['run-directory', 'external-downloads'])
def test_builder_searches_then_selects_web_sources_for_verification(tmp_path, monkeypatch, external_downloads):
    execute_inline(monkeypatch)
    config = fixture_config(tmp_path)
    config.update(goal=SECRET, web_research=POLICY)
    large_page = (
        b'<html><head><title>Calibration handbook</title></head><body>'
        + b'<!--' + b'boilerplate ' * 200_000 + b'-->'
        + f'<main><h1>{METHOD}</h1><p>{PASSAGE}</p>'
          '<table><tr><th>Variable</th><th>Unit</th></tr><tr><td>Scale</td><td>mV</td></tr></table>'
          '<a href="../files/calibration.csv">CSV observations</a>'
          '<a href="../files/observations.nc">NetCDF observations</a></main></body></html>'.encode()
    )
    assert len(large_page) > 2 * 1024 * 1024
    connections = bind_http(monkeypatch, {
        GUIDE: (200, large_page, {'Content-Type': 'text/html'}),
        TABLE: (200, FILE, {'Content-Type': 'text/csv',
                            'Content-Disposition': 'attachment; filename="instrument-calibration.csv"'}),
        DATASET: (200, NETCDF, {'Content-Type': 'application/x-netcdf'}),
    })
    candidates = [HOST + f'/ignored/{i}' for i in range(45)] + [GUIDE]
    search = search_action(['http://docs.example/insecure', 'https://outside.example/hit', *candidates])
    search['action']['sources'][-1].update(snippet=SEARCH_SNIPPET, site_name='Instrument Laboratory',
                                          published_at='2026-11-03')
    selected = {}

    def choose_hit(context):
        assert {'open_url', 'read_source', 'download_file'} <= context.tools
        assert 'search_web' not in context.tools
        assert [source['id'] for source in context['sources']] == ['provided']
        assert not context.get('untrusted_tool_history')
        assert context.exchanges == []
        assert SECRET in repr(context)
        assert connections == []
        # The provider already made its native search results available to the
        # builder in this reply, so it can choose a local fetch at once.
        return tool('open_url', url=GUIDE)

    def choose_section(context):
        record = native_search_record(context)['result']
        assert [item['url'] for item in record['results']] == candidates
        assert record['results'][-1]['snippet'] == SEARCH_SNIPPET
        assert record['results'][-1]['site_name'] == 'Instrument Laboratory'
        assert record['results'][-1]['published_at'] == '2026-11-03'
        assert 'generated_answer' not in record
        result = fetch_result(context)
        locator = next(section['locator'] for section in result['outline']['sections'] if section['title'] == METHOD)
        assert {TABLE, DATASET} <= {link['url'] for link in result['outline']['links']}
        assert connections == [GUIDE]
        selected.update(guide=result['source_id'], locator=locator)
        return tool('read_source', source_id=result['source_id'], section=locator, length=256)

    def choose_download(context):
        result = tool_result(context, 'read_source')
        assert PASSAGE in result['text']
        assert 'Scale' in result['text'] and 'mV' in result['text']
        assert connections == [GUIDE]
        return tool('download_file', url=TABLE, filename='calibration.csv')

    def open_dataset(context):
        result = fetch_result(context)
        assert result['bytes'] == len(FILE)
        assert result['filename'] == 'instrument-calibration.csv'
        assert result['path'] == f"/sources/{result['source_id']}/instrument-calibration.csv"
        selected['table'] = result['source_id']
        return tool('open_url', url=DATASET)

    def download_dataset(context):
        result = fetch_result(context)
        assert result['outline']['status'] == 'file'
        assert connections == [GUIDE, TABLE, DATASET]
        selected['dataset'] = result['source_id']
        return tool('download_file', url=DATASET, filename='observations.nc')

    def reopen_page(context):
        result = fetch_result(context)
        assert result['source_id'] == selected['dataset']
        assert result['bytes'] == len(NETCDF)
        return tool('open_url', url=GUIDE)

    def submit_questions(context):
        assert fetch_result(context)['source_id'] == selected['guide']
        assert connections == [GUIDE, TABLE, DATASET]
        rows = fixture_questions()
        # The builder inspected a table without relying on it in any question.
        # The cited guide and NetCDF qualify for handoff. The unused CSV stays out.
        rows[0]['sources'] = [selected['guide']]
        rows[0]['source_locations'] = {selected['guide']: [{'locator': selected['locator'], 'length': 256}]}
        rows[1]['sources'] = [selected['dataset']]
        rows[1]['source_locations'] = {selected['dataset']: [{'locator': 'Station A and its unit'}]}
        return planned_drafts(context, rows)

    def request_trial(context):
        assert context['independent_solutions'] == []
        assert 'scenario-1' in context['available_trial_ids']
        assert 'read_source' in context.tools
        return {'trial_ids': ['scenario-1']}

    def independent_trial(context):
        assert context['verify_mode'] == 'independent_trial'
        assert not context.tools
        assert 'untrusted_tool_history' not in context
        assert context['sources'] == []
        assert context['questions'] == [{'id': 'question-1', 'turns': [
            {'prompt': fixture_questions(1)[0]['turns'][0]['prompt']}]}]
        assert SEARCH_SNIPPET not in repr(context)
        return {'solutions': [{'id': 'question-1', 'answers': ['synthetic'],
                               'evidence': PASSAGE, 'ambiguities': []}]}

    def verify_with_trial(context):
        assert 'scenario-1' not in context['available_trial_ids']
        trial, = context['independent_solutions']
        assert trial['id'] == 'scenario-1'
        assert trial['answers'] == ['synthetic']
        assert 'read_source' in context.tools
        assert not ({'search_web', 'read_search_results', 'open_url', 'download_file'} & context.tools)
        assert selected['table'] not in repr(context['sources'])
        binary = next(source for source in context['sources'] if source['id'] == selected['dataset'])
        assert binary['artifact']['path'] == f"/sources/{selected['dataset']}/observations.nc"
        return tool('read_source', source_id=selected['guide'], section=selected['locator'], length=256)

    def finish_verify(context):
        assert PASSAGE in tool_result(context, 'read_source')['text']
        return {'reviews': [
            {'id': row['id'], 'outcome': 'pass', 'family': row['family'],
             'reason': 'The source supports the question.',
             'scorer_tests': fixture_scorer_tests(row)} for row in context['questions']
        ]}

    scripts = {
        'build': NativeScript(choose_hit, wait_for_fetch('open_url'), choose_section, choose_download,
                              wait_for_fetch('download_file'), open_dataset, wait_for_fetch('open_url'),
                              download_dataset, wait_for_fetch('download_file'), reopen_page,
                              wait_for_fetch('open_url'), submit_questions, search=search),
        'verify': Script(request_trial, independent_trial, verify_with_trial, finish_verify),
    }
    use_scripted_models(monkeypatch, scripts, env=NATIVE_ENV)
    env = {}
    downloads = tmp_path / 'downloads'
    if external_downloads:
        env['HG_CUSTOMIZATION_DOWNLOAD_DIR'] = str(downloads)
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path))
    state = drive_to(flow, 'check_scorers')
    tool_definition, = [tool for tool in scripts['build'].requests[0]['tools'] if tool['type'] == 'web_search']
    assert tool_definition['filters']['allowed_domains'] == ['docs.example']
    assert connections == [GUIDE, TABLE, DATASET]
    assert [source['id'] for source in state['sources']] == ['provided', selected['guide'], selected['dataset']]
    sources = ResearchSources(flow.store.root)
    assert sources.original(selected['guide']).read_bytes() == large_page
    saved_table = sources.original(selected['table'])
    assert saved_table.name == 'instrument-calibration.csv'
    assert saved_table.read_bytes() == FILE
    saved_dataset = sources.original(selected['dataset'])
    assert saved_dataset.name == 'observations.nc'
    assert saved_dataset.read_bytes() == NETCDF
    expected_root = downloads / state['run_id'] if external_downloads else flow.store.root / 'research-sources'
    assert saved_dataset.resolve() == expected_root / selected['dataset'] / 'observations.nc'
    build_jobs = [event['job'] for event in state['events']
                  if event['kind'] == 'submitted' and event['operation'] == 'agent'
                  and read_json(flow.store.root / 'jobs' / event['job'] / 'request.json')['payload']['role'] == 'build']
    build_job, = build_jobs
    receipt = read_json(flow.store.root / 'jobs' / build_job / 'result.json')
    assert receipt['output']['usage']['logical_calls'] == len(scripts['build'].requests) == 12
    assert not any(event.get('operation') == 'discover_sources' for event in state['events'])


def test_relative_download_root_fails_before_copying_the_harness(tmp_path):
    flow = Workflow(tmp_path / 'run', env={'HG_CUSTOMIZATION_DOWNLOAD_DIR': 'relative-downloads'})
    with pytest.raises(ValueError, match='HG_CUSTOMIZATION_DOWNLOAD_DIR must be an absolute directory'):
        flow.initialize(configuration(fixture_config(tmp_path), base=tmp_path))
    assert not (flow.store.root / 'state.json').exists()
    assert not (flow.store.root / 'versions').exists()


def test_external_archive_is_released_if_initialization_fails(tmp_path, monkeypatch):
    config = configuration(fixture_config(tmp_path), base=tmp_path)
    downloads = tmp_path / 'downloads'
    flow = Workflow(tmp_path / 'run', env={'HG_CUSTOMIZATION_DOWNLOAD_DIR': str(downloads)})

    def fail(*args, **kwargs):
        assert (flow.store.root / 'research-sources').is_symlink()
        raise OSError('synthetic initialization error')

    monkeypatch.setattr('harnessgrad.customization.workflow.engine.assemble', fail)
    with pytest.raises(OSError, match='synthetic initialization error'):
        flow.initialize(config)
    assert not (flow.store.root / 'research-sources').is_symlink()
    assert not list(downloads.iterdir())


def test_builder_research_does_not_grant_actor_internet(tmp_path):
    config = fixture_config(tmp_path)
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(config)
    state = flow.store.read()
    assert 'discover_sources' not in flow._main_context(state)['allowed_actions']
    assert 'research' not in flow._main_context(state)['allowed_actions']

    config['protocol']['network'] = 'internet'
    with pytest.raises(ValueError, match='closed-book protocol cannot grant internet access'):
        configuration(config, base=tmp_path)


@pytest.mark.parametrize('role', ['analyze', 'main', 'plan_data', 'verify'])
def test_native_web_search_options_are_builder_and_improver_only(tmp_path, monkeypatch, role):
    run = tmp_path / 'run'
    job = run / 'jobs' / role
    job.mkdir(parents=True)

    expected = VALID if role == 'main' else {'offline': True}

    def check_context(context):
        assert not ({'search_web', 'read_search_results', 'open_url', 'download_file'} & context.tools)
        return expected

    script = Script(check_context)
    use_scripted_models(monkeypatch, {role: script}, env=NATIVE_ENV)
    request = {'kind': 'agent', 'payload': {'role': role, 'context': {'allowed_actions': ['retry']}, 'timeout': 5,
                                          'tool_policy': {'web_research': POLICY}}}
    result = worker.execute(request, job)
    assert result['reply'] == expected
    assert result['usage']['logical_calls'] == len(script.calls) == 1


def test_improver_can_search_and_read_results_but_cannot_fetch(tmp_path, monkeypatch):
    run = tmp_path / 'run'
    job = run / 'jobs' / 'improve'
    job.mkdir(parents=True)
    connections = bind_http(monkeypatch, {})
    search = search_action([GUIDE, 'https://outside.example/hit'])
    search['action']['sources'][0]['snippet'] = SEARCH_SNIPPET
    expected = {'no_change': 'The guide gives no reason to change an installed plugin.'}

    def search_and_request_download(context):
        assert 'read_search_results' in context.tools
        assert not ({'search_web', 'open_url', 'download_file'} & context.tools)
        return tool('download_file', url=GUIDE, filename='guide.pdf')

    def read_results(context):
        name, result = context.exchanges[-1]
        assert name == 'download_file' and 'error' in result
        record = native_search_record(context)['result']
        return tool('read_search_results', search_id=record['search_id'], length=4096)

    def finish(context):
        saved = json.loads(tool_result(context, 'read_search_results')['text'])
        (result,) = saved['results']
        assert result['url'] == GUIDE
        assert result['snippet'] == SEARCH_SNIPPET
        return expected

    script = NativeScript(search_and_request_download, read_results, finish, search=search)
    use_scripted_models(monkeypatch, {'improve': script}, env=NATIVE_ENV)
    result = worker.execute({'kind': 'agent', 'payload': {'role': 'improve', 'context': {}, 'timeout': 5,
                            'tool_policy': {'web_research': POLICY}}}, job)

    assert result['reply'] == expected
    assert result['usage']['logical_calls'] == len(script.requests) == 3
    search_definition, = [tool for tool in script.requests[0]['tools'] if tool['type'] == 'web_search']
    assert search_definition['filters']['allowed_domains'] == ['docs.example']
    assert connections == []


@pytest.mark.parametrize('native_route', [False, True])
def test_default_builder_may_complete_without_web_search(tmp_path, monkeypatch, native_route):
    execute_inline(monkeypatch)
    connections = bind_http(monkeypatch, {})
    config = fixture_config(tmp_path)
    config.pop('web_research', None)
    draft = fixture_questions()

    def build(context):
        assert [source['id'] for source in context['sources']] == ['provided']
        assert {'open_url', 'download_file'} <= context.tools
        assert 'search_web' not in context.tools
        return planned_drafts(context, draft)

    script = NativeScript(build) if native_route else Script(build)
    use_scripted_models(monkeypatch, {'build': script}, env=NATIVE_ENV if native_route else ENV)
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    state = drive_to(flow, 'verify')
    assert state['draft'] == [{**row, 'id': f'scenario-{index}'}
                              for index, row in enumerate(draft, start=1)]
    assert connections == []
    assert len(script.calls) == 1


def test_explicit_reference_url_remains_available_without_native_search_support(tmp_path, monkeypatch):
    execute_inline(monkeypatch)
    config = fixture_config(tmp_path)
    config['sources'] = [{'id': 'manual', 'url': GUIDE, 'title': 'Approved manual'}]
    connections = bind_http(monkeypatch, {GUIDE: (200, PASSAGE.encode(), {'Content-Type': 'text/plain'})})

    def read_declared_source(context):
        source, = context['sources']
        assert source['id'] == 'manual'
        assert source['title'] == 'Approved manual'
        assert 'search_web' not in context.tools
        assert {'read_source', 'open_url', 'download_file'} <= context.tools
        return tool('read_source', source_id=source['artifact']['id'], section='content', length=len(PASSAGE))

    def submit(context):
        assert tool_result(context, 'read_source')['text'] == PASSAGE
        rows = fixture_questions()
        for row in rows:
            row.update(sources=['manual'], source_locations={'manual': [{'locator': 'content'}]})
        return planned_drafts(context, rows)

    def verify(context):
        source, = context['sources']
        assert source['id'] == 'manual'
        assert PASSAGE in repr(source)
        assert 'read_source' in context.tools
        assert context['independent_solutions'] == []
        return {'reviews': [
            {'id': row['id'], 'outcome': 'pass', 'family': row['family'],
             'reason': 'The supplied manual supports the rule.',
             'scorer_tests': fixture_scorer_tests(row)} for row in context['questions']
        ]}

    verifier = Script(verify)
    use_scripted_models(monkeypatch, {'build': Script(read_declared_source, submit), 'verify': verifier})
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    state = drive_to(flow, 'check_scorers')
    assert connections == [GUIDE]
    assert len(verifier.calls) == 1
    assert state['sources'][0]['id'] == 'manual'
    assert state['draft'][0]['sources'] == ['manual']


def test_unavailable_reference_retries_without_losing_other_sources(tmp_path, monkeypatch):
    execute_inline(monkeypatch)
    config = fixture_config(tmp_path)
    local = tmp_path / 'appendix.txt'
    local.write_text('The published appendix.', encoding='utf-8')
    config['sources'].extend([{'id': 'manual', 'url': GUIDE}, {'id': 'appendix', 'path': str(local)}])
    config['data'] = {'questions': 2, 'batch_size': 1}
    config['acceptance']['alpha'] = 0.5
    pages = {GUIDE: (404, b'Private provider diagnostics.', {'Content-Type': 'text/plain'})}
    connections = bind_http(monkeypatch, pages)
    load_calls = []
    load_source = data.load_source

    def counted_load(source, **options):
        load_calls.append(source['id'])
        return load_source(source, **options)

    monkeypatch.setattr(data, 'load_source', counted_load)
    unavailable = [{'id': 'manual', 'reason': 'unavailable_web'}]

    def plan(context):
        assert [source['id'] for source in context['sources']] == ['provided', 'appendix']
        assert context['unavailable_sources'] == unavailable
        return fixture_difficulty_plan({'capabilities': [{'name': 'reverse', 'scenarios': [
            {'description': 'Reverse an observation label.', 'purpose': 'train', 'family': 'observation', 'batch': 1},
            {'description': 'Reverse an equipment label.', 'purpose': 'validation', 'family': 'equipment', 'batch': 2},
        ]}]})

    def build_with_gap(context):
        assert context['unavailable_sources'] == unavailable
        assert [source['id'] for source in context['sources']] == ['provided', 'appendix']
        assert load_calls == ['provided', 'manual', 'appendix']
        return {'needs_sources': 'The declared manual is needed.'}

    def build_independent(context):
        scenario, = context['planned_scenarios']
        assert scenario['id'] == 'scenario-2'
        assert context['unavailable_sources'] == unavailable
        row = fixture_questions(2)[1]
        return {'questions': {scenario['id']: {key: row[key] for key in ('sources', 'evidence', 'turns')}}}

    def verify_before_retry(context):
        row, = context['questions']
        assert row['id'] == 'scenario-2'
        return {'reviews': [{'id': row['id'], 'family': row['family'],
                             'outcome': 'pass', 'reason': 'Independent case approved.',
                             'scorer_tests': fixture_scorer_tests(row)}]}

    def retry(context):
        assert context['unavailable_sources'] == unavailable
        assert context['reference_recovery']['source_ids'] == ['manual']
        assert context['draft_plan']['approved_scenarios'] == ['scenario-2']
        pages[GUIDE] = (200, PASSAGE.encode(), {'Content-Type': 'text/plain'})
        local.write_text('Changed after the first source load.', encoding='utf-8')
        return {**VALID, 'action': 'retry_references', 'source_ids': ['manual']}

    def research(context):
        assert context['unavailable_sources'] == []
        assert context['research_recovery']['scenario_ids'] == ['scenario-1']
        return {**VALID, 'action': 'research_scenarios', 'scenario_ids': ['scenario-1']}

    def build_after_retry(context):
        assert not context.get('unavailable_sources')
        sources = {source['id']: source['text'] for source in context['sources']}
        assert sources == {'provided': PASSAGE, 'manual': PASSAGE, 'appendix': 'The published appendix.'}
        assert context['planned_scenarios'] == builder.calls[0]['planned_scenarios']
        assert context['batch']['target'] == builder.calls[0]['batch']['target']
        assert context['batch']['accepted'] == 1
        scenario, = context['planned_scenarios']
        row, = fixture_questions(1)
        return {'questions': {scenario['id']: {key: row[key] for key in ('sources', 'evidence', 'turns')}}}

    builder = Script(build_with_gap, build_independent, build_after_retry)
    use_scripted_models(monkeypatch, {'plan_data': Script(plan), 'build': builder,
                                     'verify': Script(verify_before_retry), 'main': Script(retry, research)})
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    drive_to(flow, 'build')
    for _ in range(16):
        state = flow.store.read()
        if state['stage'] == 'plan' and not state['pending']:
            break
        assert not state['error'], state['error']
        flow.step()
    else:
        pytest.fail('workflow did not finish the independent batch before retrying the source')
    for _ in range(12):
        state = flow.store.read()
        if state['stage'] == 'verify' and not state['pending']:
            break
        assert state['stage'] not in ('main_blocked', 'incomplete'), state['error']
        flow.step()
    else:
        pytest.fail('workflow did not process the selected reference and research decisions')

    assert not state.get('source_failures')
    assert connections == [GUIDE, GUIDE]
    assert load_calls == ['provided', 'manual', 'appendix', 'manual']
    assert {path.stem for path in (flow.store.root / 'source-snapshots').glob('*.json')} == {
        'provided', 'manual', 'appendix',
    }


def test_interrupted_source_job_reuses_written_snapshots(tmp_path, monkeypatch):
    sources = [{'id': 'first', 'text': 'First reference.'}, {'id': 'second', 'text': 'Second reference.'}]
    request = {'kind': 'sources', 'payload': {'sources': sources, 'timeout': 5}}
    calls = []
    load_source = data.load_source

    def interrupted_load(source, **options):
        calls.append(source['id'])
        if calls == ['first', 'second']:
            raise KeyboardInterrupt
        return load_source(source, **options)

    monkeypatch.setattr(data, 'load_source', interrupted_load)
    first = tmp_path / 'run' / 'jobs' / 'initial'
    retry = first.parent / 'retry'
    first.mkdir(parents=True)
    retry.mkdir()

    with pytest.raises(KeyboardInterrupt):
        worker.execute(request, first)
    assert (tmp_path / 'run' / 'source-snapshots' / 'first.json').is_file()
    outcome = worker.execute(request, retry)

    assert outcome['source_failures'] == []
    assert [entry['id'] for entry in outcome['sources']] == ['first', 'second']
    assert calls == ['first', 'second', 'second']


@pytest.mark.parametrize('failure', ['source-gap', 'declared-reference', 'transport', 'interrupted'])
def test_builder_retry_reuses_private_research_in_the_same_batch(tmp_path, monkeypatch, failure):
    execute_inline(monkeypatch)
    config = fixture_config(tmp_path)
    config['data'] = {'questions': 2, 'validation_fraction': 0.5}
    config['web_research'] = POLICY
    declared = HOST + '/reference.txt'
    pages = {
        GUIDE: (200, PASSAGE.encode(), {'Content-Type': 'text/plain'}),
        TABLE: (200, FILE, {'Content-Type': 'text/csv'}),
    }
    if failure == 'declared-reference':
        config['sources'].append({'id': 'manual', 'url': declared})
        pages[declared] = (404, b'Unavailable', {'Content-Type': 'text/plain'})
    connections = bind_http(monkeypatch, pages)
    search = search_action([GUIDE, TABLE])
    search['action']['sources'][0]['snippet'] = SEARCH_SNIPPET
    researched = {}

    def begin(context):
        assert 'previous_research' not in context
        return tool('download_file', url=GUIDE)

    def explore(context):
        researched['search'] = native_search_record(context)['result']['search_id']
        researched['guide'] = fetch_result(context)['source_id']
        return tool('download_file', url=TABLE)

    def fail(context):
        researched['table'] = fetch_result(context)['source_id']
        if failure == 'transport':
            raise EndpointError('Synthetic transport failure')
        if failure == 'interrupted':
            raise KeyboardInterrupt
        return {'needs_sources': 'Check whether the reference materials cover this rule.'}

    def retry(context):
        assert all(value not in repr(context) for value in (GUIDE, TABLE, PUBLIC_QUERY, SEARCH_SNIPPET, FILE.decode()))
        if failure in ('transport', 'interrupted'):
            assert 'retry' in context['allowed_actions']
            assert set(context['build_reply_recovery']['new_source_ids']) == {researched['guide'], researched['table']}
            return VALID
        if failure == 'declared-reference' and context['unavailable_sources']:
            assert context['unavailable_sources'] == [{'id': 'manual', 'reason': 'unavailable_web'}]
            pages[declared] = (200, PASSAGE.encode(), {'Content-Type': 'text/plain'})
            return {**VALID, 'action': 'retry_references', 'source_ids': ['manual']}
        return {**VALID, 'action': 'research_scenarios',
                'scenario_ids': context['research_recovery']['scenario_ids']}

    def resume_search(context):
        assert context['batch'] == builder.calls[0]['batch']
        previous = context['previous_research']
        assert {source['id'] for source in previous['sources']} == {researched['guide'], researched['table']}
        assert all(source['path'].startswith('/sources/') for source in previous['sources'])
        assert previous['web_attempts'] == [{'host': 'docs.example', 'network_route': 'direct',
            'outcome': 'acquired', 'source_id': researched['table'], 'count': 2,
            'last_source_id': researched['table']}]
        saved, = previous['searches']
        assert saved['search_id'] == researched['search']
        assert saved['queries'] == [PUBLIC_QUERY]
        expected_sources = ['provided', 'manual'] if failure == 'declared-reference' else ['provided']
        assert [source['id'] for source in context['sources']] == expected_sources
        return tool('read_search_results', search_id=researched['search'], length=10000)

    def resume_download(context):
        result = tool_result(context, 'read_search_results')
        assert result['next_offset'] is None
        saved = json.loads(result['text'])
        assert [item['url'] for item in saved['results']] == [GUIDE, TABLE]
        assert saved['results'][0]['snippet'] == SEARCH_SNIPPET
        return tool('read_source', source_id=researched['guide'], section='content', length=len(PASSAGE))

    def submit_draft(context):
        assert tool_result(context, 'read_source')['text'] == PASSAGE
        guide_id = researched['guide']
        rows = fixture_questions(2)
        row = rows[0]
        row.update(sources=[guide_id], source_locations={guide_id: [{'locator': 'content', 'length': len(PASSAGE)}]})
        return planned_drafts(context, rows)

    def verify(context):
        assert 'previous_research' not in context
        assert researched['guide'] in {source['id'] for source in context['sources']}
        assert researched['table'] not in repr(context)
        assert SEARCH_SNIPPET not in repr(context)
        return {'reviews': [{'id': row['id'], 'outcome': 'pass', 'family': row['family'],
                             'reason': 'The downloaded manual supports the rule.',
                             'scorer_tests': fixture_scorer_tests(row)} for row in context['questions']]}

    builder = NativeScript(begin, wait_for_fetch('download_file'), explore, wait_for_fetch('download_file'),
                           fail, resume_search, resume_download, submit_draft, search=search)
    main = Script(retry, retry) if failure == 'declared-reference' else Script(retry)
    use_scripted_models(monkeypatch, {'build': builder, 'main': main, 'verify': Script(verify)},
                        env=NATIVE_ENV)
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    drive_to(flow, 'build')
    if failure == 'interrupted':
        with pytest.raises(KeyboardInterrupt):
            flow.step()
        interrupted = flow.store.root / 'jobs' / flow.store.read()['pending']['id']
        assert (interrupted / 'started.json').is_file()
        assert not (interrupted / 'result.json').exists()
        monkeypatch.setattr(store, 'alive', lambda _process: False)
        monkeypatch.setattr(store, 'group_active', lambda _pgid: False)
    else:
        flow.step()
    for _ in range(12):
        state = flow.store.read()
        if state['stage'] == 'verify' and state['pending'] is None:
            break
        assert state['stage'] not in ('main_blocked', 'incomplete'), state['error']
        flow.step()
    else:
        pytest.fail('workflow did not finish reconstructing the batch')
    source_ids = {source['id'] for source in state['sources']}
    assert researched['guide'] in source_ids
    assert researched['table'] not in source_ids

    drive_to(flow, 'check_scorers')
    assert connections.count(GUIDE) == connections.count(TABLE) == 1
    assert connections.count(declared) == (2 if failure == 'declared-reference' else 0)


@pytest.mark.parametrize('operation', ['sources', 'build'])
def test_optional_helper_failure_preserves_reference_recovery(tmp_path, operation):
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    failure = {'awaiting': operation, 'job': 'original-job'}
    flow._failure(state, 'reference recovery is needed', failure)
    flow._failure(state, 'helper transport failed', {'awaiting': 'helper', 'job': 'helper-job'})

    assert state['failed_operation'] == failure
    assert state['error'] == 'reference recovery is needed'
    assert 'retry' in flow._main_context(state)['allowed_actions']


@pytest.mark.parametrize('invalid', ['id', 'missing-location', 'locator', 'missing-length'])
def test_invalid_new_source_citation_does_not_publish_artifact(tmp_path, monkeypatch, invalid):
    execute_inline(monkeypatch)
    config = {**fixture_config(tmp_path), 'web_research': POLICY}
    bind_http(monkeypatch, {GUIDE: (200, PASSAGE.encode(), {'Content-Type': 'text/plain'})})

    def submit_missing(context):
        source_id = fetch_result(context)['source_id']
        rows = fixture_questions()
        if invalid == 'id':
            source_id = 'unregistered-source'
        rows[0]['sources'] = [source_id]
        if invalid != 'missing-location':
            locator = 'missing-section' if invalid == 'locator' else 'content'
            rows[0]['source_locations'] = {source_id: [{'locator': locator}]}
            if invalid != 'missing-length':
                rows[0]['source_locations'][source_id][0]['length'] = len(PASSAGE)
        return planned_drafts(context, rows)

    use_scripted_models(monkeypatch, {
        'build': Script(lambda context: tool('open_url', url=GUIDE), wait_for_fetch('open_url'), submit_missing),
    })
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    state = drive_to(flow, 'verify')
    expected = {'id': 'unknown source', 'missing-location': 'source_locations',
                'locator': 'unknown web source section', 'missing-length': 'length'}
    rejected = state['planned_work']['scenario-1']['repair']
    assert expected[invalid] in rejected['error']
    assert [source['id'] for source in state['sources']] == ['provided']
    assert len(state['draft']) == len(fixture_questions()) - 1
    assert all(row['id'] != 'scenario-1' for row in state['draft'])


def test_failed_search_can_be_followed_by_an_explicit_open(tmp_path, monkeypatch):
    run = tmp_path / 'run'
    job = run / 'jobs' / 'build'
    job.mkdir(parents=True)
    connections = bind_http(monkeypatch, {GUIDE: (200, PASSAGE.encode(), {'Content-Type': 'text/plain'})})

    runtime = ToolRuntime(run, job, 'build', web_policy=POLICY)

    def select_known_url(context):
        assert connections == []
        return tool('open_url', url=GUIDE)

    def finish(context):
        assert tool_result(context, 'open_url')['source_id']
        return {'needs_sources': 'Coverage remains insufficient.'}

    client = NativeScript(select_known_url, finish, search=search_action([], status='failed'))
    reply = agents.invoke('build', {}, timeout=10, env=NATIVE_ENV, client=client, tools=runtime)
    assert reply['reply'] == {'needs_sources': 'Coverage remains insufficient.'}
    assert reply['usage']['logical_calls'] == len(client.requests) == 2
    assert connections == [GUIDE]


def test_builder_can_read_an_oversize_inline_search_result_in_pages(tmp_path, monkeypatch):
    run = tmp_path / 'run'
    job = run / 'jobs' / 'build'
    job.mkdir(parents=True)
    runtime = ToolRuntime(run, job, 'build', web_policy=POLICY)
    connections = bind_http(monkeypatch, {GUIDE: (200, PASSAGE.encode(), {'Content-Type': 'text/plain'})})
    search = search_action([GUIDE, 'https://outside.example/hit'])
    snippet = 'First useful text. ' + 'data ' * (agents.TOOL_HISTORY_BYTES // 5) + ' Last useful text.'
    search['action']['sources'][0]['snippet'] = snippet
    search_id = None
    pages = []
    length = agents.TOOL_HISTORY_BYTES // 2

    def begin_read(context):
        nonlocal search_id
        saved = native_search_record(context)
        search_id = saved['result']['search_id']
        assert saved['result'] == {'search_id': search_id}
        assert saved['search_id'] == search_id
        return tool('read_search_results', search_id=search_id, length=length)

    def read_page(context):
        result = tool_result(context, 'read_search_results')
        pages.append(result['text'])
        if result['next_offset'] is None:
            return {'needs_sources': 'No cited original yet.'}
        return tool('read_search_results', search_id=search_id, offset=result['next_offset'], length=length)

    client = NativeScript(lambda context: tool('open_url', url=GUIDE), begin_read,
                          *([read_page] * 8), search=search)
    reply = agents.invoke('build', {}, timeout=10, env=NATIVE_ENV, client=client, tools=runtime)

    assert reply['reply'] == {'needs_sources': 'No cited original yet.'}
    saved = json.loads(''.join(pages))
    source, = saved['results']
    assert source['url'] == GUIDE
    assert source['snippet'] == snippet
    assert 'generated_answer' not in saved
    assert reply['usage']['logical_calls'] == len(client.requests) == 2 + len(pages)
    assert connections == [GUIDE]

    other_job = run / 'jobs' / 'another-build'
    other_job.mkdir()
    other = ToolRuntime(run, other_job, 'build', web_policy=POLICY)
    with pytest.raises(ToolError):
        other.call('read_search_results', {'search_id': search_id, 'length': length}, timeout=5)


def test_open_reports_unrendered_pages_separately_from_access_denial(tmp_path, monkeypatch):
    run = tmp_path / 'run'
    job = run / 'jobs' / 'build'
    job.mkdir(parents=True)
    restricted = HOST + '/restricted'
    script_only = b'<html><head><title>Observations</title></head><body><div id="app"></div><script>init()</script></body></html>'
    connections = bind_http(monkeypatch, {
        GUIDE: (200, script_only, {'Content-Type': 'text/html'}),
        restricted: (403, b'Sign in', {'Content-Type': 'text/html'}),
    })
    runtime = ToolRuntime(run, job, 'build', web_policy=POLICY)

    result = runtime.call('open_url', {'url': GUIDE}, timeout=5)
    assert result['outline']['status'] == 'no_readable_content'
    assert result['outline']['sections'] == []
    assert runtime.sources.original(result['source_id']).read_bytes() == script_only
    with pytest.raises(ToolError, match='403.*access was denied'):
        runtime.call('open_url', {'url': restricted}, timeout=5)
    assert connections == [GUIDE, restricted]


@pytest.mark.parametrize('prior_data', ['validation', 'previous-draft'])
def test_builder_gap_stays_private_with_existing_evaluator_inputs(tmp_path, monkeypatch, prior_data):
    execute_inline(monkeypatch)
    flow = Workflow(tmp_path / 'run', env={})
    config = {**fixture_config(tmp_path), 'web_research': POLICY,
              'data': {'questions': 2, 'validation_fraction': 0.5}}
    flow.initialize(configuration(config, base=tmp_path))
    canary = 'private-question-prompt'
    gap = f'Missing evidence for {canary}.'
    questions = fixture_questions(1)
    questions[0]['turns'][0]['prompt'] = canary
    def build(context):
        prior = context['existing_questions'] if prior_data == 'validation' else context['planned_repairs']
        assert canary in repr(prior)
        return {'needs_sources': gap}

    builder = NativeScript(build)
    use_scripted_models(monkeypatch, {'build': builder}, env=NATIVE_ENV)
    state = drive_to(flow, 'build')
    if prior_data == 'validation':
        state['dataset']['validation'] = questions
        flow._seal_validation(state)
    else:
        previous_draft = {key: questions[0][key] for key in ('sources', 'evidence', 'turns')}
        state['planned_work'] = {scenario['id']: {'repair': {'phase': 'build', 'error': 'Repair the draft.',
                                                          'previous_draft': previous_draft}}
                                 for scenario in state['data_plan']['scenarios']}
    flow.store.save(state)

    for _ in range(2):
        flow.step()
    state = flow.store.read()
    assert state['stage'] == 'plan'
    assert state['data_source_gap'] == gap
    context = flow._main_context(state)
    assert context['data_source_gap']
    assert 'discover_sources' not in context['allowed_actions']
    assert len(builder.requests) == 1
    assert canary not in repr(context)
    status = flow.status()
    assert 'development sources are insufficient' in status['error'].lower()
    assert canary not in repr(status)


def test_reused_http_fetch_checks_each_hop_before_connecting(tmp_path, monkeypatch):
    start = HOST + '/start'
    final = HOST + '/data/public%20report.txt'
    rejected = HOST + '/rejected'
    connections = bind_http(monkeypatch, {
        start: (302, b'', {'Location': final}),
        final: (200, b'public data', {'Content-Type': 'text/plain'}),
        rejected: (302, b'', {'Location': 'https://other.example/private'}),
    })
    sources = ResearchSources(tmp_path, POLICY)
    source = sources.acquire(start, timeout=5)
    assert connections == [start, final]
    assert source['web']['final_url'] == final
    original = sources.original(source['id'])
    assert original.name == 'public report.txt'
    assert original.read_bytes() == b'public data'

    with pytest.raises(ToolError):
        sources.acquire(rejected, timeout=5)
    assert connections == [start, final, rejected]


@pytest.mark.parametrize(('headers', 'filename'), [
    ({'Content-Type': 'application/pdf',
      'Content-Disposition': "attachment; filename=paper.pdf; filename*=UTF-8''%E6%B5%B7%E6%B4%8B.pdf"}, '海洋.pdf'),
    ({'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename=README'}, 'README'),
    ({'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="../record.json"'},
     'download.pdf'),
    ({'Content-Type': 'application/pdf'}, 'download.pdf'),
])
def test_source_filenames_from_response_headers(tmp_path, monkeypatch, headers, filename):
    url = HOST + '/'
    body = b'%PDF-1.7 synthetic'
    bind_http(monkeypatch, {url: (200, body, headers)})
    sources = ResearchSources(tmp_path, POLICY)

    source = sources.acquire(url, timeout=5)

    recovered = ResearchSources(tmp_path, POLICY)
    original = recovered.original(source['id'])
    assert original.name == filename
    assert original.read_bytes() == body
    artifact = recovered.record(source['id'])['artifact']
    assert artifact['filename'] == filename
    assert artifact['path'] == f"/sources/{source['id']}/{filename}"


def test_original_can_resolve_existing_archive_without_filename(tmp_path):
    source_id = 'web-' + 'a' * 32
    directory = tmp_path / 'research-sources' / source_id
    directory.mkdir(parents=True)
    artifact = {'id': source_id, 'kind': 'file', 'path': f'/sources/{source_id}/original', 'encoding': None}
    atomic(directory / 'record.json', {'id': source_id, 'artifact': artifact})
    original = directory / 'original'
    original.write_bytes(b'Previously downloaded data')

    assert ResearchSources(tmp_path).original(source_id) == original


def test_cached_url_rechecks_its_own_redirect_chain(tmp_path, monkeypatch):
    alias = HOST + '/alias'
    hop = 'https://collection.example/link'
    final = HOST + '/original'
    connections = bind_http(monkeypatch, {
        final: (200, b'public data', {'Content-Type': 'text/plain'}),
        alias: (302, b'', {'Location': hop}),
        hop: (302, b'', {'Location': final}),
    })
    broad = ResearchSources(tmp_path, {'allowed_domains': ['docs.example', 'collection.example']})
    original = broad.acquire(final, timeout=5)
    assert broad.acquire(alias, timeout=5)['id'] == original['id']
    expected = [final, alias, hop, final]
    assert connections == expected

    narrow = ResearchSources(tmp_path, POLICY)
    with pytest.raises(ToolError, match='outside the approved domains'):
        narrow.acquire(alias, timeout=5)
    assert narrow.acquire(final, timeout=5)['id'] == original['id']
    assert connections == expected
