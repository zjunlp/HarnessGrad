"""Offline controls for dedup publication, scorer trust and final-test continuation."""
from copy import deepcopy
import json
from pathlib import Path

import pytest

from harnessgrad.customization.workflow import agents, artifacts, execution, relations, retrieval
from harnessgrad.customization.workflow.contracts import digest, read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import Store, atomic, lock
from test_domain_customization import fixture_config, fixture_questions, endpoint, drive


def embedding_config(model='embedding-a', **extra):
    return {'backend': 'openai_compatible', 'base_url': 'https://example.invalid/v1',
            'model': model, 'revision': 'test-1', 'api_key_env': 'TEST_EMBEDDING_KEY',
            'timeout_s': 5, 'batch_size': 100, **extra}


def pair_review(role, context, **kwargs):
    assert role == 'review_pairs'
    serialized = json.dumps(context)
    assert all(hidden not in serialized for hidden in ('scoring', 'private-reference', 'private-training-id'))
    replies = []
    for pair in context['pairs']:
        # Test oracle: 24h wording and its Chinese equivalent are duplicates;
        # 23h is a different requirement despite very similar text/vectors.
        left, right = pair['left'][0], pair['right'][0]
        same = ('24' in left or '二十四' in left) and ('24' in right or '二十四' in right)
        replies.append({'id': pair['id'], 'verdict': 'same' if same else 'different',
                        'reason': 'Compare the explicit duration.', 'left_quote': left, 'right_quote': right})
    return {'reply': {'pairs': replies}, 'usage': {}}


def related_rows():
    rows = fixture_questions(3)
    prompts = ['Retain the record for 24 hours.', '记录应保存二十四小时。', 'Retain the record for 23 hours.']
    for row, prompt in zip(rows, prompts):
        row['turns'][0]['prompt'] = prompt
    return rows


def test_retrieval_union_and_direct_confirmation_keep_changed_conditions(tmp_path):
    rows = related_rows(); calls = []
    def embed(texts, config, **kwargs):
        calls.append(config['model'])
        return [[1., 0.], [1., .01], [1., .001]]
    cfg = {'lexical_top_k': 1, 'semantic_top_k': 2, 'embedding': embedding_config()}
    proposed = retrieval.candidates(rows, cfg, root=tmp_path, embed=embed)
    scores = {(p['left'], p['right']): p['scores'] for p in proposed['pairs']}
    assert 'lexical' in scores[0, 2] and 'semantic' in scores[0, 1]
    assert scores[0, 2]['semantic'] > scores[0, 1]['semantic']  # Changed fact is the closest vector.
    reviewed = []
    def invoke(*args, **kw):
        reviewed.append(args[1]); return pair_review(*args, **kw)
    result = relations.check(rows, cfg, root=tmp_path, timeout=10, identity={}, preferred=['q1'], invoke=invoke, embed=embed)
    assert result['duplicates'] == [{'id': 'q0', 'representative': 'q1'}]
    assert result['groups']['q2'] != result['groups']['q0']
    assert result['confirmed_pairs'] == 1 and len(reviewed) == 2
    assert len(calls) == 1  # Same texts/model reuse vectors.
    relations.check(rows, cfg, root=tmp_path, timeout=10, identity={}, preferred=['q1'], invoke=invoke, embed=embed)
    assert len(reviewed) == 2  # A reconnect does not repeat completed independent reviews.
    retrieval.candidates(rows, {**cfg, 'embedding': embedding_config('embedding-b')}, root=tmp_path, embed=embed)
    assert calls == ['embedding-a', 'embedding-b']  # Equal dimensions do not make models interchangeable.


@pytest.mark.parametrize('vectors', [[[0., 0.]], [[float('nan'), 1]], [[1., 0.], [1., 0.]], [[True, 1.]]])
def test_bad_embedding_outputs_fail_without_lexical_fallback(tmp_path, vectors):
    with pytest.raises(ValueError, match='embedding'):
        retrieval.candidates(fixture_questions(1), {'embedding': embedding_config()}, root=tmp_path,
                             embed=lambda *a, **k: vectors)


def test_embedding_http_protocol_is_model_configurable_and_credentials_not_cached(tmp_path, monkeypatch):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading
    seen = []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            seen.append((request, self.headers['Authorization'], self.path))
            data = [{'index': i, 'embedding': [1., float(i + 1)]} for i in reversed(range(len(request['input'])))]
            body = json.dumps({'data': data}).encode()
            self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    try:
        cfg = embedding_config(base_url=f'http://127.0.0.1:{server.server_port}/v1', dimensions=2)
        values, width = retrieval.embeddings(['one', 'two'], cfg, root=tmp_path, env={'TEST_EMBEDDING_KEY': 'secret-fixture'})
        assert width == 2 and values[0] != values[1]
        assert seen[0][0]['model'] == 'embedding-a' and seen[0][0]['dimensions'] == 2
        assert seen[0][1:] == ('Bearer secret-fixture', '/v1/embeddings')
        assert 'secret-fixture' not in ''.join(p.read_text() for p in tmp_path.rglob('*.json'))
    finally:
        server.shutdown(); server.server_close(); thread.join()


