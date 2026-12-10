"""Shared callback and opt-in deadline controls, using only a scripted loopback."""
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from harnessgrad.improvement.model import JsonModel, ModelReplyError
from harnessgrad.personal.fixtures import ScriptedModelClient
from methods.endpoint_client import Client, EndpointError, validate_config

KEY = 'scripted-transport-credential'


@pytest.fixture
def endpoint(monkeypatch):
    for key in ('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'):
        monkeypatch.delenv(key, raising=False)
    requests, plan = [], []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_): pass
        def do_POST(self):
            requests.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
            status, body, headers, slow = plan.pop(0)
            self.send_response(status)
            self.send_header('Content-Length',str(len(body)))
            for name,value in headers.items():self.send_header(name,value)
            self.end_headers()
            try:
                if slow:
                    self.wfile.write(body[:1]);self.wfile.flush();time.sleep(.25)
                    self.wfile.write(body[1:])
                else:self.wfile.write(body)
            except (OSError, ConnectionError): pass
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    try:yield f'http://127.0.0.1:{server.server_port}/v1',requests,plan
    finally:server.shutdown();server.server_close();thread.join(timeout=5)


def response(content='{}', usage=None):
    return json.dumps({'choices':[{'message':{'content':content}}],'usage':usage}).encode()


JUDGE_CONTEXT = {'answer': '24 hours', 'criteria': ['Give the retention duration.']}
JUDGE_REPLY = {'reason': 'The answer states the duration.', 'criteria': [
    {'index': 0, 'verdict': 'met', 'quotes': ['24 hours'], 'reason': 'Correct duration.'}]}


@pytest.mark.parametrize('content',['[]','{"x":1,"x":2}','{"x":NaN}','not JSON'])
def test_shared_callback_rejects_invalid_json_without_echoing(content):
    client=ScriptedModelClient([content])
    callback=JsonModel(base_url='http://127.0.0.1:1/v1',api_key=KEY,model='fixture',
                       max_calls=1,system_prompt='Only supplied evidence.',client=client)
    with pytest.raises(ValueError,match='one JSON object') as exc:callback('selected input')
    assert content not in str(exc.value)
    assert callback.usage()['logical_calls'] == 1 and len(callback.usage()['calls']) == 1
    assert client.requests[0]['messages'][0]['content'] == 'Only supplied evidence.'


@pytest.mark.parametrize('content,envelope,failure', [
    ('', 'empty', 'invalid_json'),
    ('```json\n{"private-key":"secret-value"}\n```', 'markdown_fence', 'invalid_json'),
    ('{"private-key":', 'object_prefix', 'invalid_json'),
    ('[]', 'other', 'non_object'),
    ('{"private-key":1,"private-key":2}', 'object_prefix', 'invalid_json'),
])
def test_failed_reply_exposes_structure_and_usage_without_content(content, envelope, failure):
    callback = JsonModel(base_url='http://127.0.0.1:1/v1', api_key=KEY, model='fixture',
                         max_calls=1, system_prompt='Return JSON.',
                         client=ScriptedModelClient([content]))
    with pytest.raises(ModelReplyError) as caught:
        callback('selected input')
    error = caught.value
    assert error.diagnostics['reply_characters'] == len(content)
    assert error.diagnostics['envelope'] == envelope
    assert error.diagnostics['failure'] == failure
    assert error.usage == callback.usage() and error.usage['logical_calls'] == 1
    saved = json.dumps({'error': str(error), 'diagnostics': error.diagnostics, 'usage': error.usage})
    assert all(secret not in saved for secret in ('private-key', 'secret-value', KEY))


@pytest.mark.parametrize('reason,expected', [('length', 'length'), ('stop', 'stop'), (KEY, 'other')])
def test_endpoint_retains_only_known_finish_reasons(endpoint, reason, expected):
    url, _, plan = endpoint
    raw = json.loads(response('{"incomplete":', {'prompt_tokens': 7, 'completion_tokens': 3}))
    raw['choices'][0]['finish_reason'] = reason
    plan.append((200, json.dumps(raw).encode(), {}, False))
    callback = JsonModel(base_url=url, api_key=KEY, model='fixture', max_calls=1,
                         system_prompt='Return JSON.')
    with pytest.raises(ModelReplyError) as caught:
        callback('selected input')
    assert caught.value.diagnostics['finish_reason'] == expected
    assert caught.value.diagnostics['position'] == 14
    assert caught.value.usage['calls'][0]['completion_tokens'] == 3
    assert KEY not in json.dumps(caught.value.diagnostics)


