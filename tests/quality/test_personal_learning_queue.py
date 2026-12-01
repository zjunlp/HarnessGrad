"""D intake and reflection against disk-backed selected artifacts and the real C queue."""
from __future__ import annotations

from dataclasses import replace
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from threading import Event
import time

import pytest

from harnessgrad.personal.evolution_contracts import PortRejected, Scope
from harnessgrad.personal.learning.contracts import LearningPolicyUpdate
from harnessgrad.personal.learning.extension_contracts import ComparisonReport, RunRecord
from harnessgrad.personal.learning.source import SelectedImportSource
from harnessgrad.personal.reproduction import INSTRUCTION_RULE
from harnessgrad.personal.service import PersonalService
from test_personal_reflection import SOURCE, source_item

ORIGINAL = b'# Local instructions\r\n'
RULE = '- ' + INSTRUCTION_RULE
REPLY = {'decision': 'propose', 'kind': 'rule', 'path': 'instruction.md', 'topic_id': 'python-tests',
         'text': RULE, 'conditions': ['Python changed'], 'criterion': 'Check the instruction text.'}


def open_submission(root, *, project='project-a', items=None, ask=None, reports=None):
    service = PersonalService(root / 'state')
    project_id = service.add_project(root / project)['id']
    scope = Scope('default', project_id)
    if items is None:
        items = (source_item('one', 'private-context|Remember to run related tests'),)
    source = SelectedImportSource(scope, SOURCE, items)
    policy = LearningPolicyUpdate(scope, 0, True, (SOURCE,), 0, 10, 'opt-in', 'confirmed')
    submissions = service.open_learning(project_id, source, ask=ask or (lambda _: REPLY),
                                        read_existing=lambda *_: (), confirm_policy=lambda req: req == policy,
                                        reports=reports)
    return submissions, policy


def final_view(app, job):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        view = app.read_job(job.job_id)
        if view.status in ('retest_passed', 'retest_failed', 'failed', 'not_comparable', 'not_reproduced'):
            return view
        time.sleep(.02)
    pytest.fail('C worker did not finish')


def crash_after_accept(root, seq, *, wait_for_report=True):
    def scripted(prompt):
        assert 'private-context' not in prompt
        print('scripted reflection', flush=True)
        return REPLY

    submissions, _ = open_submission(root, ask=scripted)
    if not wait_for_report:
        # The child exits at save_job while C still has an accepted, unfinished job.
        submissions.queue.evolution.worker.verify_snapshot = lambda *_: Event().wait(15)

    def exit_before_save(request, job):
        ref = final_view(submissions, job).comparison_ref if wait_for_report else None
        print(json.dumps({'job_id': job.job_id, 'key': submissions.reflection.reflections.key(request),
                          'comparison_ref': ref}), flush=True)
        os._exit(73)

    submissions.reflection.reflections.save_job = exit_before_save
    submissions.submit_decision(seq)
    raise AssertionError('the queue did not accept the candidate')


def setup_trigger(root, **options):
    project = root / 'project-a'
    project.mkdir()
    (project / 'AGENTS.md').write_bytes(ORIGINAL)
    submissions, policy = open_submission(root, **options)
    submissions.intake.update_learning_policy(policy)
    page = submissions.intake.poll_source(submissions.scope, SOURCE)
    decision, = page.receipts
    assert decision.decision.status == 'triggered'
    return submissions, decision, page.cursor


