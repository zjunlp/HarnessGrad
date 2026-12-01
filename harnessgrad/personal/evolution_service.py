"""Personal-service assembly for frozen artifacts and offline evolution review."""
from __future__ import annotations

from collections.abc import Mapping
from contextlib import ExitStack
from dataclasses import asdict
from pathlib import Path
import sqlite3
from threading import Event, Thread

from harnessgrad.personal.adapters.contracts import PreparedExtension, SelectedSnapshot, SurfaceError
from harnessgrad.personal.contracts import digest
from harnessgrad.personal.evolution_contracts import (
    ArtifactRef,
    ArtifactView,
    CandidateRequest,
    EventPage,
    JobRef,
    JobView,
    PortRejected,
    Scope,
    validate_conditions,
)
from harnessgrad.personal.evolution_queue import EvolutionQueue, EvolutionQueueStore
from harnessgrad.personal.execution_lock import ExecutionLockUnavailable, execution_lock
from harnessgrad.personal.reproduction import (
    INSTRUCTION_REPRODUCTION,
    INSTRUCTION_SCENARIO,
    ReproductionScenario,
    RunRecord,
    ScenarioMismatch,
    compare_runs,
    instruction_scenario,
    run_scenario,
)


RUNNABLE_STATUSES = frozenset({
    'created', 'collecting', 'reproducing', 'baseline_ready', 'proposing', 'validating', 'retesting',
})


class EvolutionArtifacts:
    """Scoped durable artifacts; no caller supplies physical project paths."""

    def __init__(self, store: EvolutionQueueStore):
        self.store = store

    def read_artifact(self, scope: Scope, ref: str, *, kind: str) -> ArtifactView:
        return self.store.read_artifact(scope, ref, kind=kind)

    def register(self, scope: Scope, artifact: ArtifactView) -> ArtifactView:
        return self.store.register_artifact(scope, artifact)

    def register_candidate(
        self, scope: Scope, snapshot_ref: str, files: Mapping[str, str],
    ) -> ArtifactRef:
        self.read_artifact(scope, snapshot_ref, kind='virtual_snapshot')
        try:
            payload = {'files': dict(files)}
        except (TypeError, ValueError):
            raise PortRejected('invalid_request') from None
        sha = digest(payload)
        artifact = ArtifactView('candidate_' + sha, sha, 'text_candidate', payload)
        self.register(scope, artifact)
        return ArtifactRef(artifact.ref, artifact.sha256, artifact.kind)

    def register_snapshot(self, scope: Scope, snapshot: SelectedSnapshot) -> ArtifactView:
        if snapshot.binding.profile_id != scope.profile_id or snapshot.binding.project_id != scope.project_id:
            raise PortRejected('out_of_scope')
        by_surface = {(row.surface.root_id, row.surface.path): row.text for row in snapshot.files}
        files = {row.virtual_path: by_surface[(row.surface.root_id, row.surface.path)]
                 for row in snapshot.surface_map}
        payload = {
            'target_ids': [row.resource_id for row in snapshot.targets],
            'files': files,
            'selected_snapshot': snapshot.as_dict(),
        }
        artifact = ArtifactView('snapshot_' + snapshot.snapshot_sha256, snapshot.snapshot_sha256,
                                'virtual_snapshot', payload)
        return self.register(scope, artifact)