@pytest.mark.parametrize('content,category', [
    ('{"private-key":"secret-value"} }', 'extra_data'),
    ('{"private-key":"secret-value', 'unterminated_string'),
    ('{"private-key":', 'expected_value'),
    ('{"private-key":"secret-value"', 'expected_comma'),
])
def test_json_diagnostics_distinguish_trailing_data_from_unfinished_values(content, category):
    callback = JsonModel(base_url='http://127.0.0.1:1/v1', api_key=KEY, model='fixture',
                         max_calls=1, system_prompt='Return JSON.',
                         client=ScriptedModelClient([content]))
    with pytest.raises(ModelReplyError) as caught:
        callback('selected input')
    assert caught.value.diagnostics['json_error'] == category
    saved = json.dumps(caught.value.diagnostics)
    assert all(secret not in saved for secret in ('private-key', 'secret-value', KEY))


def test_expired_deadline_does_not_send_a_request(endpoint):
    url,requests,_=endpoint
    client=Client(base_url=url,api_key=KEY)
    with pytest.raises(EndpointError,match='deadline exceeded') as exc:
        client.complete(model='fixture',temperature=0,messages=[],deadline=time.monotonic()-1)
    assert exc.value.attempts == 0 and not requests


def test_retry_after_cannot_extend_the_call_deadline(endpoint):
    url,requests,plan=endpoint
    plan.append((429,b'private response',{'Retry-After':'1'},False))
    client=Client(base_url=url,api_key=KEY,timeout=180)
    with pytest.raises(EndpointError,match='deadline prevents retry') as exc:
        client.complete(model='fixture',temperature=0,messages=[],deadline=time.monotonic()+.3)
    assert exc.value.attempts == 1 and len(requests) == 1
    assert 'private response' not in str(exc.value)


def test_slow_body_is_bounded_by_global_deadline(endpoint):
    url,requests,plan=endpoint
    plan.append((200,response(),{},True))
    client=Client(base_url=url,api_key=KEY,timeout=180)
    started=time.monotonic()
    with pytest.raises(EndpointError) as exc:
        client.complete(model='fixture',temperature=0,messages=[],deadline=started+.08)
    assert exc.value.attempts == 1 and len(requests) == 1
    assert time.monotonic()-started < 1


def test_retry_usage_and_failures_remain_unknown_in_personal_ledger(endpoint,tmp_path,monkeypatch):
    from harnessgrad.personal.model import ModelSession
    from harnessgrad.personal.profile import load_model_settings
    from harnessgrad.personal.service import PersonalService
    import methods.endpoint_client as transport
    monkeypatch.setattr(transport.time,'sleep',lambda _:None)
    url,requests,plan=endpoint
    plan.extend([(500,b'private failure',{},False),
                 (200,response('{"decision":"no_change"}',{'prompt_tokens':5,'completion_tokens':2}),{},False),
                 *[(503,b'private failure',{},False)]*3])
    project=tmp_path/'project';project.mkdir();service=PersonalService(tmp_path/'state')
    config=load_model_settings({'HG_METHOD_BASE_URL':url,'HG_METHOD_API_KEY':KEY,'HG_METHOD_MODEL':'fixture'})
    session=ModelSession(service.store,service.add_project(project)['id'],config,fixture=True)
    with session:
        assert session('first') == {'decision':'no_change'}
        with pytest.raises(EndpointError):session('second')
    usage=session.usage()
    assert usage['logical_calls'] == 2 and usage['transport_attempts'] == 5
    assert usage['unknown_transport_attempts'] == 4 and usage['prompt_tokens'] is None
    assert usage['calls'][0]['prompt_tokens'] == 5 and usage['calls'][1]['prompt_tokens'] is None
    assert len(requests) == 5
    with service.store.connection() as db:dump='\n'.join(db.iterdump())
    assert KEY not in dump and 'private failure' not in dump


