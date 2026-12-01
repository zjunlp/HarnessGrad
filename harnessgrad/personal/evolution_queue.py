"""Durable, scoped implementation of the v1 evolution queue."""
from __future__ import annotations

from collections.abc import Callable, Mapping
from contextlib import closing, contextmanager
from dataclasses import asdict
from pathlib import Path
import sqlite3
import uuid

from harnessgrad.personal.contracts import decode, digest, encode, identifier
from harnessgrad.personal.evolution_contracts import (
    ArtifactPort,
    ArtifactView,
    CandidateRequest,
    EventPage,
    JobEvent,
    JobRef,
    JobStatus,
    JobView,
    PortRejected,
    Scope,
    event_cursor,
)

APPLICATION_ID = 0x48474331  # HarnessGrad C1
SCHEMA_VERSION = 2
JOB_COLUMNS = (
    'profile_id', 'project_id', 'id', 'idempotency_key', 'request_sha256',
    'request', 'status', 'reason_code', 'candidate_id', 'question_id',
    'comparison_ref',
)
EVENT_COLUMNS = ('profile_id', 'project_id', 'job_id', 'seq', 'status', 'reason_code')
ARTIFACT_COLUMNS = ('profile_id', 'project_id', 'ref', 'sha256', 'kind', 'payload')
REPORT_COLUMNS = ('profile_id', 'project_id', 'job_id', 'ref', 'body')
QUESTION_COLUMNS = ('profile_id', 'project_id', 'job_id', 'id', 'prompt', 'status', 'response')
V1_DDL = (
    'CREATE TABLE evolution_jobs ('
    'profile_id TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL, '
    'idempotency_key TEXT NOT NULL, request_sha256 TEXT NOT NULL, request TEXT NOT NULL, '
    'status TEXT NOT NULL, reason_code TEXT, candidate_id TEXT, question_id TEXT, comparison_ref TEXT, '
    'PRIMARY KEY(profile_id,project_id,id), '
    'UNIQUE(profile_id,project_id,idempotency_key))',
    'CREATE UNIQUE INDEX evolution_jobs_global_id ON evolution_jobs(id)',
    'CREATE TABLE evolution_job_events ('
    'profile_id TEXT NOT NULL, project_id TEXT NOT NULL, job_id TEXT NOT NULL, '
    'seq INTEGER NOT NULL CHECK(seq>0), status TEXT NOT NULL, reason_code TEXT, '
    'PRIMARY KEY(profile_id,project_id,job_id,seq), '
    'FOREIGN KEY(profile_id,project_id,job_id) '
    'REFERENCES evolution_jobs(profile_id,project_id,id))',
)
V2_DDL = (
    'CREATE TABLE evolution_artifacts ('
    'profile_id TEXT NOT NULL, project_id TEXT NOT NULL, ref TEXT NOT NULL, '
    'sha256 TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, '
    'PRIMARY KEY(profile_id,project_id,ref))',
    'CREATE TABLE evolution_reports ('
    'profile_id TEXT NOT NULL, project_id TEXT NOT NULL, job_id TEXT NOT NULL, '
    'ref TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(profile_id,project_id,job_id,ref), '
    'FOREIGN KEY(profile_id,project_id,job_id) '
    'REFERENCES evolution_jobs(profile_id,project_id,id))',
    'CREATE TABLE evolution_questions ('
    'profile_id TEXT NOT NULL, project_id TEXT NOT NULL, job_id TEXT NOT NULL, '
    'id TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL '
    "CHECK(status IN ('open','answered')), response TEXT, "
    'PRIMARY KEY(profile_id,project_id,job_id,id), '
    'FOREIGN KEY(profile_id,project_id,job_id) '
    'REFERENCES evolution_jobs(profile_id,project_id,id))',
)
DDL = V1_DDL + V2_DDL


