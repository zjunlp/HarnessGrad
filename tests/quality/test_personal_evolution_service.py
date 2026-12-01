"""B feedback through the real C queue, worker, reports and HTTP receipts."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import asdict, replace
import http.client
import json
from pathlib import Path
import sys
from threading import Thread
import time

import pytest

from harnessgrad.personal import records
from harnessgrad.personal.adapters import codex
from harnessgrad.personal.adapters.contracts import HostBinding, TargetSelection
from harnessgrad.personal.api import PersonalServer
from harnessgrad.personal.contracts import SurfaceRef, digest, encode
from harnessgrad.personal.evolution_contracts import CandidateRequest, PortRejected, Scope
from harnessgrad.entrypoints.personal import main as personal_main
from harnessgrad.personal.fixtures import ScriptedModelClient
from harnessgrad.personal.profile import load_model_settings
from harnessgrad.personal.reproduction import INSTRUCTION_RULE, ReproductionScenario
from harnessgrad.personal.service import PersonalService

SETTINGS = {
    'HG_METHOD_BASE_URL': 'http://127.0.0.1:1/v1', 'HG_METHOD_MODEL': 'offline-proposal',
    'HG_METHOD_API_KEY': 'never-used-by-scripted-client',
}
PLAN = {
    'decision': 'plan_ready', 'intent': 'preference',
    'objective': 'Require related tests before delivery', 'reason': 'Explicit user feedback',
    'targets': ['instruction.md'], 'criteria': ['changes Python code'], 'question': None,
    'reproduction': {'scenario': 'python-related-tests', 'input': 'Review instruction text',
                     'expected': INSTRUCTION_RULE},
}


@contextmanager
def running(service):
    server = PersonalServer(service)
    thread = Thread(target=server.serve_forever, kwargs={'poll_interval': .02}, daemon=True)
    thread.start()

    def request(path, value=None):
        connection = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=5)
        headers = {'Authorization': 'Bearer ' + server.token, 'Content-Type': 'application/json'}
        try:
            connection.request('GET' if value is None else 'POST', '/api/personal/' + path,
                               body=None if value is None else json.dumps(value), headers=headers)
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    try:
        yield request
    finally:
        service.close()
        server.shutdown(); server.server_close(); thread.join(timeout=5)


def terminal(request, path, *, statuses=('retest_passed', 'retest_failed', 'not_reproduced',
                                          'not_comparable', 'failed', 'needs_input')):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        status, body = request(path)
        assert status == 200, body
        if body['status'] in statuses:
            return body
        time.sleep(.02)
    pytest.fail('evolution job did not reach a review state')


def finish_proposal(request, path, *, expected='ready'):
    assert request(path, {})[0] == 200
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        proposal = request(path)[1]['proposal']
        if proposal['status'] in ('ready', 'failed'):
            assert proposal['status'] == expected, proposal
            return proposal
        time.sleep(.02)
    pytest.fail(f'proposal did not reach {expected}')


def fixture(tmp_path, *, text='Keep changelogs concise.\n', client=None):
    tmp_path.mkdir(parents=True, exist_ok=True)
    project = tmp_path / 'project'; project.mkdir()
    instruction = project / 'AGENTS.md'; instruction.write_bytes(text.encode('utf-8'))
    service = PersonalService(
        tmp_path / 'state', proposal_client=client,
        proposal_settings=load_model_settings(SETTINGS) if client is not None else None,
    )
    project_id = service.add_project(project)['id']
    return service, project_id, instruction


def feedback(service, project_id, key='feedback-1'):
    return service.submit_feedback({
        'project_id': project_id, 'kind': 'explicit_request',
        'text': '修改 Python 后，交付前运行相关测试', 'evidence': [],
        'idempotency_key': key, 'draft_revision': None,
    })


def frozen_request(service, project_id, *, conditions=('changes Python code',)):
    item = feedback(service, project_id)
    root = service.store.project_root(project_id)
    binding = HostBinding('default', project_id, 'project', root, None, sys.platform, 'bypass')
    target = TargetSelection('project-instructions', 'instruction', SurfaceRef('project', 'AGENTS.md'))
    snapshot = service.adapter.collect_selected(binding, (target,))
    scope = Scope('default', project_id)
    frozen = service.evolution.artifacts.register_snapshot(scope, snapshot)
    candidate = service.evolution.artifacts.register_candidate(
        scope, frozen.ref, {'instruction.md': snapshot.files[0].text + INSTRUCTION_RULE + '\n'},
    )
    return CandidateRequest(
        *scope.key(), ('project-instructions',), frozen.ref, frozen.sha256,
        candidate.ref, candidate.sha256, (item['id'],), 'preference', conditions,
        'python-related-tests', 'candidate-' + item['id'],
    )


@pytest.mark.skipif(not codex._secure_access_available(), reason='safe selected read unavailable')
def test_feedback_proposal_runs_real_c_job_and_report_survives_restart(tmp_path):
    original = 'Keep changelogs concise.\n'
    edited = original + INSTRUCTION_RULE + '\n'
    client = ScriptedModelClient([PLAN, {'edits': [{'path': 'instruction.md', 'old': original,
                                                    'new': edited}]}])
    service, project_id, instruction = fixture(tmp_path, text=original, client=client)
    other = tmp_path / 'other'; other.mkdir(); (other / 'AGENTS.md').write_text('Other.\n')
    other_id = service.add_project(other)['id']
    receipt = feedback(service, project_id)
    proposal_path = f'projects/{project_id}/feedback/{receipt["id"]}/proposal'
    with running(service) as request:
        proposal = finish_proposal(request, proposal_path)
        assert encode(PLAN['reproduction']) in client.requests[0]['messages'][0]['content']
        job = proposal['result']['evolution_job']
        path = f'projects/{project_id}/evolution/{job["job_id"]}'
        view = terminal(request, path)
        assert view['status'] == 'retest_passed' and view['comparison_ref']
        status, page = request(path + '/events?after=0')
        assert status == 200
        assert [row['status'] for row in page['events']] == [
            'created', 'collecting', 'reproducing', 'baseline_ready', 'retesting', 'retest_passed',
        ]
        status, report = request(path + '/comparisons/' + view['comparison_ref'])
        assert status == 200 and report['apply_eligible'] and report['comparable']
        assert report['verification'] == {'status': 'instruction_text_verified',
                                          'label': '已验证指令文本',
                                          'later_behavior': 'unmeasured'}
        assert report['job'] == job and report['candidate_sha256']
        assert report['snapshot_sha256'] == proposal['result']['snapshot_sha256']
        assert report['baseline']['exit_code'] != 0 and report['candidate']['exit_code'] == 0
        assert report['baseline']['command'] == report['candidate']['command']
        assert report['baseline']['run_ref'] != report['candidate']['run_ref']
        assert request(f'projects/{other_id}/evolution/{job["job_id"]}')[0] == 404
        saved = (job, view, report, proposal)
    assert instruction.read_bytes() == original.encode()

    reopened = PersonalService(service.root)
    with running(reopened) as request:
        job, view, report, proposal = saved
        path = f'projects/{project_id}/evolution/{job["job_id"]}'
        assert request(path)[1] == view
        assert request(path + '/comparisons/' + view['comparison_ref'])[1] == report
        assert request(proposal_path)[1]['proposal'] == proposal


@pytest.mark.skipif(not codex._secure_access_available(), reason='safe selected read unavailable')
def test_ready_proposal_retry_after_restart_resumes_only_its_acknowledged_review(tmp_path, monkeypatch):
    original = 'Keep changelogs concise.\n'
    edit = {'path': 'instruction.md', 'old': original, 'new': original + INSTRUCTION_RULE + '\n'}
    client = ScriptedModelClient([PLAN, {'edits': [edit]}])
    first, project_id, instruction = fixture(tmp_path, text=original, client=client)
    receipt = feedback(first, project_id, 'original')
    proposal_path = f'projects/{project_id}/feedback/{receipt["id"]}/proposal'
    # Stop at the admission boundary: B can acknowledge its diff and C has no live worker.
    monkeypatch.setattr(first.evolution.worker, 'start', first.evolution.read_job)
    with running(first) as request:
        proposal = finish_proposal(request, proposal_path)
        job = proposal['result']['evolution_job']
        review_path = f'projects/{project_id}/evolution/{job["job_id"]}'
        assert request(review_path)[1]['status'] == 'collecting'
    reopened = PersonalService(first.root)
    with running(reopened) as request:
        assert reopened.proposal_capability()['status'] == 'unconfigured'
        assert request(proposal_path) == (200, {'proposal': proposal})
        assert request(review_path)[1]['status'] == 'collecting'
        assert not (first.root / 'evolution-runs').exists()
        other = feedback(reopened, project_id, 'other')
        with pytest.raises(PortRejected, match='out_of_scope'):
            reopened.evolution.resume_proposal(project_id, other['id'], proposal['result'])
        assert request(review_path)[1]['status'] == 'collecting'
        assert request(proposal_path, {}) == (200, {'proposal': proposal})
        done = terminal(request, review_path)
        assert done['job'] == job and done['status'] == 'retest_passed'
        assert request(proposal_path, {}) == (200, {'proposal': proposal})
        assert request(review_path) == (200, done)
        assert reopened.evolution.store.job_count() == 1
        assert reopened.store.models.usage(proposal['job_id'])['logical_calls'] == len(client.requests) == 2
        assert len(list((first.root / 'evolution-runs').iterdir())) == 2
    assert instruction.read_bytes() == original.encode()


@pytest.mark.skipif(not codex._secure_access_available(), reason='safe selected read unavailable')
@pytest.mark.parametrize(('reproduction_changes', 'criterion', 'reason'), [
    ({'scenario': 'Review release notes'}, 'Keep release notes concise', 'scenario_unavailable'),
    ({'input': 'Run the agent on a Python change'}, 'Observe the agent', 'scenario_unavailable'),
    ({'expected': 'Publish the test report'}, 'Inspect the report', 'scenario_unavailable'),
    ({}, '条' * 342, 'invalid_conditions'),
])
def test_ineligible_review_preserves_ready_proposal(tmp_path, reproduction_changes, criterion, reason):
    original = 'Keep changelogs concise.\n'
    edited = original + INSTRUCTION_RULE + '\n'
    plan = {**PLAN, 'criteria': [criterion], 'reproduction': {**PLAN['reproduction'], **reproduction_changes}}
    client = ScriptedModelClient([plan, {'edits': [{'path': 'instruction.md', 'old': original, 'new': edited}]}])
    service, project_id, instruction = fixture(tmp_path, text=original, client=client)
    item = feedback(service, project_id)
    path = f'projects/{project_id}/feedback/{item["id"]}/proposal'
    with running(service) as request:
        proposal = finish_proposal(request, path)
        result = proposal['result']
        assert INSTRUCTION_RULE in result['diff'] and not result['verified']
        assert result['evolution_job'] is None
        assert result['evolution_review'] == {'status': 'unmeasured', 'reason_code': reason}
        saved = records.read(service.root / 'plans' / digest(proposal['job_id']), result['plan_id'])
        assert saved['plan']['reproduction'] == plan['reproduction']
        assert saved['plan']['criteria'] == [criterion]
        assert service.evolution.store.job_count() == 0
        assert not (service.root / 'evolution-runs').exists()
    with running(PersonalService(service.root)) as request:
        assert request(path)[1]['proposal'] == proposal
    assert instruction.read_bytes() == original.encode()


@pytest.mark.skipif(not codex._secure_access_available(), reason='safe selected read unavailable')
def test_rejected_snapshot_fails_the_proposal_with_its_original_reason(tmp_path, monkeypatch):
    original = 'Keep changelogs concise.\n'
    edit = {'path': 'instruction.md', 'old': original, 'new': original + INSTRUCTION_RULE + '\n'}
    client = ScriptedModelClient([PLAN, {'edits': [edit]}])
    service, project_id, _ = fixture(tmp_path, text=original, client=client)
    item = feedback(service, project_id)
    path = f'projects/{project_id}/feedback/{item["id"]}/proposal'

    def stale(_scope, _snapshot):
        raise PortRejected('stale_snapshot')

    monkeypatch.setattr(service.evolution.artifacts, 'register_snapshot', stale)
    with running(service) as request:
        proposal = finish_proposal(request, path, expected='failed')
        assert proposal['result'] == {'code': 'stale_snapshot'}
        assert service.evolution.store.job_count() == 0


@pytest.mark.skipif(not codex._secure_access_available(), reason='safe selected read unavailable')
def test_missing_condition_questions_then_resumes_the_same_job(tmp_path):
    service, project_id, instruction = fixture(tmp_path)
    request_value = frozen_request(service, project_id, conditions=())
    with running(service) as request:
        body = request('projects/' + project_id + '/evolution', {
            key: value for key, value in request_value.as_dict().items()
            if key not in ('profile_id', 'project_id')
        })[1]
        job_id = body['job_id']
        path = f'projects/{project_id}/evolution/{job_id}'
        waiting = terminal(request, path)
        assert waiting['status'] == 'needs_input' and waiting['reason_code'] == 'missing_evidence'
        answer = {'question_id': waiting['question_id'],
                  'answer': 'Verify the related-tests rule for Python changes.'}
        question_path = path + '/questions/' + waiting['question_id']
        code, question = request(question_path)
        assert code == 200 and question['open'] and question['prompt'] and question['job'] == waiting['job']
        assert request(path + '/reply', answer)[0] == 200
        done = terminal(request, path, statuses=('retest_passed', 'failed', 'not_comparable'))
        assert done['job']['job_id'] == job_id and done['status'] == 'retest_passed'
        assert request(path + '/reply', answer) == (200, done)
        assert request(question_path)[1]['open'] is False
        assert request(path + '/reply', {**answer, 'answer': 'Different answer'})[0] == 409
        statuses = [row['status'] for row in request(path + '/events?after=0')[1]['events']]
        assert statuses[:4] == ['created', 'collecting', 'needs_input', 'collecting']
        invalid = request(path + '/events?after=bad')
        assert invalid[0] == 400 and invalid[1]['code'] == 'invalid_cursor'
    assert instruction.read_text() == 'Keep changelogs concise.\n'


@pytest.mark.skipif(not codex._secure_access_available(), reason='safe selected read unavailable')
def test_timeout_and_stale_snapshot_leave_specific_failure_receipts(tmp_path, monkeypatch):
    service, project_id, instruction = fixture(tmp_path)
    request_value = frozen_request(service, project_id)

    import harnessgrad.personal.evolution_service as module
    original_factory = module.instruction_scenario

    def timeout_factory(baseline, candidate):
        scenario = original_factory(baseline, candidate)
        return replace(scenario, command=('{python}', '-c', 'import time; time.sleep(1)'),
                       timeout_seconds=.05)

    monkeypatch.setattr(module, 'instruction_scenario', timeout_factory)
    with running(service) as request:
        job = service.evolution.submit_candidate(request_value)
        path = f'projects/{project_id}/evolution/{job.job_id}'
        done = terminal(request, path, statuses=('not_comparable', 'failed'))
        assert done['status'] == 'not_comparable' and done['reason_code'] == 'execution_timeout'
        report = request(path + '/comparisons/' + done['comparison_ref'])[1]
        assert report['reason_code'] == 'execution_timeout' and not report['apply_eligible']

    monkeypatch.setattr(module, 'instruction_scenario', original_factory)
    mismatch_service, mismatch_project, _ = fixture(tmp_path / 'mismatch')
    mismatch_request = frozen_request(mismatch_service, mismatch_project)
    scope = mismatch_request.scope
    wrong = mismatch_service.evolution.artifacts.register_candidate(
        scope, mismatch_request.snapshot_ref, {'other.md': INSTRUCTION_RULE},
    )
    mismatch_request = replace(
        mismatch_request, candidate_ref=wrong.ref, candidate_sha256=wrong.sha256,
        idempotency_key='scenario-mismatch',
    )
    with running(mismatch_service) as request:
        job = mismatch_service.evolution.submit_candidate(mismatch_request)
        path = f'projects/{mismatch_project}/evolution/{job.job_id}'
        done = terminal(request, path, statuses=('not_comparable', 'failed'))
        assert done['status'] == 'not_comparable' and done['reason_code'] == 'scenario_mismatch'
        assert done['comparison_ref'] is None

    stale_service, stale_project, stale_file = fixture(tmp_path / 'stale')
    stale_request = frozen_request(stale_service, stale_project)
    stale_file.write_text('Externally edited.\n')
    with running(stale_service) as request:
        job = stale_service.evolution.queue.submit_candidate(stale_request)
        stale_service.evolution.worker.start(job)
        path = f'projects/{stale_project}/evolution/{job.job_id}'
        done = terminal(request, path, statuses=('failed',))
        assert done['reason_code'] == 'stale_snapshot' and done['comparison_ref'] is None


@pytest.mark.skipif(not codex._secure_access_available(), reason='safe selected read unavailable')
def test_empty_state_root_cli_demo_replays_the_original_job_without_writing_project(tmp_path, capsys):
    project = tmp_path / 'project'; project.mkdir()
    instruction = project / 'AGENTS.md'; instruction.write_text('Keep changelogs concise.\n')
    state = tmp_path / 'state'
    argv = ['evolution-demo', '--state-root', str(state), '--project', str(project)]
    assert personal_main(argv) == 0
    first = json.loads(capsys.readouterr().out)
    assert first['view']['status'] == 'retest_passed' and first['report']['apply_eligible']
    assert not first['applied'] and instruction.read_text() == 'Keep changelogs concise.\n'
    assert personal_main(argv) == 0
    second = json.loads(capsys.readouterr().out)
    assert second['job'] == first['job'] and second['report'] == first['report']
