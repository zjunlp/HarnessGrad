"""Single-owner offline execution and durable C replies across service restarts."""
import multiprocessing
import os
from threading import Event
import time
from unittest.mock import patch

import pytest

import harnessgrad.personal.evolution_service as evolution
from harnessgrad.personal.adapters import codex
from harnessgrad.personal.evolution_contracts import PortRejected
from harnessgrad.personal.service import PersonalService
from test_personal_evolution_service import fixture, frozen_request

pytestmark = pytest.mark.skipif(not codex._secure_access_available(), reason='safe selected read unavailable')


def completed(service, job):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        view = service.evolution.read_job(job)
        if view.status not in evolution.RUNNABLE_STATUSES:
            assert view.status == 'retest_passed', view
            return view
        time.sleep(.01)
    pytest.fail('evolution job did not finish')


def statuses(service, job):
    return [event.status for event in service.evolution.read_events(job, after=0).events]


def test_two_services_submit_the_same_job_while_the_first_is_executing(tmp_path, monkeypatch):
    first, project, _ = fixture(tmp_path)
    second = PersonalService(first.root)
    request = frozen_request(first, project)
    runner = evolution.run_scenario
    entered, release = Event(), Event()
    calls = []

    def run(scenario, root, *, phase):
        calls.append(phase)
        if phase == 'baseline':
            entered.set()
            assert release.wait(8)
        return runner(scenario, root, phase=phase)

    monkeypatch.setattr(evolution, 'run_scenario', run)
    try:
        job = first.evolution.submit_candidate(request)
        assert entered.wait(8)
        assert second.evolution.submit_candidate(request) == job
        assert second.evolution.worker.start(job).status == 'reproducing'
    finally:
        release.set()
    view = completed(second, job)
    assert first.evolution.worker.start(job) == view
    assert calls == ['baseline', 'candidate']
    assert statuses(second, job) == ['created', 'collecting', 'reproducing', 'baseline_ready',
                                     'retesting', 'retest_passed']


def exit_before_candidate(root, job, entered, quit_now):
    """Process fixture stops after committing the baseline and admitting the retest."""
    service = PersonalService(root)
    runner = evolution.run_scenario

    def run(scenario, root, *, phase):
        if phase == 'candidate':
            entered.set()
            os._exit(17 if quit_now.wait(15) else 18)
        return runner(scenario, root, phase=phase)

    with patch.object(evolution, 'run_scenario', run):
        service.evolution.worker.start(job)
        Event().wait(18)


def test_preempted_process_releases_ownership_and_retry_reuses_its_baseline(tmp_path):
    service, project, _ = fixture(tmp_path)
    request = frozen_request(service, project)
    job = service.evolution.queue.submit_candidate(request)
    ctx = multiprocessing.get_context('spawn')
    entered, quit_now = ctx.Event(), ctx.Event()
    process = ctx.Process(target=exit_before_candidate, args=(service.root, job, entered, quit_now))
    process.start()
    try:
        assert entered.wait(10)
        assert service.evolution.worker.start(job).status == 'retesting'
        quit_now.set()
        process.join(10)
        assert process.exitcode == 17
    finally:
        if process.is_alive():
            process.terminate()
            process.join(5)
    baseline_root, = (service.root / 'evolution-runs').iterdir()
    assert service.evolution.submit_candidate(request) == job
    view = completed(service, job)
    report = service.evolution.read_comparison(job, view.comparison_ref)
    assert report['baseline']['run_ref'] == baseline_root.name
    assert len(list((service.root / 'evolution-runs').iterdir())) == 2
    assert statuses(service, job) == ['created', 'collecting', 'reproducing', 'baseline_ready',
                                      'retesting', 'retest_passed']


@pytest.mark.parametrize('crash_point', ['after_legacy_answer', 'after_requeue'])
def test_reply_is_atomic_and_retry_dispatches_after_a_crash(tmp_path, monkeypatch, crash_point):
    service, project, _ = fixture(tmp_path)
    request = frozen_request(service, project, conditions=())
    job = service.evolution.submit_candidate(request)
    waiting = service.evolution.read_job(job)
    assert waiting.status == 'needs_input'
    question = waiting.question_id
    answer = 'Check related tests before delivery.'
    store = service.evolution.store
    with monkeypatch.context() as scoped:
        def fault(*args):
            raise RuntimeError('simulated event failure')
        scoped.setattr(store, '_record_transition', fault)
        with pytest.raises(RuntimeError, match='simulated event failure'):
            service.evolution.reply(job, question, answer)
    assert service.evolution.read_question(job, question)['open']
    assert service.evolution.read_job(job) == waiting

    if crash_point == 'after_legacy_answer':
        # The previous release could persist the answer separately from the collecting event.
        with store.transaction() as db:
            db.execute("UPDATE evolution_questions SET status='answered',response=? WHERE id=?", (answer, question))
    else:
        store.answer_question(job, question, answer)
        assert service.evolution.read_job(job).status == 'collecting'
    reopened = PersonalService(service.root)
    with pytest.raises(PortRejected, match='idempotency_conflict'):
        reopened.evolution.reply(job, question, 'Another answer.')
    reopened.evolution.reply(job, question, answer)
    done = completed(reopened, job)
    assert reopened.evolution.reply(job, question, answer) == done
    assert statuses(reopened, job) == ['created', 'collecting', 'needs_input', 'collecting',
                                      'reproducing', 'baseline_ready', 'retesting', 'retest_passed']


def test_retry_publishes_comparison_saved_before_terminal_transition_by_older_worker(tmp_path):
    service, project, _ = fixture(tmp_path)
    request = frozen_request(service, project)
    job = service.evolution.submit_candidate(request)
    original = completed(service, job)
    events = statuses(service, job)
    report = service.evolution.read_comparison(job, original.comparison_ref)
    with service.evolution.store.transaction() as db:
        db.execute("DELETE FROM evolution_job_events WHERE job_id=? AND status=?", (job.job_id, original.status))
        db.execute("UPDATE evolution_jobs SET status='retesting',comparison_ref=NULL WHERE id=?", (job.job_id,))
    reopened = PersonalService(service.root)
    assert reopened.evolution.submit_candidate(request) == job
    assert completed(reopened, job) == original
    assert reopened.evolution.read_comparison(job, original.comparison_ref) == report
    assert statuses(reopened, job) == events
    assert len(list((service.root / 'evolution-runs').iterdir())) == 2