def test_validate_config_keeps_constructor_error_messages():
    with pytest.raises(EndpointError,match='invalid method endpoint URL'):
        validate_config(base_url='http://user:private@localhost',api_key=KEY)
    with pytest.raises(EndpointError,match='timeout must be finite and positive'):
        validate_config(base_url='http://127.0.0.1:1/v1',api_key=KEY,timeout=False)


def test_explicit_thinking_option_and_unchanged_default(endpoint):
    url, requests, plan = endpoint
    plan.extend([(200,response(),{},False), (200,response(),{},False)])
    for thinking in (None, 'disabled'):
        callback=JsonModel(base_url=url,api_key=KEY,model='fixture',max_calls=1,
                           system_prompt='Return JSON.',thinking=thinking)
        assert callback('test') == {}
    assert 'thinking' not in requests[0]
    assert requests[1]['thinking'] == {'type':'disabled'}
    with pytest.raises(EndpointError,match='thinking must'):
        Client(base_url=url,api_key=KEY).complete(model='fixture',temperature=0,messages=[],thinking='unsupported')
    assert len(requests) == 2


def test_opt_in_json_object_format_preserves_default_and_strict_parsing(endpoint):
    url, requests, plan = endpoint
    plan.extend([(200, response(), {}, False), (200, response('{} }'), {}, False)])
    default = JsonModel(base_url=url, api_key=KEY, model='fixture', max_calls=1,
                        system_prompt='Return JSON.')
    assert default('test') == {}
    explicit = JsonModel(base_url=url, api_key=KEY, model='fixture', max_calls=1,
                         system_prompt='Return the supplied fields.', response_format='json_object')
    with pytest.raises(ModelReplyError) as caught:
        explicit('test')
    assert caught.value.diagnostics['json_error'] == 'extra_data'
    assert 'response_format' not in requests[0]
    assert requests[1]['response_format'] == {'type': 'json_object'}
    assert requests[1]['messages'][0]['content'].endswith('Return exactly one JSON object.')
    with pytest.raises(ValueError, match='response_format must'):
        JsonModel(base_url=url, api_key=KEY, model='fixture', max_calls=1,
                  system_prompt='Return JSON.', response_format='unsupported')
    with pytest.raises(EndpointError, match='response_format must'):
        Client(base_url=url, api_key=KEY).complete(model='fixture', temperature=0,
                                                  messages=[], response_format='unsupported')
    assert len(requests) == 2


def test_json_object_provider_rejection_does_not_silently_fallback(endpoint):
    url, requests, plan = endpoint
    plan.append((400, b'private provider detail', {}, False))
    callback = JsonModel(base_url=url, api_key=KEY, model='fixture', max_calls=1,
                         system_prompt='Return JSON.', response_format='json_object')
    with pytest.raises(EndpointError) as caught:
        callback('test')
    assert len(requests) == 1 and requests[0]['response_format'] == {'type': 'json_object'}
    assert 'private provider detail' not in str(caught.value)


def test_domain_role_json_format_is_explicit_and_independent_by_role(endpoint):
    from harnessgrad.customization.workflow.agents import invoke
    from harnessgrad.customization.workflow.contracts import model_identity, scoring_model_identity
    url, requests, plan = endpoint
    trial = {'verify_mode': 'independent_trial', 'sources': [], 'expected_question_count': 1,
             'questions': [{'id': 'question-1', 'turns': [{'prompt': 'Return ok.'}]}]}
    trial_reply = {'solutions': [{'id': 'question-1', 'answers': ['ok'], 'evidence': 'Direct instruction.',
                                  'ambiguities': []}]}
    plan.extend([(200, response(json.dumps(trial_reply)), {}, False),
                 (200, response(json.dumps(JUDGE_REPLY)), {}, False)])
    env = {f'HG_CUSTOMIZATION{suffix}_{name}': value for suffix in ('', '_JUDGE')
           for name, value in [('BASE_URL', url), ('API_KEY', KEY), ('MODEL', 'fixture')]}
    env['HG_CUSTOMIZATION_RESPONSE_FORMAT'] = 'json_object'
    invoke('verify', trial, timeout=10, env=env)
    invoke('judge', JUDGE_CONTEXT, timeout=10, env=env)
    assert requests[0]['response_format'] == {'type': 'json_object'}
    assert 'response_format' not in requests[1]
    identity = model_identity(env)
    assert identity['CUSTOMIZATION']['parameters']['RESPONSE_FORMAT'] == 'json_object'
    assert 'JUDGE' not in identity
    assert 'RESPONSE_FORMAT' not in scoring_model_identity(env)['JUDGE']['parameters']


