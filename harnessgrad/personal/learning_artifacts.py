"""Local immutable instruction artifacts backed by the selected Codex project."""
from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path

from harnessgrad.personal import records
from harnessgrad.personal.adapters.codex import CodexAdapter
from harnessgrad.personal.adapters.contracts import HostBinding, SelectedSnapshot, SurfaceError, TargetSelection
from harnessgrad.personal.contracts import SurfaceRef, digest
from harnessgrad.personal.evolution_contracts import (
    ArtifactRef, ArtifactView, CandidateRequest, JobRef, PortRejected, Scope, SnapshotRef,
)
from harnessgrad.personal.evolution_queue import EvolutionQueue
from harnessgrad.personal.evolution_service import RUNNABLE_STATUSES, EvolutionArtifacts, PersonalEvolution

INSTRUCTION_TARGET = 'project-instructions'


class ProjectLearningArtifacts:
    """Only the root AGENTS.md of the service-registered binding is exposed."""

    def __init__(self, root: Path, binding: HostBinding, adapter: CodexAdapter):
        self.binding = binding
        self.scope = Scope(binding.profile_id, binding.project_id)
        self.root = root / digest(self.scope.key())
        self.adapter = adapter

    def _require_scope(self, scope: Scope) -> None:
        if scope != self.scope:
            raise PortRejected('out_of_scope')

    def _read(self, kind: str, ref: str) -> dict:
        try:
            return records.read(self.root / kind, ref)
        except (ValueError, OSError):
            raise PortRejected('out_of_scope') from None

    def _snapshot(self, ref: str) -> SelectedSnapshot:
        return SelectedSnapshot.from_dict(self._read('virtual_snapshot', ref))

    def freeze_snapshot(self, scope: Scope, target_ids: tuple[str, ...]) -> SnapshotRef:
        self._require_scope(scope)
        if target_ids != (INSTRUCTION_TARGET,):
            raise PortRejected('out_of_scope')
        target = TargetSelection(INSTRUCTION_TARGET, 'instruction', SurfaceRef(self.binding.root_id, 'AGENTS.md'))
        try:
            snapshot = self.adapter.collect_selected(self.binding, (target,))
        except SurfaceError as error:
            raise PortRejected(error.code) from None
        ref = records.write(self.root / 'virtual_snapshot', snapshot.as_dict())
        return SnapshotRef(ref, snapshot.snapshot_sha256, target_ids)

    def register_candidate(self, scope: Scope, snapshot_ref: str, files: Mapping[str, str]) -> ArtifactRef:
        self._require_scope(scope)
        snapshot = self._snapshot(snapshot_ref)
        try:
            self.adapter.prepare_extension(snapshot, files)
        except SurfaceError as error:
            raise PortRejected(error.code) from None
        payload = {'files': dict(files)}
        ref = records.write(self.root / 'text_candidate', {'snapshot_ref': snapshot_ref, 'payload': payload})
        return ArtifactRef(ref, digest(payload), 'text_candidate')

    def read_artifact(self, scope: Scope, ref: str, *, kind: str) -> ArtifactView:
        self._require_scope(scope)
        if kind == 'virtual_snapshot':
            snapshot = self._snapshot(ref)
            file, = snapshot.files
            return ArtifactView(ref, snapshot.snapshot_sha256, kind, {'files': {'instruction.md': file.text}})
        if kind == 'text_candidate':
            payload = self._read(kind, ref)['payload']
            return ArtifactView(ref, digest(payload), kind, payload)
        raise PortRejected('out_of_scope')

    def validate_selection(self, request: CandidateRequest) -> None:
        self._require_scope(request.scope)
        snapshot = self._snapshot(request.snapshot_ref)
        candidate = self._read('text_candidate', request.candidate_ref)
        if (request.target_ids != tuple(target.resource_id for target in snapshot.targets)
                or candidate['snapshot_ref'] != request.snapshot_ref):
            raise PortRejected('stale_snapshot')
        try:
            self.adapter.verify_selected(self.binding, snapshot)
        except SurfaceError as error:
            raise PortRejected(error.code) from None

    def publish(self, request: CandidateRequest, registry: EvolutionArtifacts) -> None:
        """Keep frozen D identities on C's side, including requests prepared before C2."""
        scope = request.scope
        self._require_scope(scope)
        selected = self._snapshot(request.snapshot_ref)
        snapshot = self.read_artifact(scope, request.snapshot_ref, kind='virtual_snapshot')
        candidate = self.read_artifact(scope, request.candidate_ref, kind='text_candidate')
        payload = {**snapshot.payload, 'target_ids': [row.resource_id for row in selected.targets],
                   'selected_snapshot': selected.as_dict()}
        registry.register(scope, ArtifactView(snapshot.ref, snapshot.sha256, snapshot.kind, payload))
        registry.register(scope, candidate)


class LearningEvolutionQueue(EvolutionQueue):
    """D uses its scoped evidence reader at admission and C's shared worker after acceptance."""

    def __init__(self, evolution: PersonalEvolution, artifacts, *, read_evidence, scenario_available):
        super().__init__(evolution.store, artifacts, read_evidence=read_evidence,
                         scenario_available=scenario_available, validate_selection=artifacts.validate_selection)
        self.evolution = evolution

    def resume_candidate(self, request: CandidateRequest, job: JobRef) -> None:
        """Recover an existing acknowledgement without authorizing a new admission."""
        if job.scope != request.scope or self.accepted_candidate(request) != job:
            raise PortRejected('out_of_scope')
        if self.read_job(job).status in RUNNABLE_STATUSES:
            # Jobs accepted by the v1 queue may only have D's original frozen records.
            self.artifacts.publish(request, self.evolution.artifacts)
            self.evolution.worker.start(job)

    def submit_candidate(self, request: CandidateRequest) -> JobRef:
        if not isinstance(request, CandidateRequest):
            raise PortRejected('invalid_request')
        # Freeze the worker's inputs before the job becomes visible. The same records
        # also hydrate old D-only acceptances without rereading the live project.
        self.artifacts.publish(request, self.evolution.artifacts)
        job = super().submit_candidate(request)
        self.evolution.worker.start(job)
        return job
