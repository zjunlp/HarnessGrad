"""Submit one saved learning decision and follow its scoped evolution receipts."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import asdict, dataclass
from typing import Protocol

from harnessgrad.personal.evolution_contracts import (
    CandidateRequest, EventPage, EvolutionQueuePort, JobRef, JobView, PortRejected, Scope, event_cursor,
)
from harnessgrad.personal.learning.extension_contracts import ComparisonReport, RunRecord
from harnessgrad.personal.learning.maintenance import MaintenanceService
from harnessgrad.personal.learning.maintenance_contracts import (
    LearningItem, MaintenanceArtifacts, MaintenanceDecision, MaintenanceEntry, MaintenanceRequest, OperationRef,
    TaskContext,
)
from harnessgrad.personal.learning.reflection import ReflectionService
from harnessgrad.personal.learning.reflection_contracts import (
    LearningDecision, ReflectionInput, ReflectionReceipt, SnapshotRef,
)
from harnessgrad.personal.learning.service import LearningService
from harnessgrad.personal.learning.store import EvidenceUnavailable

SCENARIO_ID = 'python-related-tests'


def _supports_retest_pass(run: RunRecord) -> bool:
    candidate = run.phase == 'candidate'
    if run.judge_result != ('met' if candidate else 'not_met'):
        return False
    if run.scenario_id != SCENARIO_ID:
        return True
    return type(run.exit_code) is int and (run.exit_code == 0) == candidate


class ReviewReader(Protocol):
    def read_comparison(self, job: JobRef, report_ref: str) -> ComparisonReport: ...
    def read_run(self, job: JobRef, run_ref: str) -> RunRecord: ...


@dataclass(frozen=True)
class LearningReview:
    report: ComparisonReport
    baseline: tuple[RunRecord, ...]
    candidate: tuple[RunRecord, ...]


class LearningSubmissions:
    def __init__(self, scope: Scope, intake: LearningService, reflection: ReflectionService,
                 artifacts: MaintenanceArtifacts, queue: EvolutionQueuePort, reports: ReviewReader | None,
                 *, local_comparison: Callable[[JobRef, str], dict] | None = None,
                 maintenance: MaintenanceService | None = None):
        self.scope = scope
        self.intake = intake
        self.reflection = reflection
        self.artifacts = artifacts
        self.queue = queue
        self.reports = reports
        self.local_comparison = local_comparison
        self._maintenance = maintenance or MaintenanceService(intake.store, artifacts, queue)

    def submit_decision(self, seq: int) -> ReflectionReceipt:
        """A durable decision sequence remains usable after the source cursor advances."""
        if event_cursor(seq) == 0:
            raise PortRejected('invalid_cursor')
        rows = self.intake.store.read_receipts(self.scope, after=seq - 1, limit=1)
        if not rows or rows[0].seq != seq:
            raise PortRejected('out_of_scope')
        decision = rows[0].decision
        if decision.status != 'triggered':
            return ReflectionReceipt(LearningDecision('deferred', reason_code='evidence_not_triggered'))
        try:
            self.intake.store.read_reflection_evidence(self.scope, decision.evidence_refs)
            prior = self.reflection.reflections.frozen_candidate(self.scope, decision.evidence_refs)
            if prior is None:
                snapshot = self.artifacts.freeze_snapshot(self.scope, ('project-instructions',))
            else:
                snapshot = SnapshotRef(prior.snapshot_ref, prior.snapshot_sha256, prior.target_ids)
            request = ReflectionInput(self.scope, decision.evidence_refs, snapshot, SCENARIO_ID)
            return self.reflection.submit(request)
        except EvidenceUnavailable as error:
            return ReflectionReceipt(LearningDecision('deferred', reason_code=str(error)))
        except PortRejected as error:
            return ReflectionReceipt(LearningDecision('deferred', reason_code=error.reason_code))

    def track_job(self, job_id: str, *, legacy_text: str | None = None) -> LearningItem:
        """Open an acknowledged D2 submission for maintenance without repeating reflection."""
        return self._maintenance.track_job(JobRef(*self.scope.key(), job_id), legacy_text=legacy_text)

    def request_maintenance(self, request: MaintenanceRequest) -> MaintenanceDecision:
        if request.scope != self.scope:
            raise PortRejected('out_of_scope')
        return self._maintenance.request_maintenance(request)

    def submit_maintenance_candidate(self, decision_id: str) -> MaintenanceDecision:
        return self._maintenance.submit_candidate(self.scope, decision_id)

    def read_item_history(self, item_id: str) -> tuple[LearningItem, ...]:
        return self._maintenance.read_history(self.scope, item_id)

    def read_item_actions(self, item_id: str) -> tuple[MaintenanceEntry, ...]:
        return self._maintenance.items.item_actions(self.scope, item_id)

    def select_context(self, context: TaskContext) -> tuple[LearningItem, ...]:
        return self._maintenance.select_context(self.scope, context)

    def request_rollback(self, decision_id: str, authorization_ref: str) -> OperationRef:
        return self._maintenance.request_rollback(self.scope, decision_id, authorization_ref)

    def reconcile_learning_item(self, item_id: str, operation: OperationRef) -> LearningItem:
        return self._maintenance.reconcile_learning_item(self.scope, item_id, operation)

    def _candidate_for_job(self, job: JobRef) -> CandidateRequest | None:
        candidate = self.reflection.reflections.candidate_for_job(job)
        if candidate is not None:
            return candidate
        record = self._maintenance.items.action(self.scope, 'job_id', job.job_id)
        return record.decision.candidate if record and record.decision.job == job else None

    def read_job(self, job_id: str) -> JobView:
        job = JobRef(*self.scope.key(), job_id)
        view = self.queue.read_job(job)
        if view.job != job:
            raise PortRejected('out_of_scope')
        return view

    def read_events(self, job_id: str, *, after: int) -> EventPage:
        job = JobRef(*self.scope.key(), job_id)
        page = self.queue.read_events(job, after=event_cursor(after))
        if any(event.job != job for event in page.events):
            raise PortRejected('out_of_scope')
        if (page.events and page.events[0].seq <= after) or (not page.events and page.next_after != after):
            raise PortRejected('invalid_cursor')
        return page

    def _read_local_review(self, view: JobView) -> dict:
        if self.local_comparison is None:
            raise PortRejected('unavailable')
        report = self.local_comparison(view.job, view.comparison_ref)
        if report.get('job') != asdict(view.job) or report.get('comparison_ref') != view.comparison_ref:
            raise PortRejected('out_of_scope')
        frozen = self._candidate_for_job(view.job)
        if (not frozen or frozen.scope != view.job.scope or report.get('candidate_id') != view.candidate_id
                or view.candidate_id != frozen.candidate_ref
                or report.get('candidate_sha256') != frozen.candidate_sha256
                or report.get('snapshot_sha256') != frozen.snapshot_sha256
                or report.get('scenario_id') != frozen.scenario_id or report.get('status') != view.status):
            raise PortRejected('invalid_comparison_report')
        for phase in ('baseline', 'candidate'):
            run = report.get(phase)
            if (not isinstance(run, dict) or run.get('phase') != phase or not run.get('run_ref')
                    or run.get('scenario_id') != frozen.scenario_id):
                raise PortRejected('invalid_run_receipt')
        baseline, candidate = report['baseline'], report['candidate']
        if baseline['run_ref'] == candidate['run_ref'] or (view.status == 'retest_passed' and (
                report.get('comparable') is not True or not baseline.get('command')
                or baseline['command'] != candidate.get('command')
                or any(run.get('source_unchanged') is not True or run.get('timed_out') is not False
                       or run.get('reason_code') or type(run.get('exit_code')) is not int
                       for run in (baseline, candidate))
                or baseline['exit_code'] == 0 or candidate['exit_code'] != 0)):
            raise PortRejected('invalid_comparison_report')
        return report

    def read_review(self, job_id: str) -> LearningReview | dict | None:
        view = self.read_job(job_id)
        if view.comparison_ref is None:
            return None
        if self.reports is None:
            return self._read_local_review(view)
        job = view.job
        report = self.reports.read_comparison(job, view.comparison_ref)
        if (report.report_ref, report.job) != (view.comparison_ref, job):
            raise PortRejected('out_of_scope')
        if (report.candidate_id is not None and report.candidate_id != view.candidate_id
                or view.status in ('not_reproduced', 'retest_passed', 'retest_failed', 'not_comparable')
                and report.verdict != view.status):
            raise PortRejected('invalid_comparison_report')
        refs = report.baseline_run_refs + report.candidate_run_refs
        if len(set(refs)) != len(refs):
            raise PortRejected('invalid_comparison_report')
        frozen = self._candidate_for_job(job)
        if (frozen and report.candidate_sha256 is not None
                and report.candidate_sha256 != frozen.candidate_sha256):
            raise PortRejected('invalid_comparison_report')

        def runs(refs: tuple[str, ...], phase: str) -> tuple[RunRecord, ...]:
            result = []
            for ref in refs:
                run = self.reports.read_run(job, ref)
                if (run.job, run.run_ref) != (job, ref):
                    raise PortRejected('out_of_scope')
                if run.phase != phase or run.fixture != report.fixture:
                    raise PortRejected('invalid_run_receipt')
                if frozen and (run.scenario_id, run.snapshot_sha256) != (frozen.scenario_id, frozen.snapshot_sha256):
                    raise PortRejected('invalid_run_receipt')
                result.append(run)
            return tuple(result)

        baseline = runs(report.baseline_run_refs, 'baseline')
        candidate = runs(report.candidate_run_refs, 'candidate')
        if any(run.prepared_sha256 != report.candidate_sha256 for run in candidate):
            raise PortRejected('invalid_comparison_report')
        if report.verdict == 'retest_passed' and (
                not report.comparable or not report.candidate_id or not report.candidate_sha256
                or not baseline or not candidate or report.reason_code == 'execution_timeout'
                or any(run.status != 'executed' or run.reason_code == 'execution_timeout'
                       or not _supports_retest_pass(run) or not run.command or run.command != baseline[0].command
                       for run in (*baseline, *candidate))
                or len({(run.scenario_id, run.scenario_sha256, run.snapshot_sha256)
                        for run in (*baseline, *candidate)}) != 1):
            raise PortRejected('invalid_comparison_report')
        return LearningReview(report, baseline, candidate)