class EvolutionQueueStore:
    """C-owned SQLite state; callers use :class:`EvolutionQueue` instead."""

    def __init__(self, path: Path):
        self.path = path
        with self.transaction() as db:
            identity = db.execute('PRAGMA application_id').fetchone()[0]
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if identity == APPLICATION_ID and version in (1, SCHEMA_VERSION):
                self._require_schema(db, version)
                if version == 1:
                    for statement in V2_DDL:
                        db.execute(statement)
                    db.execute(f'PRAGMA user_version={SCHEMA_VERSION}')
                return
            if identity or version or db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone():
                raise ValueError('not a recognized evolution queue database')
            for statement in DDL:
                db.execute(statement)
            db.execute(f'PRAGMA application_id={APPLICATION_ID}')
            db.execute(f'PRAGMA user_version={SCHEMA_VERSION}')

    @staticmethod
    def _require_schema(db: sqlite3.Connection, version: int = SCHEMA_VERSION) -> None:
        expected = {'evolution_jobs': JOB_COLUMNS, 'evolution_job_events': EVENT_COLUMNS}
        if version >= 2:
            expected.update(evolution_artifacts=ARTIFACT_COLUMNS, evolution_reports=REPORT_COLUMNS,
                            evolution_questions=QUESTION_COLUMNS)
        objects = {(row['type'], row['name']) for row in db.execute(
            "SELECT type,name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'"
        )}
        expected_objects = {('table', name) for name in expected} | {
            ('index', 'evolution_jobs_global_id'),
        }
        if objects != expected_objects:
            raise ValueError('unrecognized evolution queue schema')
        for table, columns in expected.items():
            actual = tuple(row['name'] for row in db.execute(f'PRAGMA table_info({table})'))
            if actual != columns:
                raise ValueError('unrecognized evolution queue schema')
        if db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('invalid evolution queue references')

    def register_artifact(self, scope: Scope, artifact: ArtifactView) -> ArtifactView:
        if not isinstance(scope, Scope) or not isinstance(artifact, ArtifactView) or artifact.truncated:
            raise PortRejected('invalid_request')
        body = encode(dict(artifact.payload))
        with self.transaction() as db:
            prior = db.execute(
                'SELECT sha256,kind,payload FROM evolution_artifacts '
                'WHERE profile_id=? AND project_id=? AND ref=?', (*scope.key(), artifact.ref),
            ).fetchone()
            if prior:
                if (prior['sha256'], prior['kind'], prior['payload']) != (
                        artifact.sha256, artifact.kind, body):
                    raise PortRejected('idempotency_conflict')
                return artifact
            db.execute('INSERT INTO evolution_artifacts VALUES (?,?,?,?,?,?)',
                       (*scope.key(), artifact.ref, artifact.sha256, artifact.kind, body))
        return artifact

    def read_artifact(self, scope: Scope, ref: str, *, kind: str) -> ArtifactView:
        identifier(ref); identifier(kind)
        with closing(self.connection()) as db:
            row = db.execute(
                'SELECT * FROM evolution_artifacts WHERE profile_id=? AND project_id=? AND ref=?',
                (*scope.key(), ref),
            ).fetchone()
        if row is None or row['kind'] != kind:
            raise PortRejected('out_of_scope')
        return ArtifactView(row['ref'], row['sha256'], row['kind'], decode(row['payload']))

    def read_request(self, job: JobRef) -> CandidateRequest:
        row = self.scoped_job(job)
        return CandidateRequest.from_dict(decode(row['request']))

    def scoped_job(self, job: JobRef) -> sqlite3.Row:
        with closing(self.connection()) as db:
            return self._scoped_job(db, job)

    @staticmethod
    def _scoped_job(db: sqlite3.Connection, job: JobRef) -> sqlite3.Row:
        if not isinstance(job, JobRef):
            raise PortRejected('out_of_scope')
        row = db.execute(
            'SELECT * FROM evolution_jobs WHERE profile_id=? AND project_id=? AND id=?',
            (*job.scope.key(), job.job_id),
        ).fetchone()
        if row is None:
            raise PortRejected('out_of_scope')
        return row

    def published_report(self, job: JobRef) -> dict | None:
        """Find a v2 report committed before its terminal event by an older worker."""
        self.scoped_job(job)
        with closing(self.connection()) as db:
            row = db.execute(
                'SELECT body FROM evolution_reports WHERE profile_id=? AND project_id=? AND job_id=? '
                'ORDER BY rowid LIMIT 1', (*job.scope.key(), job.job_id),
            ).fetchone()
        return decode(row['body']) if row else None

    def read_report(self, job: JobRef, ref: str) -> dict:
        identifier(ref)
        self.scoped_job(job)
        with closing(self.connection()) as db:
            row = db.execute(
                'SELECT body FROM evolution_reports WHERE profile_id=? AND project_id=? AND job_id=? AND ref=?',
                (*job.scope.key(), job.job_id, ref),
            ).fetchone()
        if row is None:
            raise PortRejected('out_of_scope')
        return decode(row['body'])

    def require_answer(self, job: JobRef, question_id: str, prompt: str) -> None:
        identifier(question_id)
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt.encode('utf-8')) > 4096:
            raise PortRejected('invalid_request')
        with self.transaction() as db:
            current = self._scoped_job(db, job)
            key = (*job.scope.key(), job.job_id, question_id)
            if current['status'] not in ('created', 'collecting', 'needs_input'):
                return
            if current['status'] == 'needs_input' and current['question_id'] != question_id:
                return
            question = db.execute(
                'SELECT status FROM evolution_questions WHERE profile_id=? AND project_id=? AND job_id=? AND id=?',
                key,
            ).fetchone()
            if question and question['status'] == 'answered':
                # Repair a reply committed by an older worker before its collecting event.
                if current['status'] == 'needs_input':
                    self._record_transition(db, JobView(job, 'collecting', candidate_id=current['candidate_id']))
                return
            if question is None:
                db.execute('INSERT INTO evolution_questions VALUES (?,?,?,?,?,?,NULL)', (*key, prompt, 'open'))
            if current['status'] != 'needs_input':
                self._record_transition(db, JobView(job, 'needs_input', 'missing_evidence',
                                                    current['candidate_id'], question_id))

    def read_question(self, job: JobRef, question_id: str) -> dict:
        identifier(question_id)
        self.scoped_job(job)
        with closing(self.connection()) as db:
            row = db.execute(
                'SELECT prompt,status FROM evolution_questions WHERE profile_id=? AND project_id=? AND job_id=? AND id=?',
                (*job.scope.key(), job.job_id, question_id),
            ).fetchone()
        if row is None:
            raise PortRejected('out_of_scope')
        return {'job': asdict(job), 'question_id': question_id, 'prompt': row['prompt'], 'open': row['status'] == 'open'}

    def answer_question(self, job: JobRef, question_id: str, answer: str) -> None:
        identifier(question_id)
        if not isinstance(answer, str) or not answer.strip() or len(answer.encode('utf-8')) > 16384:
            raise PortRejected('invalid_request')
        with self.transaction() as db:
            current = self._scoped_job(db, job)
            key = (*job.scope.key(), job.job_id, question_id)
            row = db.execute(
                'SELECT status,response FROM evolution_questions '
                'WHERE profile_id=? AND project_id=? AND job_id=? AND id=?', key,
            ).fetchone()
            if row is None:
                raise PortRejected('out_of_scope')
            waiting = current['status'] == 'needs_input' and current['question_id'] == question_id
            if row['status'] == 'answered':
                if row['response'] != answer:
                    raise PortRejected('idempotency_conflict')
            elif waiting:
                db.execute(
                    "UPDATE evolution_questions SET status='answered',response=? "
                    'WHERE profile_id=? AND project_id=? AND job_id=? AND id=?', (answer, *key),
                )
            else:
                raise PortRejected('out_of_scope')
            if waiting:
                self._record_transition(db, JobView(job, 'collecting', candidate_id=current['candidate_id']))

    @staticmethod
    def _record_transition(db: sqlite3.Connection, view: JobView) -> None:
        key = (*view.job.scope.key(), view.job.job_id)
        seq = db.execute(
            'SELECT coalesce(max(seq),0)+1 FROM evolution_job_events '
            'WHERE profile_id=? AND project_id=? AND job_id=?', key,
        ).fetchone()[0]
        db.execute(
            'UPDATE evolution_jobs SET status=?,reason_code=?,question_id=?,comparison_ref=? '
            'WHERE profile_id=? AND project_id=? AND id=?',
            (view.status, view.reason_code, view.question_id, view.comparison_ref, *key),
        )
        db.execute('INSERT INTO evolution_job_events VALUES (?,?,?,?,?,?)',
                   (*key, seq, view.status, view.reason_code))

    def job_count(self) -> int:
        with closing(self.connection()) as db:
            return db.execute('SELECT count(*) FROM evolution_jobs').fetchone()[0]

    def connection(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        return db

    @contextmanager
    def transaction(self):
        with closing(self.connection()) as db, db:
            db.execute('BEGIN IMMEDIATE')
            yield db


class EvolutionQueue:
    """Validate public references and persist a replay-safe candidate job."""

    def __init__(
        self,
        store: EvolutionQueueStore,
        artifacts: ArtifactPort,
        *,
        read_evidence: Callable[[Scope, str], object],
        scenario_available: Callable[[Scope, str], bool],
        validate_selection: Callable[[CandidateRequest], None] | None = None,
    ):
        self.store = store
        self.artifacts = artifacts
        self.read_evidence = read_evidence
        self.scenario_available = scenario_available
        self.validate_selection = validate_selection

    @staticmethod
    def _job(row: sqlite3.Row) -> JobRef:
        return JobRef(row['profile_id'], row['project_id'], row['id'])

    @classmethod
    def _view(cls, row: sqlite3.Row) -> JobView:
        return JobView(cls._job(row), row['status'], row['reason_code'], row['candidate_id'],
                       row['question_id'], row['comparison_ref'])

    @staticmethod
    def _prior(db: sqlite3.Connection, request: CandidateRequest) -> sqlite3.Row | None:
        return db.execute(
            'SELECT * FROM evolution_jobs WHERE profile_id=? AND project_id=? AND idempotency_key=?',
            (*request.scope.key(), request.idempotency_key),
        ).fetchone()

    def _validate_new(self, request: CandidateRequest) -> None:
        scope = request.scope
        try:
            snapshot = self.artifacts.read_artifact(scope, request.snapshot_ref, kind='virtual_snapshot')
            candidate = self.artifacts.read_artifact(scope, request.candidate_ref, kind='text_candidate')
            for ref in request.evidence_refs:
                self.read_evidence(scope, ref)
        except PortRejected:
            raise
        except (KeyError, LookupError, PermissionError):
            raise PortRejected('out_of_scope') from None
        if snapshot.sha256 != request.snapshot_sha256:
            raise PortRejected('stale_snapshot')
        if self.validate_selection is None:
            # Original v1 providers publish the selection in the snapshot payload.
            selected = snapshot.payload.get('target_ids')
            if not isinstance(selected, (list, tuple)) or tuple(selected) != request.target_ids:
                raise PortRejected('stale_snapshot')
        else:
            self.validate_selection(request)
        if candidate.sha256 != request.candidate_sha256:
            raise PortRejected('stale_snapshot')
        files = candidate.payload.get('files')
        if (set(candidate.payload) != {'files'} or not isinstance(files, Mapping)
                or not files or any(not isinstance(path, str) or not isinstance(text, str)
                                    for path, text in files.items())
                or digest({'files': dict(files)}) != request.candidate_sha256):
            raise PortRejected('invalid_request')
        if not self.scenario_available(scope, request.scenario_id):
            raise PortRejected('invalid_request')

    def accepted_candidate(self, request: CandidateRequest) -> JobRef | None:
        """Look up an exact prior acceptance without admitting new work."""
        if not isinstance(request, CandidateRequest):
            raise PortRejected('invalid_request')
        with closing(self.store.connection()) as db:
            prior = self._prior(db, request)
        if prior is not None:
            if prior['request_sha256'] != digest(asdict(request)):
                raise PortRejected('idempotency_conflict')
            return self._job(prior)
        return None

    def submit_candidate(self, request: CandidateRequest) -> JobRef:
        if accepted := self.accepted_candidate(request):
            return accepted
        fingerprint = digest(asdict(request))
        self._validate_new(request)
        job = JobRef(*request.scope.key(), 'evo_' + uuid.uuid4().hex)
        try:
            with self.store.transaction() as db:
                prior = self._prior(db, request)
                if prior is not None:
                    if prior['request_sha256'] != fingerprint:
                        raise PortRejected('idempotency_conflict')
                    return self._job(prior)
                db.execute(
                    'INSERT INTO evolution_jobs VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                    (*request.scope.key(), job.job_id, request.idempotency_key, fingerprint,
                     encode(asdict(request)), 'collecting', None, request.candidate_ref, None, None),
                )
                db.executemany(
                    'INSERT INTO evolution_job_events VALUES (?,?,?,?,?,?)',
                    ((*request.scope.key(), job.job_id, 1, 'created', None),
                     (*request.scope.key(), job.job_id, 2, 'collecting', None)),
                )
        except sqlite3.IntegrityError:
            # A concurrent submitter may have committed between validation and
            # our transaction.  Resolve only the exact accepted request.
            with closing(self.store.connection()) as db:
                prior = self._prior(db, request)
            if prior is None or prior['request_sha256'] != fingerprint:
                raise PortRejected('idempotency_conflict') from None
            return self._job(prior)
        return job

    def _scoped_row(self, job: JobRef) -> sqlite3.Row:
        return self.store.scoped_job(job)

    def read_job(self, job: JobRef) -> JobView:
        return self._view(self._scoped_row(job))

    def read_events(self, job: JobRef, *, after: int) -> EventPage:
        after = event_cursor(after)
        self._scoped_row(job)
        with closing(self.store.connection()) as db:
            rows = db.execute(
                'SELECT seq,status,reason_code FROM evolution_job_events '
                'WHERE profile_id=? AND project_id=? AND job_id=? AND seq>? ORDER BY seq LIMIT 50',
                (*job.scope.key(), job.job_id, after),
            ).fetchall()
        events = tuple(JobEvent(job, row['seq'], row['status'], row['reason_code']) for row in rows)
        return EventPage(events, events[-1].seq if events else after)

    def transition(
        self,
        job: JobRef,
        status: JobStatus,
        *,
        reason_code: str | None = None,
        question_id: str | None = None,
        comparison_ref: str | None = None,
        report: dict | None = None,
    ) -> JobView:
        """Publish a state event and its optional comparison in one transaction."""
        with self.store.transaction() as db:
            current = self.store._scoped_job(db, job)
            view = JobView(job, status, reason_code, current['candidate_id'], question_id, comparison_ref)
            if report is not None:
                if comparison_ref is None or report['comparison_ref'] != comparison_ref:
                    raise ValueError('comparison reference does not match report')
                db.execute('INSERT INTO evolution_reports VALUES (?,?,?,?,?)',
                           (*job.scope.key(), job.job_id, comparison_ref, encode(report)))
            self.store._record_transition(db, view)
        return view