@pytest.mark.parametrize('completed', [False, True], ids=['worker-pending', 'report-published'])
def test_lost_ack_replays_frozen_candidate_once_after_process_exit(tmp_path, completed):
    _, decision, cursor = setup_trigger(tmp_path)
    checkout = Path(__file__).resolve().parents[2]
    script = ("import sys; from pathlib import Path; sys.path[:0] = sys.argv[1:3]; "
              "from test_personal_learning_queue import crash_after_accept; "
              "crash_after_accept(Path(sys.argv[3]), int(sys.argv[4]), wait_for_report=sys.argv[5]=='1')")
    child = subprocess.run([sys.executable, '-B', '-X', 'utf8', '-c', script, str(checkout),
                            str(checkout / 'tests/quality'), str(tmp_path), str(decision.seq), str(int(completed))],
                           capture_output=True, text=True, timeout=30)
    assert child.returncode == 73, child.stderr
    call, before = child.stdout.splitlines()
    assert call == 'scripted reflection'
    before = json.loads(before)

    restarted, _ = open_submission(tmp_path, ask=lambda _: pytest.fail('repeated reflection'))
    page = restarted.intake.poll_source(restarted.scope, SOURCE)
    assert (page.cursor, page.receipts) == (cursor, ())
    saved, = restarted.intake.store.read_receipts(restarted.scope)
    assert saved == decision

    # The lost-ack replay must not collect a new copy of the live file.
    path = tmp_path / 'project-a/AGENTS.md'
    assert path.read_bytes() == ORIGINAL
    changed = b'# Changed by the project owner\r\n'
    if completed:
        path.write_bytes(changed)
    receipt = restarted.submit_decision(saved.seq)
    assert receipt.job.job_id == before['job_id']
    assert final_view(restarted, receipt.job).status == 'retest_passed'
    candidate = receipt.decision.candidate
    assert candidate.idempotency_key == before['key']
    assert candidate.evidence_refs == decision.decision.evidence_refs
    assert restarted.submit_decision(saved.seq) == receipt
    baseline = restarted.artifacts.read_artifact(restarted.scope, candidate.snapshot_ref, kind='virtual_snapshot')
    edited = restarted.artifacts.read_artifact(restarted.scope, candidate.candidate_ref, kind='text_candidate')
    assert baseline.payload == {'files': {'instruction.md': ORIGINAL.decode()}}
    assert edited.sha256 == candidate.candidate_sha256 and RULE in edited.payload['files']['instruction.md']
    assert path.read_bytes() == (changed if completed else ORIGINAL)
    assert restarted.read_job(receipt.job.job_id).job == receipt.job
    first = restarted.read_events(receipt.job.job_id, after=0)
    assert [event.status for event in first.events] == [
        'created', 'collecting', 'reproducing', 'baseline_ready', 'retesting', 'retest_passed']
    assert restarted.read_events(receipt.job.job_id, after=first.next_after).events == ()
    report = restarted.read_review(receipt.job.job_id)
    if completed:
        assert report['comparison_ref'] == before['comparison_ref']
    else:
        assert before['comparison_ref'] is None and report['comparison_ref']
    assert (report['baseline']['exit_code'], report['candidate']['exit_code']) == (1, 0)
    with sqlite3.connect(tmp_path / 'state/evolution.sqlite3') as db:
        assert db.execute('SELECT count(*) FROM evolution_jobs').fetchone()[0] == 1
    if not completed:
        path.write_bytes(changed)
    with pytest.raises(PortRejected, match='stale_snapshot'):
        restarted.queue.submit_candidate(replace(candidate, idempotency_key='new-request'))


def test_cross_project_and_revoked_source_keep_original_decision(tmp_path):
    app, decision, cursor = setup_trigger(tmp_path)
    receipt = app.submit_decision(decision.seq)
    assert final_view(app, receipt.job).status == 'retest_passed'
    (tmp_path / 'project-b').mkdir()
    other, _ = open_submission(tmp_path, project='project-b')
    job = receipt.job.job_id
    for read in (lambda: other.read_job(job), lambda: other.read_events(job, after=0),
                 lambda: other.read_review(job), lambda: other.submit_decision(decision.seq),
                 lambda: other.artifacts.read_artifact(other.scope, receipt.decision.candidate.candidate_ref,
                                                       kind='text_candidate')):
        with pytest.raises(PortRejected, match='out_of_scope'):
            read()
    events = (source_item('one', 'private-context|Remember to run related tests'), source_item('two'))
    reopened, _ = open_submission(tmp_path, items=events, ask=lambda _: pytest.fail('revoked source reflected'))
    reopened.intake.update_learning_policy(LearningPolicyUpdate(app.scope, 1, True, (), 0, 10, 'revoke'))
    page = reopened.intake.poll_source(app.scope, SOURCE)
    assert page.reason_code == 'source_revoked' and page.cursor == cursor and not page.receipts
    assert reopened.submit_decision(decision.seq).decision.reason_code == 'source_revoked'
    assert reopened.intake.store.read_receipts(app.scope) == (decision,)
    assert reopened.read_job(job).job == receipt.job


def test_fresh_admission_binds_candidate_to_its_snapshot(tmp_path):
    app, decision, _ = setup_trigger(tmp_path)
    receipt = app.submit_decision(decision.seq)
    assert final_view(app, receipt.job).status == 'retest_passed'
    request = receipt.decision.candidate
    original = tmp_path / 'project-a/AGENTS.md'
    original.write_bytes(b'# Another baseline\n')
    snapshot = app.artifacts.freeze_snapshot(app.scope, request.target_ids)
    with pytest.raises(PortRejected, match='stale_snapshot'):
        app.queue.submit_candidate(replace(request, snapshot_ref=snapshot.snapshot_ref,
                                           snapshot_sha256=snapshot.snapshot_sha256, idempotency_key='mixed'))
    with pytest.raises(PortRejected, match='invalid_candidate'):
        app.artifacts.register_candidate(app.scope, snapshot.snapshot_ref, {'another.md': RULE})
    assert original.read_bytes() == b'# Another baseline\n'


