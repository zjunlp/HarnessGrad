"""Exercise the whole customization loop with real Pi and a local scripted model."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import count
import json
import os
import threading
import time
from zipfile import ZipFile

from harnessgrad.customization.workflow.runs import Workflow
from test_customization_pi_integration import _real_pi, _send_response
from test_domain_customization import fixture_config, fixture_questions, fixture_scorer_tests


MCP = 'mcp__harnessgrad__'
SKILL = '---\nname: fixture-label-rule\ndescription: Reverse each supplied label.\n---\n\nreverse\n'


def _call(name, /, **arguments):
    """Yield one tool call to the model endpoint and consume Pi's next tool result."""
    content = yield MCP + name, arguments
    try:
        return json.loads(content)
    except ValueError as error:
        raise AssertionError(f'{name} failed: {content}') from error


def _completed(job):
    response = yield from _call('wait_jobs', ids=[job['id']])
    result, = response['jobs']
    assert result['id'] == job['id'] and result['status'] == 'completed', result
    return result['result']


def _main():
    status = yield from _call('status')
    source, = status['jobs']
    yield from _completed(source)
    build = yield from _call('run_build', task='Build label reversal questions.')
    drafts = yield from _completed(build)
    ids = [row['id'] for row in drafts['cases']]
    verify = yield from _call('run_verify', ids=ids)
    reviewed = yield from _completed(verify)
    assert not reviewed['unreviewed']
    published = yield from _call('publish_cases', ids=ids)
    assert published['counts'] == {'train': 1, 'validation': 5}
    for operation in ('run_training', 'run_validation'):
        job = yield from _call(operation)
        score = yield from _completed(job)
        assert score['score'] == 0
    improve = yield from _call('run_improve', task='Fix the label errors with a skill.')
    improvement = yield from _completed(improve)
    assembly, = improvement['jobs']
    candidate = assembly['result']['candidate_id']
    compare = yield from _call('compare_candidate', candidate_id=candidate)
    result = yield from _completed(compare)
    assert result['adopted'] and result['candidate']['score'] == 1
    replay = yield from _call('compare_candidate', candidate_id=candidate)
    assert replay['id'] == compare['id'] and replay['status'] == 'completed'
    reason = 'All validation cases are now correct.'
    finish = yield from _call('request_finish', reason=reason)
    review = yield from _completed(finish['review'])
    assert review['verdict'] == 'approve'
    delivery = yield from _call('request_finish', reason=reason)
    assert delivery['frozen'] is True


def _build():
    # Five independent wins allow the one-sided test to pass at alpha=0.05.
    for index, row in enumerate(fixture_questions(6)):
        case_id = row['id']
        path = f'{case_id}.json'
        yield 'write', {'path': path, 'content': json.dumps(row)}
        receipt = yield from _call('submit_case', path=path, purpose='train' if index == 0 else 'validation')
        assert receipt['id'] == case_id


def _verify():
    drafts = yield 'read', {'path': '/inputs/review_cases.json'}
    rows = json.loads(drafts)['cases']
    trial = yield from _call('run_independent_trial', case_id=rows[0]['id'])
    answer = yield from _completed(trial)
    assert answer == rows[0]['question']['turns'][0]['scoring']['answers'][0]
    for row in rows:
        review = {'id': row['id'], 'outcome': 'pass', 'reason': 'The expected answer reverses the label.',
                  'scorer_tests': fixture_scorer_tests(row['question'])}
        path = f"review-{row['id']}.json"
        yield 'write', {'path': path, 'content': json.dumps(review)}
        yield from _call('submit_review', case_id=row['id'], path=path)


def _solve():
    case = yield 'read', {'path': '/inputs/case.json'}
    assert 'scoring' not in case
    label = json.loads(case)['turns'][0]['prompt'].split()[-1]
    yield from _call('submit_solution', answer=label[::-1])


def _improve():
    feedback = yield 'read', {'path': '/inputs/training.json'}
    question, = json.loads(feedback)
    assert question['question']['id'] == 'q0'
    assert question['trials'][0]['score'] == 0
    yield 'write', {'path': 'label/SKILL.md', 'content': SKILL}
    draft = yield from _call('save_plugin', directory='label', name='fixture-label-rule')
    yield from _call('submit_candidate', hypothesis='Follow the label skill.', install=[draft['ref']])


def _finish():
    yield from _call('submit_finish_review', verdict='approve', basis='scope_complete',
                     reason='The comparison covers all requested categories.')


class _LocalModel(BaseHTTPRequestHandler):
    """A role's advertised MCP tools select its script. Only Pi can execute the calls."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        step = next(self.server.sequence)
        try:
            assert self.path == '/v1/chat/completions' and body['stream']
            tools = {tool['function']['name'] for tool in body['tools']}
            role, = tools.intersection(self.server.scripts)
            last = body['messages'][-1]
            result = last['content'] if last['role'] == 'tool' else None
            name, arguments = self.server.scripts[role].send(result)
            assert name in tools
        except StopIteration:
            _send_response(self, step, text='Done.')
        except Exception as error:
            self.server.errors.append(error)
            self.send_error(400)
        else:
            _send_response(self, step, name, arguments)


def test_real_pi_adopts_and_delivers_plugin_from_local_model(tmp_path):
    executable = _real_pi()
    with ThreadingHTTPServer(('127.0.0.1', 0), _LocalModel) as model:
        model.errors = []
        model.sequence = count()
        model.scripts = {
            MCP + 'run_build': _main(), MCP + 'submit_case': _build(),
            MCP + 'submit_review': _verify(), MCP + 'submit_solution': _solve(),
            MCP + 'submit_candidate': _improve(), MCP + 'submit_finish_review': _finish(),
        }
        thread = threading.Thread(target=model.serve_forever, daemon=True)
        thread.start()
        try:
            env = {
                'PATH': os.environ['PATH'], 'HOME': str(tmp_path), 'HG_AGENT_BACKEND': 'mock',
                'HG_CUSTOMIZATION_PI_BIN': str(executable), 'HG_PLUGIN_CATALOG_OFFLINE': '1',
                'HG_CUSTOMIZATION_BASE_URL': f'http://127.0.0.1:{model.server_port}/v1',
                'HG_CUSTOMIZATION_MODEL': 'offline-pi', 'HG_CUSTOMIZATION_API_KEY': 'local-fixture',
            }
            workflow = Workflow(tmp_path / 'run', env=env)
            config = fixture_config(tmp_path)
            config.update(data={}, plugins={'library': str(tmp_path / 'library')})
            config.pop('target')  # Exercise independent finish review.
            workflow.initialize(config)
            deadline = time.monotonic() + 90
            stage = workflow.step(pause_requested=lambda: bool(model.errors) or time.monotonic() >= deadline)
        finally:
            model.shutdown()
            thread.join()
    if model.errors:
        raise model.errors[0]
    state = workflow.store.read()
    assert stage == 'frozen', (stage, state['error'])
    decision, = state['history']
    assert decision['adopted'] and decision['candidate_sha256'] == state['current']['sha256']
    assert state['validation_summary']['score'] == 1
    assert state['stop_basis'] == 'scope_complete'
    bundle = workflow.root / state['plugin_bundle']['manifest']
    manifest = json.loads(bundle.read_text())
    assert manifest['harness_sha256'] == decision['candidate_sha256']
    plugin, = manifest['plugins']
    assert state['plugin_bundle']['library']['published'] == [plugin['ref']]
    with ZipFile(bundle.parent / plugin['archive']) as archive:
        skill, = [name for name in archive.namelist() if name.endswith('SKILL.md')]
        assert archive.read(skill).decode() == SKILL
