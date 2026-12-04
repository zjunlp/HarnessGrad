"""Scope, host transport and durable integration for development web discovery."""
from __future__ import annotations

from hashlib import sha256
from io import BytesIO
from types import SimpleNamespace

import pytest

from eval.service import web_gateway
from harnessgrad.customization.workflow import agents, web_sources, worker
from harnessgrad.customization.workflow.contracts import configuration, digest, read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import Store, atomic

from test_domain_customization import fixture_config, fixture_questions


def options():
    return {'public_topic': 'Public meter reading conventions',
            'allowed_domains': ['docs.example'], 'max_pages': 4}


def execute_inline(monkeypatch):
    def launch(self, jid, *, input_sha256, env):
        job = self.root / 'jobs' / jid
        request = read_json(job / 'request.json')
        assert digest(request) == input_sha256
        output = worker.execute(request, job)
        atomic(job / 'result.json', {'input_sha256': input_sha256, 'status': 'completed', 'output': output})

    monkeypatch.setattr(Store, 'launch', launch)


def page(url, text, content_type='text/plain'):
    return web_gateway.FetchedPage(200, url, (), content_type, text.encode())


@pytest.mark.parametrize('with_brief', [False, True], ids=['no-sources', 'existing-brief'])
@pytest.mark.parametrize('automatic_topic', [False, True], ids=['configured-topic', 'builder-topic'])
def test_web_discovery_follows_builder_request_and_supplies_approved_sources(
        tmp_path, monkeypatch, with_brief, automatic_topic):
    execute_inline(monkeypatch)
    monkeypatch.setenv('HG_WEB_SEARCH', 'searxng')
    monkeypatch.setenv('HG_WEB_FETCH', 'http')
    config = fixture_config(tmp_path)
    config.update(goal='PRIVATE task goal should not be sent to query planning', sources=[], web_research=options())
    public_topic = options()['public_topic']
    if automatic_topic:
        config['web_research'].pop('public_topic')
    brief = tmp_path / 'evaluation.md'
    if with_brief:
        brief.write_text('Describe the grading format and which skills to evaluate.', encoding='utf-8')
        config['sources'].append({'id': 'brief', 'path': str(brief)})
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    allowed_actions = flow._main_context(flow.store.read())['allowed_actions']
    assert ('discover_sources' in allowed_actions) is not automatic_topic
    calls, fetches = [], []
    url = 'https://docs.example/guides/meter'
    binary = 'https://docs.example/data/file'
    gap = 'PRIVATE missing how to read this meter scale.'

    def search(self, query, count):
        assert self.record_path.name == 'web-requests.jsonl'
        assert query == 'public meter conventions'
        assert count == web_sources.RESULTS_PER_QUERY
        return {'results': [
            {'url': 'https://outside.example/page', 'title': 'outside', 'snippet': ''},
            {'url': url, 'title': 'Meter reading', 'snippet': 'definition'},
            {'url': binary, 'title': 'Data file', 'snippet': 'facts'},
        ]}

    monkeypatch.setattr(web_gateway.WebGateway, 'search_request', search)

    def fetch(target, *, admit, timeout, max_bytes):
        admit(target)
        fetches.append(target)
        if target == binary:
            return page(target, 'opaque archive', 'application/zip')
        return page(target, 'Reverse labels character by character.')

    monkeypatch.setattr(web_sources, 'fetch_page', fetch)

    def invoke(role, context, *, timeout):
        calls.append((role, context))
        if role == 'web_query':
            assert set(context) == {'public_topic', 'allowed_domains', 'max_queries'}
            assert context['public_topic'] == public_topic
            return {'reply': {'queries': ['public meter conventions']}}
        if role == 'web_select':
            assert 'PRIVATE' not in str(context)
            assert [item['url'] for item in context['results']] == [url, binary]
            return {'reply': {'ids': [item['id'] for item in context['results']]}}
        if role == 'build':
            assert context['suggest_public_search_topic'] is automatic_topic
            origins = [source['origin'] for source in context['sources']]
            initial_origins = [str(brief)] if with_brief else []
            if len(calls) == 1:
                assert origins == initial_origins
                reply = {'needs_sources': gap}
                if automatic_topic:
                    reply['public_topic'] = public_topic
                return {'reply': reply}
            assert origins == [*initial_origins, url]
            assert context['previous_source_gap'] == gap
            rows = fixture_questions()
            approved_source = next(source for source in context['sources'] if source['origin'] == url)
            for row in rows:
                row['sources'] = [approved_source['id']]
            return {'reply': {'questions': rows}}
        assert [source['origin'] for source in context['sources']] == [url]
        if role == 'solve':
            assert context['protocol']['network'] == 'none'
            assert context['protocol']['external_knowledge'] is False
            assert 'scoring' not in str(context['questions'])
            return {'reply': {'solutions': [{'id': row['id'], 'answers': ['example']}
                                             for row in context['questions']]}}
        assert role == 'verify'
        return {'reply': {'reviews': [{'id': row['id'], 'outcome': 'pass', 'family': row['family'],
                                       'reason': 'Source supports the question.'} for row in context['questions']]}}

    monkeypatch.setattr(agents, 'invoke', invoke)
    for _ in range(12):
        flow.step()
    state = flow.store.read()
    assert [role for role, _ in calls] == ['build', 'web_query', 'web_select', 'build', 'solve', 'verify']
    assert fetches == [url, binary]
    source, = (source for source in state['sources'] if 'web' in source)
    assert source['web']['final_url'] == url
    assert source['web']['body_sha256'] == sha256(source['text'].encode()).hexdigest()
    assert source['web']['query'] == 'public meter conventions'
    event = next(event for event in state['events'] if event['kind'] == 'web_discovery_completed')
    assert (event['added'], event['rejected']) == (1, 1)
    assert state['stage'] == 'check_scorers'


