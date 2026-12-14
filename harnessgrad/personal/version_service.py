"""Authorized, project-scoped C3 version writes and rollback receipts."""
from __future__ import annotations

import hashlib
import sqlite3
from collections.abc import Mapping
from contextlib import closing, contextmanager
from dataclasses import asdict
from pathlib import Path

from harnessgrad.personal.adapters.contracts import (
    HostBinding,
    SelectedSnapshot,
    SurfaceError,
    TargetSelection,
)
from harnessgrad.personal.contracts import (
    SurfaceRef,
    decode,
    digest,
    encode,
    identifier,
)
from harnessgrad.personal.evolution_contracts import JobRef, PortRejected, Scope
from harnessgrad.personal.execution_lock import ExecutionLockUnavailable, execution_lock
from harnessgrad.personal.learning.maintenance_contracts import (
    ApplyRequest,
    CurrentVersion,
    OperationRef,
    OperationView,
    RollbackRequest,
    VersionEntry,
    VersionReceipt,
)

APPLICATION_ID = 0x48564733
SCHEMA_VERSION = 1


def _version_id(scope: Scope, target_id: str, sha256: str) -> str:
    return 'target_' + digest([*scope.key(), target_id, sha256])


class PersonalVersionService:
    """One-file C3 implementation; native loading remains a separate C4 concern."""

    def __init__(self, root: Path, evolution, adapter):
        self.path = root / 'versions.sqlite3'
        self.evolution = evolution
        self.adapter = adapter
        with self.transaction() as db:
            identity = db.execute('PRAGMA application_id').fetchone()[0]
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if identity == APPLICATION_ID and version == SCHEMA_VERSION:
                self._require_schema(db)
                return
            if identity or version or db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone():
                raise ValueError('not a recognized personal version database')
            db.executescript(
                'CREATE TABLE authorizations ('
                'profile_id TEXT NOT NULL, project_id TEXT NOT NULL, job_id TEXT NOT NULL, '
                'ref TEXT NOT NULL, kind TEXT NOT NULL, candidate_sha256 TEXT NOT NULL, '
                'operation_id TEXT, PRIMARY KEY(profile_id,project_id,job_id,ref));'
                'CREATE TABLE operations ('
                'profile_id TEXT NOT NULL, project_id TEXT NOT NULL, job_id TEXT NOT NULL, '
                'id TEXT NOT NULL, kind TEXT NOT NULL, request_key TEXT NOT NULL, request_sha256 TEXT NOT NULL, '
                'request TEXT NOT NULL, status TEXT NOT NULL, reason_code TEXT, receipt_ref TEXT, '
                'PRIMARY KEY(profile_id,project_id,job_id,id), '
                'UNIQUE(profile_id,project_id,job_id,kind,request_key));'
                'CREATE TABLE packages ('
                'profile_id TEXT NOT NULL, project_id TEXT NOT NULL, ref TEXT NOT NULL, body TEXT NOT NULL, '
                'PRIMARY KEY(profile_id,project_id,ref));'
                'CREATE TABLE receipts ('
                'profile_id TEXT NOT NULL, project_id TEXT NOT NULL, job_id TEXT NOT NULL, '
                'ref TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(profile_id,project_id,job_id,ref));'
                'CREATE TABLE current_targets ('
                'profile_id TEXT NOT NULL, project_id TEXT NOT NULL, target_id TEXT NOT NULL, '
                'package_ref TEXT NOT NULL, PRIMARY KEY(profile_id,project_id,target_id));'
            )
            db.execute(f'PRAGMA application_id={APPLICATION_ID}')
            db.execute(f'PRAGMA user_version={SCHEMA_VERSION}')

    @staticmethod
    def _require_schema(db: sqlite3.Connection) -> None:
        expected = {
            'authorizations': ('profile_id', 'project_id', 'job_id', 'ref', 'kind',
                               'candidate_sha256', 'operation_id'),
            'operations': ('profile_id', 'project_id', 'job_id', 'id', 'kind', 'request_key',
                           'request_sha256', 'request', 'status', 'reason_code', 'receipt_ref'),
            'packages': ('profile_id', 'project_id', 'ref', 'body'),
            'receipts': ('profile_id', 'project_id', 'job_id', 'ref', 'body'),
            'current_targets': ('profile_id', 'project_id', 'target_id', 'package_ref'),
        }
        tables = {row['name'] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'"
        )}
        if tables != set(expected):
            raise ValueError('unrecognized personal version schema')
        for table, columns in expected.items():
            if tuple(row['name'] for row in db.execute(f'PRAGMA table_info({table})')) != columns:
                raise ValueError('unrecognized personal version schema')

    def authorize(self, job: JobRef, kind: str, authorization_ref: str) -> str:
        """Record an explicit local approval bound to one job and one operation kind."""
        identifier(authorization_ref)
        if kind not in ('apply', 'rollback'):
            raise PortRejected('invalid_request')
        request = self.evolution.store.read_request(job)
        key = (*job.scope.key(), job.job_id, authorization_ref)
        with self.transaction() as db:
            prior = db.execute(
                'SELECT kind,candidate_sha256 FROM authorizations '
                'WHERE profile_id=? AND project_id=? AND job_id=? AND ref=?', key,
            ).fetchone()
            expected = (kind, request.candidate_sha256)
            if prior is not None:
                if (prior['kind'], prior['candidate_sha256']) != expected:
                    raise PortRejected('idempotency_conflict')
                return authorization_ref
            db.execute('INSERT INTO authorizations VALUES (?,?,?,?,?,?,NULL)', (*key, *expected))
        return authorization_ref

    def request_apply(self, request: ApplyRequest) -> OperationRef:
        if not isinstance(request, ApplyRequest):
            raise PortRejected('invalid_request')
        return self._request('apply', request.job, request.authorization_ref,
                             request.idempotency_key, asdict(request), None, ())

    def request_rollback(self, request: RollbackRequest) -> OperationRef:
        if not isinstance(request, RollbackRequest):
            raise PortRejected('invalid_request')
        return self._request('rollback', request.job, request.authorization_ref,
                             request.idempotency_key, asdict(request), request.restore_version_ref,
                             request.expected_versions)

    def _request(self, kind: str, job: JobRef, authorization_ref: str, request_key: str,
                 body: dict, restore_ref: str | None,
                 expected: tuple[CurrentVersion, ...]) -> OperationRef:
        identifier(request_key); identifier(authorization_ref)
        candidate = self.evolution.store.read_request(job)
        fingerprint = digest(body)
        prior = self._prior(job, kind, request_key)
        if prior is not None:
            if prior['request_sha256'] != fingerprint:
                raise PortRejected('idempotency_conflict')
            operation = OperationRef(job, prior['id'])
            if prior['status'] in ('applied', 'rolled_back'):
                return operation
        else:
            operation = OperationRef(job, 'version_' + digest([*job.scope.key(), job.job_id, kind, request_key]))
            self._require_authorization(job, kind, authorization_ref, candidate.candidate_sha256,
                                        operation.operation_id)
        lock_path = self.path.with_name('versions-' + digest(job.scope.key()) + '.lock')
        try:
            with execution_lock(lock_path, kind='version'):
                prior = self._prior(job, kind, request_key)
                if prior is not None and prior['status'] in ('applied', 'rolled_back'):
                    return OperationRef(job, prior['id'])
                try:
                    if kind == 'apply':
                        self._apply(operation, request_key, fingerprint, body, authorization_ref)
                    else:
                        assert restore_ref is not None
                        self._rollback(operation, request_key, fingerprint, body, authorization_ref,
                                       restore_ref, expected)
                except PortRejected as error:
                    self._record_failure(operation, error.reason_code)
                    raise
        except ExecutionLockUnavailable:
            raise PortRejected('version_service_busy') from None
        return operation

    def _apply(self, operation: OperationRef, request_key: str, fingerprint: str,
               request_body: dict, authorization_ref: str) -> None:
        job = operation.job
        view = self.evolution.read_job(job)
        if view.status != 'retest_passed' or view.comparison_ref is None:
            raise PortRejected('apply_not_eligible')
        report = self.evolution.read_comparison(job, view.comparison_ref)
        if report.get('apply_eligible') is not True:
            raise PortRejected('apply_not_eligible')
        request = self.evolution.store.read_request(job)
        snapshot_artifact = self.evolution.artifacts.read_artifact(
            job.scope, request.snapshot_ref, kind='virtual_snapshot')
        candidate_artifact = self.evolution.artifacts.read_artifact(
            job.scope, request.candidate_ref, kind='text_candidate')
        try:
            snapshot = SelectedSnapshot.from_dict(snapshot_artifact.payload['selected_snapshot'])
            files = dict(candidate_artifact.payload['files'])
            prepared = self.adapter.prepare_extension(snapshot, files)
        except SurfaceError as error:
            raise PortRejected(error.code) from None
        except (KeyError, TypeError, ValueError):
            raise PortRejected('invalid_candidate_artifact') from None
        if (request.target_ids != tuple(row.resource_id for row in snapshot.targets)
                or len(prepared.changes) != 1):
            raise PortRejected('unsupported_surface')
        before = self._package(snapshot, self._snapshot_files(snapshot))
        after = self._package(snapshot, files)
        self._begin(operation, request_key, fingerprint, request_body, authorization_ref,
                    before, after)
        current = self._collect_from_package(job.scope, before)
        if self._contents(current) == self._package_contents(job.scope, after):
            updated = current
        elif self._contents(current) != self._package_contents(job.scope, before):
            raise PortRejected('version_conflict')
        else:
            try:
                updated = self.adapter.apply_prepared(snapshot, prepared)
            except SurfaceError as error:
                raise PortRejected('version_conflict' if error.code == 'stale_snapshot' else error.code) from None
        self._complete(operation, request.candidate_ref, request.candidate_sha256,
                       before, after, updated, 'applied')

    def _rollback(self, operation: OperationRef, request_key: str, fingerprint: str,
                  request_body: dict, authorization_ref: str, restore_ref: str,
                  expected: tuple[CurrentVersion, ...]) -> None:
        scope = operation.job.scope
        restore = self._read_package(scope, restore_ref)
        current = self._collect_from_package(scope, restore)
        ordered = self._versions(scope, current)
        if tuple(expected) == ordered:
            before = self._package(current, self._snapshot_files(current))
        elif self._contents(current) == self._package_contents(scope, restore_ref):
            before = self._current_package(scope, tuple(row.target_id for row in expected))
            if self.read_version_targets(scope, before, tuple(row.target_id for row in expected)) != tuple(expected):
                raise PortRejected('rollback_conflict')
            self._begin(operation, request_key, fingerprint, request_body, authorization_ref,
                        before, restore_ref)
            self._complete(operation, None, None, before, restore_ref, current, 'rolled_back')
            return
        else:
            raise PortRejected('rollback_conflict')
        restore_files = self._virtual_files(current, restore)
        try:
            prepared = self.adapter.prepare_extension(current, restore_files)
        except SurfaceError as error:
            raise PortRejected(error.code) from None
        if len(prepared.changes) != 1:
            raise PortRejected('unsupported_surface')
        self._begin(operation, request_key, fingerprint, request_body, authorization_ref,
                    before, restore_ref)
        try:
            updated = self.adapter.apply_prepared(current, prepared)
        except SurfaceError as error:
            raise PortRejected('rollback_conflict' if error.code == 'stale_snapshot' else error.code) from None
        self._complete(operation, None, None, before, restore_ref, updated, 'rolled_back')

    def _begin(self, operation: OperationRef, request_key: str, fingerprint: str,
               request_body: dict, authorization_ref: str, before_ref: str, after_ref: str) -> None:
        with self.transaction() as db:
            prior = db.execute(
                'SELECT request_sha256 FROM operations WHERE profile_id=? AND project_id=? AND job_id=? AND id=?',
                (*operation.job.scope.key(), operation.job.job_id, operation.operation_id),
            ).fetchone()
            if prior is None:
                db.execute('INSERT INTO operations VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                           (*operation.job.scope.key(), operation.job.job_id, operation.operation_id,
                            'apply' if request_body.get('restore_version_ref') is None else 'rollback',
                            request_key, fingerprint, encode(request_body), 'running', None, None))
                db.execute(
                    'UPDATE authorizations SET operation_id=? '
                    'WHERE profile_id=? AND project_id=? AND job_id=? AND ref=? AND operation_id IS NULL',
                    (operation.operation_id, *operation.job.scope.key(), operation.job.job_id, authorization_ref),
                )
            elif prior['request_sha256'] != fingerprint:
                raise PortRejected('idempotency_conflict')

    def _complete(self, operation: OperationRef, candidate_id: str | None,
                  candidate_sha256: str | None, before_ref: str, after_ref: str,
                  current: SelectedSnapshot, status: str) -> None:
        scope = operation.job.scope
        after = self._read_package(scope, after_ref)
        actual = self._contents(current)
        expected = self._package_contents(scope, after_ref)
        if actual != expected:
            raise PortRejected('version_conflict')
        before = self._read_package(scope, before_ref)
        entries = tuple(VersionEntry(
            target_id, before['files'][target_id]['sha256'], after['files'][target_id]['sha256'],
            status if before['files'][target_id]['sha256'] != after['files'][target_id]['sha256'] else 'unchanged',
        ) for target_id in after['target_ids'])
        receipt_ref = 'receipt_' + digest([operation.operation_id, before_ref, after_ref])
        receipt = VersionReceipt(receipt_ref, operation, candidate_id, candidate_sha256,
                                 before_ref, after_ref, None, entries)
        with self.transaction() as db:
            db.execute('INSERT OR IGNORE INTO receipts VALUES (?,?,?,?,?)',
                       (*scope.key(), operation.job.job_id, receipt_ref, encode(asdict(receipt))))
            db.execute('UPDATE operations SET status=?,receipt_ref=? '
                       'WHERE profile_id=? AND project_id=? AND job_id=? AND id=?',
                       (status, receipt_ref, *scope.key(), operation.job.job_id, operation.operation_id))
            for target_id in after['target_ids']:
                db.execute('INSERT INTO current_targets VALUES (?,?,?,?) '
                           'ON CONFLICT(profile_id,project_id,target_id) DO UPDATE SET package_ref=excluded.package_ref',
                           (*scope.key(), target_id, after_ref))

    def _package(self, snapshot: SelectedSnapshot, virtual_files: Mapping[str, str]) -> str:
        by_surface = {(row.surface.root_id, row.surface.path): row for row in snapshot.files}
        rows = {}
        for mapping in snapshot.surface_map:
            file = by_surface[(mapping.surface.root_id, mapping.surface.path)]
            text = virtual_files[mapping.virtual_path]
            rows[mapping.resource_id] = {
                'virtual_path': mapping.virtual_path, 'surface': mapping.surface.as_dict(),
                'text': text, 'sha256': hashlib.sha256(text.encode('utf-8')).hexdigest(), 'mode': file.mode,
            }
        body = {'binding': snapshot.binding.as_dict(),
                'targets': [row.as_dict() for row in snapshot.targets],
                'target_ids': [row.resource_id for row in snapshot.targets], 'files': rows}
        ref = 'version_' + digest(body)
        scope = Scope(snapshot.binding.profile_id, snapshot.binding.project_id)
        with self.transaction() as db:
            prior = db.execute('SELECT body FROM packages WHERE profile_id=? AND project_id=? AND ref=?',
                               (*scope.key(), ref)).fetchone()
            encoded = encode(body)
            if prior is not None and prior['body'] != encoded:
                raise PortRejected('idempotency_conflict')
            db.execute('INSERT OR IGNORE INTO packages VALUES (?,?,?,?)', (*scope.key(), ref, encoded))
        return ref

    @staticmethod
    def _snapshot_files(snapshot: SelectedSnapshot) -> dict[str, str]:
        by_surface = {(row.surface.root_id, row.surface.path): row.text for row in snapshot.files}
        return {row.virtual_path: by_surface[(row.surface.root_id, row.surface.path)]
                for row in snapshot.surface_map}

    def _read_package(self, scope: Scope, ref: str) -> dict:
        identifier(ref)
        with closing(self.connection()) as db:
            row = db.execute('SELECT body FROM packages WHERE profile_id=? AND project_id=? AND ref=?',
                             (*scope.key(), ref)).fetchone()
        if row is None:
            raise PortRejected('out_of_scope')
        return decode(row['body'])

    def _collect_from_package(self, scope: Scope, ref: str | dict) -> SelectedSnapshot:
        package = self._read_package(scope, ref) if isinstance(ref, str) else ref
        try:
            binding = HostBinding.from_dict(package['binding'])
            targets = tuple(TargetSelection(row['resource_id'], row['kind'], SurfaceRef.from_dict(row['entry']))
                            for row in package['targets'])
            if (binding.profile_id, binding.project_id) != scope.key():
                raise PortRejected('out_of_scope')
            return self.adapter.collect_selected(binding, targets)
        except SurfaceError as error:
            raise PortRejected(error.code) from None
        except (KeyError, TypeError, ValueError):
            raise PortRejected('invalid_version_package') from None

    @staticmethod
    def _contents(snapshot: SelectedSnapshot) -> dict[str, str]:
        by_surface = {(row.surface.root_id, row.surface.path): row.sha256 for row in snapshot.files}
        return {row.resource_id: by_surface[(row.surface.root_id, row.surface.path)]
                for row in snapshot.surface_map}

    def _package_contents(self, scope: Scope, ref: str) -> dict[str, str]:
        package = self._read_package(scope, ref)
        return {target: package['files'][target]['sha256'] for target in package['target_ids']}

    @staticmethod
    def _virtual_files(snapshot: SelectedSnapshot, package: dict) -> dict[str, str]:
        return {row.virtual_path: package['files'][row.resource_id]['text'] for row in snapshot.surface_map}

    def _versions(self, scope: Scope, snapshot: SelectedSnapshot) -> tuple[CurrentVersion, ...]:
        contents = self._contents(snapshot)
        return tuple(CurrentVersion(target.resource_id,
                                    _version_id(scope, target.resource_id, contents[target.resource_id]),
                                    contents[target.resource_id]) for target in snapshot.targets)

    def read_current_versions(self, scope: Scope, target_ids: tuple[str, ...]) -> tuple[CurrentVersion, ...]:
        package_ref = self._current_package(scope, target_ids)
        snapshot = self._collect_from_package(scope, package_ref)
        by_target = {row.target_id: row for row in self._versions(scope, snapshot)}
        return tuple(by_target[target] for target in target_ids)

    def _current_package(self, scope: Scope, target_ids: tuple[str, ...]) -> str:
        with closing(self.connection()) as db:
            rows = db.execute(
                'SELECT target_id,package_ref FROM current_targets WHERE profile_id=? AND project_id=?',
                scope.key(),
            ).fetchall()
        refs = {row['target_id']: row['package_ref'] for row in rows}
        if set(target_ids) != set(refs) & set(target_ids):
            raise PortRejected('version_unverified')
        packages = {refs[target] for target in target_ids}
        if len(packages) != 1:
            raise PortRejected('version_unverified')
        return packages.pop()

    def read_version_targets(self, scope: Scope, version_ref: str,
                             target_ids: tuple[str, ...]) -> tuple[CurrentVersion, ...]:
        package = self._read_package(scope, version_ref)
        if not set(target_ids) <= set(package['target_ids']):
            raise PortRejected('out_of_scope')
        return tuple(CurrentVersion(target, _version_id(scope, target, package['files'][target]['sha256']),
                                    package['files'][target]['sha256']) for target in target_ids)

    def read_operation(self, operation: OperationRef) -> OperationView:
        with closing(self.connection()) as db:
            row = db.execute('SELECT * FROM operations WHERE profile_id=? AND project_id=? AND job_id=? AND id=?',
                             (*operation.job.scope.key(), operation.job.job_id, operation.operation_id)).fetchone()
        if row is None:
            raise PortRejected('out_of_scope')
        return OperationView(operation, row['kind'], row['status'], row['reason_code'], row['receipt_ref'])

    def read_version_receipt(self, job: JobRef, receipt_ref: str) -> VersionReceipt:
        identifier(receipt_ref)
        with closing(self.connection()) as db:
            row = db.execute('SELECT body FROM receipts WHERE profile_id=? AND project_id=? AND job_id=? AND ref=?',
                             (*job.scope.key(), job.job_id, receipt_ref)).fetchone()
        if row is None:
            raise PortRejected('out_of_scope')
        body = decode(row['body'])
        body['operation'] = OperationRef.from_dict(body['operation'])
        body['entries'] = tuple(VersionEntry(**entry) for entry in body['entries'])
        return VersionReceipt(**body)

    def applied_count(self) -> int:
        with closing(self.connection()) as db:
            return db.execute(
                "SELECT count(*) FROM operations WHERE status IN ('applied','rolled_back')"
            ).fetchone()[0]

    def _require_authorization(self, job: JobRef, kind: str, ref: str, candidate_sha256: str,
                               operation_id: str) -> None:
        with closing(self.connection()) as db:
            row = db.execute('SELECT kind,candidate_sha256,operation_id FROM authorizations '
                             'WHERE profile_id=? AND project_id=? AND job_id=? AND ref=?',
                             (*job.scope.key(), job.job_id, ref)).fetchone()
        if (row is None or (row['kind'], row['candidate_sha256']) != (kind, candidate_sha256)
                or row['operation_id'] not in (None, operation_id)):
            raise PortRejected('authorization_required')

    def _record_failure(self, operation: OperationRef, reason_code: str) -> None:
        with self.transaction() as db:
            db.execute('UPDATE operations SET status=?,reason_code=? '
                       'WHERE profile_id=? AND project_id=? AND job_id=? AND id=?',
                       ('failed', reason_code, *operation.job.scope.key(), operation.job.job_id,
                        operation.operation_id))

    def _prior(self, job: JobRef, kind: str, request_key: str):
        with closing(self.connection()) as db:
            return db.execute('SELECT * FROM operations WHERE profile_id=? AND project_id=? AND job_id=? '
                              'AND kind=? AND request_key=?',
                              (*job.scope.key(), job.job_id, kind, request_key)).fetchone()

    def connection(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        return db

    @contextmanager
    def transaction(self):
        with closing(self.connection()) as db, db:
            db.execute('BEGIN IMMEDIATE')
            yield db
