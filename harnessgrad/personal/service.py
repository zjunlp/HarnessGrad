"""Owned local use cases for feedback and read-only proposals."""
from __future__ import annotations

import os
import stat
import sys
from collections.abc import Callable
from dataclasses import asdict
from pathlib import Path

from harnessgrad.personal.adapters.codex import CodexAdapter
from harnessgrad.personal.adapters.contracts import HostBinding
from harnessgrad.personal.contracts import decode, source_events
from harnessgrad.personal.event_store import EventStore
from harnessgrad.personal.evolution_contracts import Scope, SnapshotRef
from harnessgrad.personal.evolution_service import PersonalEvolution
from harnessgrad.personal.inputs import PersonalFeedback
from harnessgrad.personal.learning.contracts import LearningPolicyUpdate, LearningSource
from harnessgrad.personal.learning.maintenance import MaintenanceService
from harnessgrad.personal.learning.maintenance_contracts import VersionPort
from harnessgrad.personal.learning.reflection import ReflectionService
from harnessgrad.personal.learning.reflection_contracts import ExistingExperience
from harnessgrad.personal.learning.service import LearningService
from harnessgrad.personal.learning.store import LearningStore
from harnessgrad.personal.learning.submissions import (
    SCENARIO_ID,
    LearningSubmissions,
    ReviewReader,
)
from harnessgrad.personal.learning_artifacts import (
    LearningEvolutionQueue,
    ProjectLearningArtifacts,
)
from harnessgrad.personal.profile import ModelSettings
from harnessgrad.personal.proposal_jobs import INSTRUCTION, ProposalWorker
from harnessgrad.personal.proposal_run_store import ProposalUnavailable
from harnessgrad.personal.version_service import PersonalVersionService

REPOSITORY = Path(__file__).resolve().parents[2]


def plain_directory(path: Path) -> Path:
    absolute = path.expanduser().absolute()
    for candidate in (absolute, *absolute.parents):
        if candidate.is_symlink() or candidate.is_junction():
            raise ValueError('selected directory must not traverse links or junctions')
    return absolute.resolve()


def state_directory(path: Path, *, databases: tuple[str, ...] = (
        'personal.sqlite3', 'evolution.sqlite3', 'versions.sqlite3')) -> Path:
    root = plain_directory(path)
    if root.is_relative_to(REPOSITORY):
        raise ValueError('personal state must be outside the checkout')
    root.mkdir(parents=True, exist_ok=True)
    sidecars = ('', '-wal', '-shm', '-journal')
    for name in ('connection.json', *(db + suffix for db in databases for suffix in sidecars)):
        target = root / name
        try:
            metadata = target.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
            raise ValueError('personal state files must be ordinary single-link files')
    return root