def test_discovery_authorization_is_separate_from_actor_internet_access(tmp_path):
    config = fixture_config(tmp_path)
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(config)
    state = flow.store.read()
    assert 'discover_sources' not in flow._main_context(state)['allowed_actions']
    with pytest.raises(ValueError, match='declare known source URLs'):
        flow._decide(state, {'action': 'research', 'reason': 'Test', 'objective': 'Test',
                             'confidence': 1, 'urls': ['https://docs.example/']})
    config = configuration({**config, 'web_research': options()}, base=tmp_path)
    config['protocol']['network'] = 'internet'
    with pytest.raises(ValueError, match='closed-book protocol cannot grant internet access'):
        configuration(config, base=tmp_path)


@pytest.mark.parametrize('outcome', ['sufficient', 'unauthorized', 'ambiguous', 'no-public-topic'])
def test_first_build_does_not_search_without_a_valid_authorized_gap(tmp_path, monkeypatch, outcome):
    execute_inline(monkeypatch)
    config = fixture_config(tmp_path)
    if outcome != 'unauthorized':
        config['web_research'] = {}
    calls = []
    draft = fixture_questions()
    gap = 'The source does not explain the required units.'

    def invoke(role, context, *, timeout):
        calls.append(role)
        assert role == 'build'
        assert context['suggest_public_search_topic'] is (outcome != 'unauthorized')
        reply = {'questions': draft} if outcome in ('sufficient', 'ambiguous') else {}
        if outcome != 'sufficient':
            reply['needs_sources'] = gap
        if outcome in ('unauthorized', 'ambiguous'):
            reply['public_topic'] = 'Public documentation of measurement units'
        return {'reply': reply}

    monkeypatch.setattr(agents, 'invoke', invoke)
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    for _ in range(4):
        flow.step()
    state = flow.store.read()
    assert calls == ['build']
    if outcome == 'sufficient':
        assert state['stage'] == 'solve'
        assert state['draft'] == draft
    else:
        assert state['stage'] == 'plan'
        assert state['error']
        assert not state.get('draft')
        if outcome in ('unauthorized', 'no-public-topic'):
            assert 'development sources are insufficient' in state['error']
            assert gap in state['error']
            assert 'discover_sources' not in flow._main_context(state)['allowed_actions']


@pytest.mark.parametrize('prior_data', ['validation', 'previous-draft'])
def test_builder_gap_stays_private_with_existing_evaluator_inputs(tmp_path, monkeypatch, prior_data):
    execute_inline(monkeypatch)
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(fixture_config(tmp_path))
    canary = 'private-question-prompt'
    gap = f'Missing evidence for {canary}.'
    questions = fixture_questions(1)
    questions[0]['turns'][0]['prompt'] = canary
    state = flow.store.read()
    if prior_data == 'validation':
        state['dataset']['validation'] = questions
        flow._seal_validation(state)
    else:
        state['last_generated_review'] = {'questions': questions, 'reviews': [], 'independent_solutions': []}
    flow.store.save(state)

    def invoke(role, context, *, timeout):
        assert role == 'build'
        assert canary in repr(context['existing_questions'] if prior_data == 'validation' else context['review_feedback'])
        return {'reply': {'needs_sources': gap}}

    monkeypatch.setattr(agents, 'invoke', invoke)
    for _ in range(4):
        flow.step()
    state = flow.store.read()
    assert state['stage'] == 'plan'
    assert state['data_source_gap'] == gap
    context = flow._main_context(state)
    assert context['data_source_gap']
    assert canary not in repr(context)
    status = flow.status()
    assert 'development sources are insufficient' in status['error']
    assert canary not in repr(status)