@pytest.mark.parametrize('role', ['main', 'judge'])
def test_domain_role_timeout_includes_transport_retry_wait(endpoint, role):
    from harnessgrad.customization.workflow.agents import invoke
    url, requests, plan = endpoint
    plan.append((503, b'private failure', {'Retry-After': '1'}, False))
    prefix = 'HG_CUSTOMIZATION_JUDGE_' if role == 'judge' else 'HG_CUSTOMIZATION_'
    env = {prefix + key: value for key, value in
           [('BASE_URL', url), ('API_KEY', KEY), ('MODEL', 'fixture')]}
    started = time.monotonic()
    with pytest.raises(EndpointError, match='deadline prevents retry') as caught:
        invoke(role, {}, timeout=.3, env=env)
    assert caught.value.attempts == 1 and len(requests) == 1
    assert time.monotonic() - started < 1
    assert 'private failure' not in str(caught.value)


@pytest.mark.parametrize('role', ['analyze', 'judge'])
def test_domain_role_can_retry_within_remaining_time(endpoint, role):
    from harnessgrad.customization.workflow.agents import invoke
    url, requests, plan = endpoint
    context, reply = (JUDGE_CONTEXT, JUDGE_REPLY) if role == 'judge' else ({}, {'ok': True})
    plan.extend([(503, b'private failure', {'Retry-After': '0.01'}, False),
                 (200, response(json.dumps(reply)), {}, False)])
    prefix = 'HG_CUSTOMIZATION_JUDGE_' if role == 'judge' else 'HG_CUSTOMIZATION_'
    env = {prefix + key: value for key, value in
           [('BASE_URL', url), ('API_KEY', KEY), ('MODEL', 'fixture')]}
    result = invoke(role, context, timeout=2, env=env)
    assert result['reply'] == reply and len(requests) == 2
    assert result['usage']['transport_attempts'] == 2


@pytest.mark.parametrize('role', ['analyze', 'judge'])
def test_domain_role_slow_response_cannot_restart_timeout(endpoint, role):
    from harnessgrad.customization.workflow.agents import invoke
    url, requests, plan = endpoint
    plan.append((200, response(), {}, True))
    prefix = 'HG_CUSTOMIZATION_JUDGE_' if role == 'judge' else 'HG_CUSTOMIZATION_'
    env = {prefix + key: value for key, value in
           [('BASE_URL', url), ('API_KEY', KEY), ('MODEL', 'fixture')]}
    started = time.monotonic()
    with pytest.raises(EndpointError) as caught:
        invoke(role, {}, timeout=.08, env=env)
    assert caught.value.attempts == 1 and len(requests) == 1
    assert time.monotonic() - started < 1


def test_domain_worker_persists_timeout_without_resubmitting(endpoint, tmp_path, monkeypatch):
    from harnessgrad.customization.workflow import worker
    from harnessgrad.customization.workflow.contracts import digest, read_json
    from harnessgrad.customization.workflow.store import atomic
    url, requests, plan = endpoint
    plan.append((503, b'private failure', {'Retry-After': '1'}, False))
    for key, value in [('BASE_URL', url), ('API_KEY', KEY), ('MODEL', 'fixture')]:
        monkeypatch.setenv('HG_CUSTOMIZATION_' + key, value)
    request = {'id': 'bounded-role', 'kind': 'agent',
               'payload': {'role': 'main', 'context': {}, 'timeout': .3}}
    directory = tmp_path / 'job'
    atomic(directory / 'request.json', request)
    assert worker.main([str(directory)]) == 1
    result = read_json(directory / 'result.json')
    assert result['status'] == 'failed' and 'deadline prevents retry' in result['error']
    assert result['input_sha256'] == digest(request) and result['elapsed_s'] < 1
    assert 'private failure' not in json.dumps(result)
    assert worker.main([str(directory)]) == 0 and len(requests) == 1
    assert read_json(directory / 'result.json') == result
