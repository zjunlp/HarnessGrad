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
    return {'public_topic': 'Public meter reading conventions', 'allowed_domains': ['docs.example'],
            'excluded_terms': ['Holdout Benchmark'], 'max_pages': 4}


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


def test_web_discovery_reaches_builder_and_verifier_with_only_approved_sources(tmp_path, monkeypatch):
    execute_inline(monkeypatch)
    monkeypatch.setenv('HG_WEB_SEARCH', 'searxng')
    monkeypatch.setenv('HG_WEB_FETCH', 'http')
    config = fixture_config(tmp_path)
    config.update(goal='PRIVATE task goal should not be sent to query planning', sources=[], web_research=options())
    config['protocol']['external_knowledge'] = True
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    calls, fetches = [], []
    url = 'https://docs.example/guides/meter'
    polluted = 'https://docs.example/guides/other'
    binary = 'https://docs.example/data/file'

    def search(self, query, count):
        assert self.record_path.name == 'web-requests.jsonl'
        assert query == 'public meter conventions'
        assert count == web_sources.RESULTS_PER_QUERY
        return {'results': [
            {'url': 'https://outside.example/page', 'title': 'outside', 'snippet': ''},
            {'url': 'https://docs.example/known', 'title': 'mirror', 'snippet': 'Holdout Benchmark'},
            {'url': url, 'title': 'Meter reading', 'snippet': 'definition'},
            {'url': polluted, 'title': 'Another source', 'snippet': 'definition'},
            {'url': binary, 'title': 'Data file', 'snippet': 'facts'},
        ]}

    monkeypatch.setattr(web_gateway.WebGateway, 'search_request', search)

    def fetch(target, *, admit, timeout, max_bytes):
        admit(target)
        fetches.append(target)
        if target == polluted:
            return page(target, '<p>Holdout <b>Benchmark</b> answers.</p>', 'text/html')
        if target == binary:
            return page(target, 'opaque archive', 'application/zip')
        return page(target, 'Reverse labels character by character.')

    monkeypatch.setattr(web_sources, 'fetch_page', fetch)

    def invoke(role, context, *, timeout):
        calls.append((role, context))
        if role == 'web_query':
            assert set(context) == {'public_topic', 'allowed_domains', 'max_queries'}
            return {'reply': {'queries': ['public meter conventions']}}
        if role == 'web_select':
            assert 'PRIVATE' not in str(context) and 'Holdout Benchmark' not in str(context)
            assert [item['url'] for item in context['results']] == [url, polluted, binary]
            return {'reply': {'ids': [item['id'] for item in context['results']]}}
        assert [source['origin'] for source in context['sources']] == [url]
        if role == 'build':
            rows = fixture_questions()
            for row in rows:
                row['sources'] = [context['sources'][0]['id']]
            return {'reply': {'questions': rows}}
        if role == 'solve':
            assert context['protocol']['network'] == 'none'
            assert 'scoring' not in str(context['questions'])
            return {'reply': {'solutions': [{'id': row['id'], 'answers': ['example']}
                                             for row in context['questions']]}}
        assert role == 'verify'
        return {'reply': {'reviews': [{'id': row['id'], 'outcome': 'pass', 'family': row['family'],
                                       'reason': 'Source supports the question.'} for row in context['questions']]}}

    monkeypatch.setattr(agents, 'invoke', invoke)
    for _ in range(10):
        flow.step()
    state = flow.store.read()
    assert [role for role, _ in calls] == ['web_query', 'web_select', 'build', 'solve', 'verify']
    assert fetches == [url, polluted, binary]
    source, = state['sources']
    assert source['web']['final_url'] == url
    assert source['web']['body_sha256'] == sha256(source['text'].encode()).hexdigest()
    assert source['web']['query'] == 'public meter conventions'
    event = next(event for event in state['events'] if event['kind'] == 'web_discovery_completed')
    assert (event['added'], event['rejected']) == (1, 2)
    assert state['stage'] == 'check_scorers'


def test_discovery_is_explicit_and_cannot_override_closed_protocol(tmp_path):
    config = fixture_config(tmp_path)
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(config)
    state = flow.store.read()
    assert 'discover_sources' not in flow._main_context(state)['allowed_actions']
    with pytest.raises(ValueError, match='declare known source URLs'):
        flow._decide(state, {'action': 'research', 'reason': 'Test', 'objective': 'Test',
                             'confidence': 1, 'urls': ['https://docs.example/']})
    with pytest.raises(ValueError, match='permits external development material'):
        configuration({**config, 'web_research': options()}, base=tmp_path)


def test_empty_initial_search_does_not_start_ungrounded_build(tmp_path, monkeypatch):
    execute_inline(monkeypatch)
    config = fixture_config(tmp_path)
    config.update(sources=[], web_research=options())
    config['protocol']['external_knowledge'] = True
    monkeypatch.setenv('HG_WEB_SEARCH', 'searxng')
    monkeypatch.setenv('HG_WEB_FETCH', 'http')
    monkeypatch.setattr(web_gateway.WebGateway, 'search_request', lambda *_: {'results': []})
    monkeypatch.setattr(agents, 'invoke', lambda role, context, **kwargs:
                        {'reply': {'queries': ['public meter conventions']}})

    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    for _ in range(4):
        flow.step()
    state = flow.store.read()
    assert state['stage'] == 'plan'
    assert 'no approved text sources' in state['error']
    assert state['after_discovery'] == 'build'
    assert 'discover_sources' in flow._main_context(state)['allowed_actions']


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