@pytest.mark.parametrize('finds_page', [False, True], ids=['no-new-source', 'still-insufficient'])
def test_unsuccessful_automatic_discovery_returns_to_main(tmp_path, monkeypatch, finds_page):
    execute_inline(monkeypatch)
    config = fixture_config(tmp_path)
    config['web_research'] = {}
    monkeypatch.setenv('HG_WEB_SEARCH', 'searxng')
    monkeypatch.setenv('HG_WEB_FETCH', 'http')
    url = 'https://docs.example/meter'
    result = {'url': url, 'title': 'Meter reading', 'snippet': ''}
    results = [result] if finds_page else []
    monkeypatch.setattr(web_gateway.WebGateway, 'search_request', lambda *_: {'results': results})
    monkeypatch.setattr(web_sources, 'fetch_page', lambda target, **kwargs: page(target, 'General information.'))
    calls = []
    gap = 'The available material does not explain the required units.'
    public_topic = 'Public documentation of meter units'

    def invoke(role, context, *, timeout):
        calls.append(role)
        if role == 'web_query':
            assert context['public_topic'] == public_topic
            return {'reply': {'queries': ['public meter conventions']}}
        if role == 'web_select':
            return {'reply': {'ids': [context['results'][0]['id']]}}
        if role == 'main':
            assert context['data_source_gap'] == gap
            return {'reply': {'action': 'discover_sources', 'reason': 'A source has become available.',
                              'objective': 'Find reference material about units.', 'confidence': 1}}
        assert role == 'build'
        return {'reply': {'needs_sources': gap, 'public_topic': public_topic}}

    monkeypatch.setattr(agents, 'invoke', invoke)

    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    for _ in range(8 if finds_page else 6):
        flow.step()
    state = flow.store.read()
    assert state['stage'] == 'plan'
    if finds_page:
        assert calls == ['build', 'web_query', 'web_select', 'build']
        assert 'development sources are insufficient' in state['error']
    else:
        assert calls == ['build', 'web_query']
        assert 'no new approved text sources' in state['error']
    assert 'discover_sources' in flow._main_context(state)['allowed_actions']
    assert flow._main_context(state)['data_source_gap'] == gap
    if not finds_page:
        # When Main explicitly arranges a follow-up search, its new material
        # returns to the outstanding build rather than starting a new plan.
        results.append(result)
        for _ in range(4):
            flow.step()
        state = flow.store.read()
        assert state['stage'] == 'build'
        assert state['sources'][-1]['origin'] == url


class Response(BytesIO):
    def __init__(self, status, body, headers):
        super().__init__(body)
        self.code = status
        self.headers = headers


def test_reused_http_fetch_checks_each_hop_before_connecting(monkeypatch):
    url = 'https://docs.example/start'
    final = 'https://docs.example/final'
    locations, connections = {url: final}, []

    def opened(request, *, timeout):
        target = request.full_url
        connections.append(target)
        if target in locations:
            return Response(302, b'', {'Location': locations[target]})
        return Response(200, b'public data', {'Content-Type': 'text/plain'})

    monkeypatch.setattr(web_gateway, '_public_target', lambda value: ('docs.example', 443, '93.184.216.34'))
    monkeypatch.setattr(web_gateway, '_fetch_opener', lambda *_: SimpleNamespace(open=opened))
    policy = web_sources.configuration(options())
    source = web_sources.load({'id': 'manual', 'url': url}, timeout=5, policy=policy)
    assert connections == [url, final]
    assert source['web']['final_url'] == final
    assert source['web']['redirects'] == [url]

    connections.clear()
    locations[url] = 'https://other.example/private'
    with pytest.raises(web_gateway.ProviderError, match='outside the approved domains'):
        web_sources.load({'id': 'manual', 'url': url}, timeout=5, policy=policy)
    assert connections == [url]
