"""C3 acceptance tests: explicit grants, atomic apply and auditable rollback."""
from __future__ import annotations

import sqlite3
import time

import pytest
from test_personal_evolution_service import (
    INSTRUCTION_RULE,
    fixture,
    frozen_request,
    running,
)

from harnessgrad.personal.adapters import codex
from harnessgrad.personal.evolution_contracts import PortRejected, Scope
from harnessgrad.personal.learning.maintenance_contracts import (
    ApplyRequest,
    RollbackRequest,
)
from harnessgrad.personal.service import PersonalService
from harnessgrad.personal.version_service import PersonalVersionService

pytestmark = pytest.mark.skipif(not codex._secure_access_available(),
                                reason='safe selected access unavailable')


def reviewed(service, project_id):
    request = frozen_request(service, project_id)
    job = service.evolution.submit_candidate(request)
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        view = service.evolution.read_job(job)
        if view.status == 'retest_passed':
            return request, job
        if view.status not in ('created', 'collecting', 'reproducing', 'baseline_ready',
                               'proposing', 'validating', 'retesting'):
            pytest.fail(f'review failed: {view}')
        time.sleep(.02)
    pytest.fail('review did not finish')


def test_apply_requires_a_job_bound_grant_and_replays_after_restart(tmp_path):
    original = 'Keep changelogs concise.\n'
    service, project_id, instruction = fixture(tmp_path, text=original)
    candidate, job = reviewed(service, project_id)
    request = ApplyRequest(job, 'grant-apply', 'apply-once')

    with pytest.raises(PortRejected, match='authorization_required'):
        service.versions.request_apply(request)
    assert instruction.read_text() == original

    service.versions.authorize(job, 'apply', 'grant-apply')
    operation = service.versions.request_apply(request)
    assert instruction.read_text() == original + INSTRUCTION_RULE + '\n'
    view = service.versions.read_operation(operation)
    assert (view.kind, view.status) == ('apply', 'applied')
    receipt = service.versions.read_version_receipt(job, view.version_receipt_ref)
    assert receipt.operation == operation
    assert (receipt.candidate_id, receipt.candidate_sha256) == (
        candidate.candidate_ref, candidate.candidate_sha256)
    assert receipt.before_version_ref != receipt.after_version_ref
    assert receipt.entries[0].status == 'applied'
    assert service.snapshot()['stage'] == 'C3'
    assert service.snapshot()['harness_changes'] == 1
    assert service.snapshot()['read_only'] is False
    with pytest.raises(PortRejected, match='authorization_required'):
        service.versions.request_apply(ApplyRequest(job, 'grant-apply', 'second-operation'))

    reopened = PersonalService(service.root)
    assert reopened.versions.request_apply(request) == operation
    assert reopened.versions.read_version_receipt(job, receipt.receipt_ref) == receipt
    current = reopened.versions.read_current_versions(Scope('default', project_id),
                                                       candidate.target_ids)
    assert current == reopened.versions.read_version_targets(
        Scope('default', project_id), receipt.after_version_ref, candidate.target_ids)


def test_apply_rejects_baseline_drift_without_overwriting_it(tmp_path):
    service, project_id, instruction = fixture(tmp_path)
    _, job = reviewed(service, project_id)
    instruction.write_text('Changed outside HarnessGrad.\n')
    service.versions.authorize(job, 'apply', 'grant-drift')

    with pytest.raises(PortRejected, match='version_conflict'):
        service.versions.request_apply(ApplyRequest(job, 'grant-drift', 'drifted-apply'))
    assert instruction.read_text() == 'Changed outside HarnessGrad.\n'


def test_loopback_api_keeps_authorization_apply_and_audit_reads_separate(tmp_path):
    service, project_id, instruction = fixture(tmp_path)
    _, job = reviewed(service, project_id)
    base = f'projects/{project_id}/evolution/{job.job_id}'
    with running(service) as request:
        assert request(base + '/apply', {
            'authorization_ref': 'api-grant', 'idempotency_key': 'api-apply',
        })[0] == 409
        status, grant = request(base + '/authorizations', {
            'kind': 'apply', 'authorization_ref': 'api-grant', 'confirmed': True,
        })
        assert status == 200 and grant == {'authorization_ref': 'api-grant'}
        status, operation = request(base + '/apply', {
            'authorization_ref': 'api-grant', 'idempotency_key': 'api-apply',
        })
        assert status == 200
        operation_id = operation['operation_id']
        status, view = request(base + '/operations/' + operation_id)
        assert status == 200 and (view['kind'], view['status']) == ('apply', 'applied')
        status, receipt = request(base + '/receipts/' + view['version_receipt_ref'])
        assert status == 200 and receipt['operation'] == operation
    assert INSTRUCTION_RULE in instruction.read_text()