def test_candidate_without_required_text_keeps_the_real_failure_report(tmp_path):
    app, decision, _ = setup_trigger(tmp_path, ask=lambda _: {**REPLY, 'text': 'Keep notes brief.'})
    receipt = app.submit_decision(decision.seq)
    assert final_view(app, receipt.job).status == 'retest_failed'
    report = app.read_review(receipt.job.job_id)
    assert report['status'] == 'retest_failed'
    assert report['verification'] == {'status': 'instruction_text_failed',
                                      'label': '候选指令文本未满足要求', 'later_behavior': 'unmeasured'}
    assert report['baseline']['exit_code'] == report['candidate']['exit_code'] == 1
    assert (tmp_path / 'project-a/AGENTS.md').read_bytes() == ORIGINAL


@pytest.fixture
def completed_v1_review(tmp_path):
    class Reports:
        def read_comparison(self, job, ref):
            assert (job, ref) == (receipt.job, 'report')
            return self.report

        def read_run(self, job, ref):
            assert job == receipt.job
            return self.runs[ref]

    # C's report ports are injected separately from the real queue provider.
    reports = Reports()
    app, decision, _ = setup_trigger(tmp_path, reports=reports)
    receipt = app.submit_decision(decision.seq)
    assert final_view(app, receipt.job).status == 'retest_passed'
    candidate = receipt.decision.candidate
    reports.report = ComparisonReport('report', receipt.job, candidate.candidate_ref, ('before',), ('after',),
                                      True, 'retest_passed', None, True, candidate.candidate_sha256)
    before = RunRecord('before', receipt.job, candidate.scenario_id, 'baseline', 1, 'f' * 64,
                       candidate.snapshot_sha256, None, None, ('text-check',), 1, None, False,
                       'executed', 'not_met', None, True)
    after = replace(before, run_ref='after', phase='candidate', prepared_sha256=candidate.candidate_sha256,
                    exit_code=0, judge_result='met')
    reports.runs = {'before': before, 'after': after}
    app.queue.transition(receipt.job, 'retest_passed', comparison_ref='report')
    return app, receipt.job, reports


def test_completed_job_resolves_only_its_scoped_report_and_runs(completed_v1_review):
    app, job, reports = completed_v1_review
    before, after = reports.runs['before'], reports.runs['after']
    review = app.read_review(job.job_id)
    assert (review.report, review.baseline, review.candidate) == (reports.report, (before,), (after,))
    reports.runs['after'] = replace(after, snapshot_sha256='b' * 64)
    with pytest.raises(PortRejected, match='invalid_run_receipt'):
        app.read_review(job.job_id)
    reports.runs['after'] = replace(after, prepared_sha256='a' * 64)
    with pytest.raises(PortRejected, match='invalid_comparison_report'):
        app.read_review(job.job_id)
    reports.runs['after'] = replace(after, job=replace(job, project_id='other'))
    with pytest.raises(PortRejected, match='out_of_scope'):
        app.read_review(job.job_id)


@pytest.mark.parametrize('ref,exit_code,judge', [
    ('before', 0, 'met'), ('before', 0, 'not_met'), ('before', 1, 'unknown'),
    ('before', None, 'not_met'), ('after', 1, 'met'), ('after', None, 'met'),
])
def test_v1_text_pass_rejects_contradictory_attempts(completed_v1_review, ref, exit_code, judge):
    app, job, reports = completed_v1_review
    run = reports.runs[ref]
    field = run.phase + '_run_refs'
    reports.report = replace(reports.report, **{field: (ref, 'retry')})
    reports.runs['retry'] = replace(run, run_ref='retry', attempt=2, exit_code=exit_code, judge_result=judge)
    with pytest.raises(PortRejected, match='invalid_comparison_report'):
        app.read_review(job.job_id)


def test_two_successful_v1_runs_support_only_the_baseline_passed_verdict(completed_v1_review):
    app, job, reports = completed_v1_review
    reports.runs['before'] = replace(reports.runs['before'], exit_code=0, judge_result='met')
    with pytest.raises(PortRejected, match='invalid_comparison_report'):
        app.read_review(job.job_id)
    reports.report = replace(reports.report, verdict='not_reproduced', reason_code='baseline_passed')
    app.queue.transition(job, 'not_reproduced', reason_code='baseline_passed', comparison_ref=reports.report.report_ref)
    assert app.read_review(job.job_id).report == reports.report


def test_v1_pass_rejects_a_different_candidate_command(completed_v1_review):
    app, job, reports = completed_v1_review
    reports.runs['after'] = replace(reports.runs['after'], command=('another-check',))
    with pytest.raises(PortRejected, match='invalid_comparison_report'):
        app.read_review(job.job_id)