def read_import(path: Path) -> dict:
    from harnessgrad.personal.contracts import MAX_BYTES
    # This reader accepts an explicit synthetic fixture, never a session directory.
    if path.is_symlink() or not path.is_file():
        raise ValueError('import must select one ordinary JSON fixture')
    with path.open('rb') as handle:
        before = os.fstat(handle.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise ValueError('import must be a single-link regular file')
        raw = handle.read(MAX_BYTES + 1)
        after = os.fstat(handle.fileno())
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise ValueError('import changed while reading')
    return decode(raw)


class PersonalService:
    def __init__(self, state_root: Path, *, codex: Path | None = None, managed_hooks: bool = False,
                 proposal_settings: ModelSettings | None = None, proposal_client=None):
        self.root = state_directory(state_root)
        self.store = EventStore(self.root / 'personal.sqlite3')
        self.codex = codex
        self.managed_hooks = managed_hooks
        self.adapter = CodexAdapter()
        self.evolution = PersonalEvolution(self.root, self.store.feedback, self.adapter)
        self.versions = PersonalVersionService(self.root, self.evolution, self.adapter)
        self.capabilities = self.adapter.probe(None, managed_hooks=managed_hooks).as_dict()
        if proposal_settings is None and proposal_client is not None:
            raise ValueError('proposal fixtures need explicit model settings')
        self.proposals = (ProposalWorker(self.store, self.adapter, proposal_settings, fixture_client=proposal_client,
                                         evolution_submit=self._submit_proposal_evolution)
                          if proposal_settings is not None else None)

    def _submit_proposal_evolution(self, *args, **kwargs) -> dict:
        return asdict(self.evolution.submit_proposal(*args, **kwargs))

    def probe(self) -> dict:
        self.capabilities = self.adapter.probe(self.codex, managed_hooks=self.managed_hooks).as_dict()
        return self.capabilities

    def add_project(self, path: Path) -> dict:
        root = plain_directory(path)
        if not root.is_dir():
            raise ValueError('project must be an existing directory')
        if self.root.is_relative_to(root) or root.is_relative_to(self.root):
            raise ValueError('project and personal state must not overlap')
        return self.store.add_project(root)

    def import_session(self, project_id: str, value: dict) -> dict:
        return self.store.import_events(project_id, source_events(value))

    def open_learning(
        self, project_id: str, source: LearningSource, *, ask: Callable[[str], dict],
        read_existing: Callable[[Scope, SnapshotRef], tuple[ExistingExperience, ...]],
        confirm_policy: Callable[[LearningPolicyUpdate], bool] | None = None,
        reports: ReviewReader | None = None, versions: VersionPort | None = None,
    ) -> LearningSubmissions:
        """Wire the explicitly selected source and registered project to the local C queue."""
        project_root = self.store.project_root(project_id)
        scope = Scope('default', project_id)
        root = state_directory(self.root, databases=('learning.sqlite3', 'evolution.sqlite3'))
        binding = HostBinding(scope.profile_id, project_id, 'project', project_root, None, sys.platform, 'bypass')
        artifacts = ProjectLearningArtifacts(root / 'evolution-artifacts', binding, self.adapter)
        store = LearningStore(root / 'learning.sqlite3')
        intake = LearningService(store, source, confirm_policy=confirm_policy)
        queue = LearningEvolutionQueue(self.evolution, artifacts,
            read_evidence=lambda owner, ref: store.read_reflection_evidence(owner, (ref,)),
            scenario_available=lambda owner, scenario: owner == scope and scenario == SCENARIO_ID)
        reflection = ReflectionService(store, artifacts, queue, ask=ask, read_existing=read_existing,
                                       resume_candidate=queue.resume_candidate)
        maintenance = MaintenanceService(store, artifacts, queue, versions,
                                         accepted_candidate=queue.accepted_candidate,
                                         resume_candidate=queue.resume_candidate)
        return LearningSubmissions(scope, intake, reflection, artifacts, queue, reports,
                                   local_comparison=self.evolution.read_comparison, maintenance=maintenance)

    def submit_feedback(self, value: dict) -> dict:
        return self.store.feedback.submit(PersonalFeedback.from_dict(value))

    def proposal_capability(self) -> dict:
        if self.proposals is None:
            return {'status': 'unconfigured'}
        can_read = any(row['scope'] == 'codex.selected_surface_read' and row['status'] == 'ready'
                       for row in self.capabilities['checks'])
        if not can_read:
            return {'status': 'unavailable'}
        return {'status': 'ready', 'path': INSTRUCTION, 'model': self.proposals.settings.identity()}

    def proposal(self, project_id: str, feedback_id: str) -> dict | None:
        owner = self.proposals.owner if self.proposals is not None else None
        return self.store.proposal_runs.get(project_id, feedback_id, owner)

    def request_proposal(self, project_id: str, feedback_id: str) -> dict:
        prior = self.proposal(project_id, feedback_id)
        if prior is not None:
            result = prior['result']
            if prior['status'] == 'ready' and result and result.get('evolution_job'):
                self.evolution.resume_proposal(project_id, feedback_id, result)
            return prior
        status = self.proposal_capability()['status']
        if status != 'ready':
            raise ProposalUnavailable('proposal_' + status)
        return self.proposals.request(project_id, feedback_id, self.store.project_root(project_id))

    def reply_to_proposal(self, project_id, feedback_id, question, answer):
        status = self.proposal_capability()['status']
        if status != 'ready':
            raise ProposalUnavailable('proposal_' + status)
        return self.proposals.reply(project_id, feedback_id, self.store.project_root(project_id), question, answer)

    def cancel_proposal(self, project_id, feedback_id):
        owner = self.proposals.owner if self.proposals is not None else None
        return self.store.proposal_runs.cancel(project_id, feedback_id, owner)

    def close(self) -> None:
        self.evolution.close()
        if self.proposals is not None:
            self.proposals.close()

    def snapshot(self) -> dict:
        usage = self.store.models.totals()
        feedback_count = self.store.feedback.count()
        evolution_jobs = self.evolution.store.job_count()
        harness_changes = self.versions.applied_count()
        stage = ('C3' if harness_changes else 'C2' if evolution_jobs else
                 ('B2' if feedback_count else ('B1' if usage['jobs'] else 'A')))
        return {'schema': 'harnessgrad.personal.stage-a.v1', 'stage': stage,
                'read_only': not harness_changes, 'model_calls': usage['logical_calls'], 'model_usage': usage,
                'feedback_count': feedback_count, 'fts_available': self.store.evidence.fts,
                'harness_changes': harness_changes, 'projects': self.store.projects(),
                'evolution_jobs': evolution_jobs, 'capabilities': self.capabilities,
                'proposal_generation': self.proposal_capability()}