def test_rollback_requires_a_separate_grant_and_preserves_external_edits(tmp_path):
    original = 'Keep changelogs concise.\n'
    service, project_id, instruction = fixture(tmp_path, text=original)
    candidate, job = reviewed(service, project_id)
    service.versions.authorize(job, 'apply', 'grant-apply')
    applied = service.versions.request_apply(ApplyRequest(job, 'grant-apply', 'apply'))
    applied_view = service.versions.read_operation(applied)
    receipt = service.versions.read_version_receipt(job, applied_view.version_receipt_ref)
    scope = Scope('default', project_id)
    expected = service.versions.read_current_versions(scope, candidate.target_ids)
    rollback = RollbackRequest(job, receipt.before_version_ref, expected,
                               'grant-rollback', 'rollback')

    with pytest.raises(PortRejected, match='authorization_required'):
        service.versions.request_rollback(rollback)
    service.versions.authorize(job, 'rollback', 'grant-rollback')
    rolled_back = service.versions.request_rollback(rollback)
    assert instruction.read_text() == original
    rollback_view = service.versions.read_operation(rolled_back)
    assert (rollback_view.kind, rollback_view.status) == ('rollback', 'rolled_back')
    rollback_receipt = service.versions.read_version_receipt(job, rollback_view.version_receipt_ref)
    assert rollback_receipt.entries[0].after_sha256 == receipt.entries[0].before_sha256

    # A fresh apply followed by an outside edit cannot be silently rolled back.
    second_service, second_project, second_instruction = fixture(tmp_path / 'second', text=original)
    second_candidate, second_job = reviewed(second_service, second_project)
    second_service.versions.authorize(second_job, 'apply', 'grant-apply')
    second_applied = second_service.versions.request_apply(
        ApplyRequest(second_job, 'grant-apply', 'apply'))
    second_receipt = second_service.versions.read_version_receipt(
        second_job, second_service.versions.read_operation(second_applied).version_receipt_ref)
    second_expected = second_service.versions.read_current_versions(
        Scope('default', second_project), second_candidate.target_ids)
    second_instruction.write_text('Owner edit after apply.\n')
    second_service.versions.authorize(second_job, 'rollback', 'grant-rollback')
    with pytest.raises(PortRejected, match='rollback_conflict'):
        second_service.versions.request_rollback(RollbackRequest(
            second_job, second_receipt.before_version_ref, second_expected,
            'grant-rollback', 'rollback'))
    assert second_instruction.read_text() == 'Owner edit after apply.\n'


def test_rollback_retry_recovers_a_replace_published_before_its_receipt(tmp_path, monkeypatch):
    original = 'Keep changelogs concise.\n'
    service, project_id, instruction = fixture(tmp_path, text=original)
    candidate, job = reviewed(service, project_id)
    service.versions.authorize(job, 'apply', 'apply-grant')
    applied = service.versions.request_apply(ApplyRequest(job, 'apply-grant', 'apply'))
    receipt = service.versions.read_version_receipt(
        job, service.versions.read_operation(applied).version_receipt_ref)
    expected = service.versions.read_current_versions(Scope('default', project_id),
                                                       candidate.target_ids)
    rollback = RollbackRequest(job, receipt.before_version_ref, expected,
                               'rollback-grant', 'rollback')
    service.versions.authorize(job, 'rollback', 'rollback-grant')
    complete = service.versions._complete

    def crash_after_replace(*_args, **_kwargs):
        raise RuntimeError('simulated receipt crash')

    monkeypatch.setattr(service.versions, '_complete', crash_after_replace)
    with pytest.raises(RuntimeError, match='simulated receipt crash'):
        service.versions.request_rollback(rollback)
    assert instruction.read_text() == original

    reopened = PersonalService(service.root)
    operation = reopened.versions.request_rollback(rollback)
    assert reopened.versions.read_operation(operation).status == 'rolled_back'
    assert reopened.versions.read_version_receipt(
        job, reopened.versions.read_operation(operation).version_receipt_ref).before_version_ref
    monkeypatch.setattr(service.versions, '_complete', complete)


def test_version_store_refuses_unknown_schema_without_rewriting_it(tmp_path):
    root = tmp_path / 'state'
    root.mkdir()
    path = root / 'versions.sqlite3'
    PersonalVersionService(root, None, None)
    with sqlite3.connect(path) as db:
        db.execute('CREATE TABLE foreign_state(value TEXT)')
        db.execute("INSERT INTO foreign_state VALUES ('preserve')")
    before = path.read_bytes()
    with pytest.raises(ValueError, match='unrecognized'):
        PersonalVersionService(root, None, None)
    assert path.read_bytes() == before