def test_transitive_semantic_deletion_requires_direct_independent_confirmation(tmp_path):
    rows = related_rows(); count = 0
    def review(role, context, **kwargs):
        nonlocal count
        count += 1
        result = pair_review(role, context)
        for pair in result['reply']['pairs']:
            pair['verdict'] = 'same' if count == 1 else 'different'
        return result
    with pytest.raises(ValueError, match='representative review disagreed'):
        relations.check(rows, {}, root=tmp_path, timeout=5, identity={}, invoke=review)
    assert count == 2


def test_generated_publication_withholds_paraphrase_and_preserves_fixed_validation(tmp_path):
    flow = Workflow(tmp_path / 'run'); config = fixture_config(tmp_path)
    config['data']['retrieval'] = {'embedding': embedding_config()}
    flow.initialize(config)
    state = flow.store.read(); rows = related_rows()
    state['dataset'] = {'train': [fixture_questions(4)[3]], 'validation': [rows[0]]}
    original_validation = deepcopy(state['dataset']['validation'])
    state.update(verified=rows[1:], draft=rows[1:], data_purpose='train')
    flow._seal_validation(state)
    flow._publish_data(state)
    assert state['stage'] == 'check_relations'
    request = state['relations_request']
    result = relations.check(request['questions'], request['retrieval'], root=tmp_path / 'relations',
        timeout=10, identity=request['identity'], preferred=request['preferred'], invoke=pair_review,
        embed=lambda texts, *a, **kw: [[1., float(i)] for i, _ in enumerate(texts)])
    state['awaiting'] = 'check_relations'; flow._consume(state, result, 'offline-pair-review')
    flow._publish_data(state)
    assert state['dataset']['validation'] == original_validation
    assert {row['id'] for row in state['dataset']['train']} == {'q3', 'q2'}
    assert any(item.get('status') == 'withheld_duplicate' and item['id'] == 'q1' for item in state['data_issues'])
    flow._check_validation_version(state)


def test_thousand_questions_candidate_retrieval_is_bounded_not_all_pairs(tmp_path):
    result = retrieval.candidates(fixture_questions(1000), {'lexical_top_k': 5}, root=tmp_path)
    assert 0 < len(result['pairs']) <= 5000
    assert result['metadata']['semantic_enabled'] is False


def test_custom_embedding_credential_does_not_enter_actor_environment(tmp_path, monkeypatch):
    import os
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock'); monkeypatch.setenv('UNUSUAL_CREDENTIAL', 'private-embedding-key')
    config = fixture_config(tmp_path)
    config['data']['retrieval'] = {'embedding': embedding_config(api_key_env='UNUSUAL_CREDENTIAL')}
    path = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(path), 'sha256': artifacts.identity(path)},
               'questions': fixture_questions(1), 'models': {}, 'sample': 'formal', 'run_id': 'private-key'}
    def actor(*args, **kwargs):
        assert 'UNUSUAL_CREDENTIAL' not in os.environ
        return {'answer': 'wrong', 'verdict': {}, 'exit_code': 0}
    execution.measure(payload, run_root=tmp_path / 'measure', actor=actor, progress=lambda _: None)
    assert os.environ['UNUSUAL_CREDENTIAL'] == 'private-embedding-key'


def test_embedding_slow_body_cannot_extend_request_deadline(tmp_path):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading
    import time
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def do_POST(self):
            self.send_response(200); self.end_headers()
            try:
                for _ in range(20):
                    self.wfile.write(b' '); self.wfile.flush(); time.sleep(.05)
            except OSError: pass
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    try:
        cfg = embedding_config(base_url=f'http://127.0.0.1:{server.server_port}/v1', timeout_s=.2)
        start = time.monotonic()
        with pytest.raises(RuntimeError, match='embedding request failed'):
            retrieval.openai_embeddings(['one'], cfg, env={'TEST_EMBEDDING_KEY': 'fixture'})
        assert time.monotonic() - start < .8
    finally:
        server.shutdown(); server.server_close(); thread.join()


def test_failed_relatedness_gate_allows_rebuilding_unpublished_generated_rows(tmp_path):
    flow = Workflow(tmp_path / 'run'); flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    state.update(draft_origin='generated', verified=fixture_questions(2), requested_count=2,
                 data_attempted=2, data_seen=fixture_questions(2), data_batches=fixture_questions(2))
    flow._failure(state, 'relatedness review is unresolved', {'awaiting': 'check_relations', 'job': 'failed-pairs'})
    assert 'rebuild_data' in flow._main_context(state)['allowed_actions']
    flow._decide(state, {'action': 'rebuild_data', 'objective': 'Build distinct questions.', 'reason': 'Unresolved overlap.', 'confidence': 1})
    assert state['stage'] == 'build' and not {'data_attempted', 'data_seen', 'data_batches'} & state.keys()


@pytest.mark.parametrize('empty', [False, True])
def test_initial_publication_failure_does_not_publish_partial_partition(tmp_path, empty):
    from test_domain_customization import complete_relations
    flow = Workflow(tmp_path / 'run'); flow.initialize(fixture_config(tmp_path))
    state = flow.store.read(); rows = fixture_questions(2)
    rows[1]['turns'] = deepcopy(rows[0]['turns'])
    state.update(verified=[] if empty else rows, data_purpose='initial')
    if not empty:
        flow._publish_data(state); complete_relations(flow, state)
    before = deepcopy(state['dataset'])
    with pytest.raises(ValueError, match='missing development partition|no approved'):
        flow._publish_data(state)
    assert state['dataset'] == before