class EvolutionWorker:
    """Run one bounded offline comparison per durable queue job."""

    def __init__(self, root: Path, queue: EvolutionQueue, *, verify_snapshot):
        self.root = root
        self.queue = queue
        self.verify_snapshot = verify_snapshot
        self._closing = Event()

    def close(self) -> None:
        self._closing.set()

    def start(self, job: JobRef) -> JobView:
        view = self.queue.read_job(job)
        if view.status in ('created', 'collecting', 'needs_input'):
            request = self.queue.store.read_request(job)
            if not request.conditions:
                self.queue.store.require_answer(
                    job, 'question_' + digest(asdict(job))[:32],
                    'Which concrete condition should the fixed Python review scenario verify?',
                )
                view = self.queue.read_job(job)
        if view.status not in RUNNABLE_STATUSES:
            return view
        path = self.queue.store.path.with_name('evolution-' + digest(asdict(job)) + '.lock')
        with ExitStack() as claim:
            try:
                claim.enter_context(execution_lock(path, kind='evolution'))
            except ExecutionLockUnavailable:
                return self.queue.read_job(job)
            # Another instance may have finished since the initial read.
            view = self.queue.read_job(job)
            if view.status not in RUNNABLE_STATUSES:
                return view
            owner = claim.pop_all()
            try:
                Thread(target=self._run, args=(owner, view), name='personal-evolution', daemon=True).start()
            except RuntimeError:
                owner.close()
                raise
        return self.queue.read_job(job)

    def reply(self, job: JobRef, question_id: str, answer: str) -> JobView:
        self.queue.store.answer_question(job, question_id, answer)
        return self.start(job)

    def _run(self, owner: ExitStack, view: JobView) -> None:
        with owner:
            self._review(view)

    def _run_phase(self, job: JobRef, scenario: ReproductionScenario, phase: str) -> RunRecord:
        # The immutable receipt lets a replacement worker reuse a completed phase.
        ref = phase + '_' + digest(asdict(job))
        try:
            artifact = self.queue.store.read_artifact(job.scope, ref, kind='evolution_run')
        except PortRejected as error:
            if error.reason_code != 'out_of_scope':
                raise
        else:
            return RunRecord(**{**artifact.payload, 'command': tuple(artifact.payload['command'])})
        run = run_scenario(scenario, self.root, phase=phase)
        payload = asdict(run)
        self.queue.store.register_artifact(job.scope, ArtifactView(ref, digest(payload), 'evolution_run', payload))
        return run

    def _review(self, view: JobView) -> None:
        job = view.job
        try:
            request = self.queue.store.read_request(job)
            if view.status == 'retesting':
                saved = self.queue.store.published_report(job)
                if saved:
                    self.queue.transition(job, saved['status'], reason_code=saved['reason_code'],
                                          comparison_ref=saved['comparison_ref'])
                    return
            if self._closing.is_set():
                self.queue.transition(job, 'interrupted', reason_code='service_stopping')
                return
            snapshot = self.queue.artifacts.read_artifact(
                request.scope, request.snapshot_ref, kind='virtual_snapshot')
            candidate = self.queue.artifacts.read_artifact(
                request.scope, request.candidate_ref, kind='text_candidate')
            if snapshot.sha256 != request.snapshot_sha256 or candidate.sha256 != request.candidate_sha256:
                raise PortRejected('stale_snapshot')
            self.verify_snapshot(request.scope, snapshot)
            if request.scenario_id != INSTRUCTION_SCENARIO:
                raise ScenarioMismatch('scenario_mismatch')
            scenario = instruction_scenario(snapshot.payload['files'], candidate.payload['files'])
            if view.status not in ('reproducing', 'baseline_ready', 'retesting'):
                view = self.queue.transition(job, 'reproducing')
            baseline = self._run_phase(job, scenario, 'baseline')
            if view.status == 'reproducing':
                view = self.queue.transition(job, 'baseline_ready', reason_code=baseline.reason_code)
            if self._closing.is_set():
                self.queue.transition(job, 'interrupted', reason_code='service_stopping')
                return
            if view.status != 'retesting':
                self.queue.transition(job, 'retesting')
            revised = self._run_phase(job, scenario, 'candidate')
            report = compare_runs(scenario.scenario_id, baseline, revised, self.root)
            verification_status, label = {
                'retest_passed': ('instruction_text_verified', '已验证指令文本'),
                'retest_failed': ('instruction_text_failed', '候选指令文本未满足要求'),
                'not_reproduced': ('baseline_passed', '原版本已满足文本要求'),
                'not_comparable': ('inconclusive', '指令文本复测无可比结论'),
            }[report.status]
            body = {
                **asdict(report), 'job': asdict(job), 'snapshot_sha256': request.snapshot_sha256,
                'candidate_id': request.candidate_ref, 'candidate_sha256': request.candidate_sha256,
                'verification': {'status': verification_status, 'label': label,
                                 'later_behavior': 'unmeasured'},
            }
            self.queue.transition(job, report.status, reason_code=report.reason_code,
                                  comparison_ref=report.comparison_ref, report=body)
        except ScenarioMismatch:
            self.queue.transition(job, 'not_comparable', reason_code='scenario_mismatch')
        except PortRejected as error:
            self.queue.transition(job, 'failed', reason_code=error.reason_code)
        except (KeyError, OSError, RuntimeError, sqlite3.Error, ValueError):
            self.queue.transition(job, 'failed', reason_code='runner_unavailable')


class PersonalEvolution:
    """Public personal-service use cases over the real C queue."""

    def __init__(self, root: Path, feedback, adapter):
        self.store = EvolutionQueueStore(root / 'evolution.sqlite3')
        self.artifacts = EvolutionArtifacts(self.store)
        self.feedback = feedback
        self.adapter = adapter
        self.queue = EvolutionQueue(
            self.store, self.artifacts, read_evidence=self._read_evidence,
            scenario_available=lambda scope, scenario: scenario == INSTRUCTION_SCENARIO,
        )
        self.worker = EvolutionWorker(root, self.queue, verify_snapshot=self._verify_snapshot)

    def close(self) -> None:
        self.worker.close()

    def _read_evidence(self, scope: Scope, ref: str):
        if scope.profile_id != 'default':
            raise PortRejected('out_of_scope')
        try:
            return self.feedback.get(scope.project_id, ref)
        except ValueError:
            raise PortRejected('out_of_scope') from None

    def _verify_snapshot(self, scope: Scope, artifact: ArtifactView) -> None:
        try:
            snapshot = SelectedSnapshot.from_dict(artifact.payload['selected_snapshot'])
            if (snapshot.binding.profile_id, snapshot.binding.project_id) != scope.key():
                raise PortRejected('out_of_scope')
            self.adapter.verify_selected(snapshot.binding, snapshot)
        except SurfaceError as error:
            raise PortRejected(error.code) from None
        except (KeyError, TypeError, ValueError):
            raise PortRejected('stale_snapshot') from None

    def submit_candidate(self, request: CandidateRequest) -> JobRef:
        job = self.queue.submit_candidate(request)
        self.worker.start(job)
        return job

    def submit_proposal(
        self, project_id: str, feedback_id: str, snapshot: SelectedSnapshot,
        prepared: PreparedExtension, candidate_files: Mapping[str, str], *,
        intent: str, conditions: tuple[str, ...], reproduction: Mapping[str, str],
    ) -> JobRef:
        if reproduction != INSTRUCTION_REPRODUCTION:
            raise PortRejected('scenario_unavailable')
        try:
            validate_conditions(conditions)
        except ValueError:
            raise PortRejected('invalid_conditions') from None
        scope = Scope(snapshot.binding.profile_id, project_id)
        if (prepared.project_id, prepared.profile_id, prepared.binding_sha256,
                prepared.snapshot_sha256) != (
                project_id, scope.profile_id, snapshot.binding_sha256, snapshot.snapshot_sha256):
            raise PortRejected('stale_snapshot')
        try:
            submitted_files = dict(candidate_files)
        except (TypeError, ValueError):
            raise PortRejected('invalid_request') from None
        baseline_by_surface = {
            (row.surface.root_id, row.surface.path): row.text for row in snapshot.files
        }
        changed_by_surface = {
            (row.surface.root_id, row.surface.path): row.after_text for row in prepared.changes
        }
        expected_files = {
            row.virtual_path: changed_by_surface.get(
                (row.surface.root_id, row.surface.path),
                baseline_by_surface[(row.surface.root_id, row.surface.path)],
            ) for row in snapshot.surface_map
        }
        if submitted_files != expected_files:
            raise PortRejected('invalid_request')
        frozen = self.artifacts.register_snapshot(scope, snapshot)
        candidate = self.artifacts.register_candidate(scope, frozen.ref, submitted_files)
        request = CandidateRequest(
            *scope.key(), tuple(row.resource_id for row in snapshot.targets), frozen.ref,
            frozen.sha256, candidate.ref, candidate.sha256, (feedback_id,), intent,
            conditions, reproduction['scenario'], 'proposal_' + feedback_id,
        )
        return self.submit_candidate(request)

    def resume_proposal(self, project_id: str, feedback_id: str, result: Mapping) -> None:
        ref = result['evolution_job']
        job = JobRef('default', project_id, ref['job_id'])
        if ref != asdict(job):
            raise PortRejected('out_of_scope')
        request = self.store.read_request(job)
        if (request.scope != job.scope or request.evidence_refs != (feedback_id,)
                or request.idempotency_key != 'proposal_' + feedback_id
                or request.snapshot_sha256 != result['snapshot_sha256']
                or ('candidate_sha256' in result and request.candidate_sha256 != result['candidate_sha256'])
                or self.queue.accepted_candidate(request) != job):
            raise PortRejected('out_of_scope')
        self.worker.start(job)

    def read_job(self, job: JobRef) -> JobView:
        return self.queue.read_job(job)

    def read_events(self, job: JobRef, *, after: int) -> EventPage:
        return self.queue.read_events(job, after=after)

    def read_comparison(self, job: JobRef, ref: str) -> dict:
        return self.store.read_report(job, ref)

    def read_question(self, job: JobRef, ref: str) -> dict:
        return self.store.read_question(job, ref)

    def reply(self, job: JobRef, question_id: str, answer: str) -> JobView:
        return self.worker.reply(job, question_id, answer)
