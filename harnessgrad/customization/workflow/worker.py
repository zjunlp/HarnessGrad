"""One durable scheduler job; workers survive the scheduling CLI exiting."""
from __future__ import annotations

from contextlib import suppress
import os
from pathlib import Path
import sys
import time

from . import timeline
from .activity import record_activity
from .contracts import (CANDIDATE_FILE_ROLES, TOOL_ROLES, WEB_SEARCH_ROLES, ScoringModelConfigurationError,
                        UnresolvedReview, WorkflowPaused, checked_scoring_models, checkpoint_pause, digest,
                        identifier, implementation_identity, read_json, uses_rubric)
from .store import Store, atomic, lock, process_identity


def _load_sources(payload, directory, pause_requested):
    from .data import load_source

    run_root = directory.parent.parent
    loaded, failures = [], []
    declarations = payload['sources']
    for completed, declaration in enumerate(declarations, start=1):
        checkpoint_pause(pause_requested)
        source_id = identifier(declaration['id'])
        source_kind = 'url' if 'url' in declaration else 'path' if 'path' in declaration else 'text'
        # IDs are unique within the frozen run configuration. Publish a snapshot
        # as soon as it is ready so a later interruption cannot undo it.
        receipt = run_root / 'source-snapshots' / f'{source_id}.json'
        if receipt.exists():
            loaded.append(read_json(receipt))
            timeline.record('reference', 'reused', source_id=source_id, kind=source_kind)
        else:
            with timeline.tags(source_id=source_id), timeline.span('reference', kind=source_kind) as read:
                try:
                    source = load_source(declaration, timeout=payload['timeout'], web_policy=payload.get('web_policy'),
                                         run_root=run_root)
                except (OSError, ValueError, RuntimeError) as exc:
                    reason = ('unavailable_web' if source_kind == 'url' else
                              'unavailable_local' if source_kind == 'path' else 'invalid_text')
                    failure = {'id': source_id, 'reason': reason}
                    atomic(directory / 'source-failures' / f'{source_id}.json', failure)
                    failures.append(failure)
                    read.update(status='timeout' if isinstance(exc, TimeoutError) else 'failed', reason_code=reason)
                else:
                    atomic(receipt, source)
                    loaded.append(source)
        atomic(directory / 'progress.json', {'completed': completed, 'total': len(declarations)})
    return {'sources': loaded, 'source_failures': failures}


def execute(request, directory, pause_requested=None):
    kind, payload = request['kind'], request['payload']
    expected = payload.get('implementation_sha256')
    if expected is not None:
        with timeline.span('worker', phase='verify_implementation') as checked:
            if expected != implementation_identity():
                checked['code'] = 'implementation_changed'
                raise ValueError('execution implementation changed after submission')
    if kind == 'sources' and payload.get('explicit_reference_operation') is True:
        pause_requested = None
    checkpoint_pause(pause_requested)
    if kind == 'agent':
        from .agents import invoke
        role = payload['role']
        context = payload['context']
        options = {'timeout': payload['timeout']}
        if pause_requested is not None:
            options['pause_requested'] = pause_requested
        runtime = None
        tool_policy = payload.get('tool_policy', {})
        candidate_path = tool_policy.get('candidate_path') if role in CANDIDATE_FILE_ROLES else None
        workflow_tools = (role in TOOL_ROLES and 'tool_policy' in payload
                          and not (role == 'verify' and context.get('verify_mode') == 'independent_trial'))
        if workflow_tools or candidate_path:
            from .tool_runtime import ToolRuntime
            web_policy = tool_policy.get('web_research') or {}
            materials_key = 'sources' if role in ('build', 'verify') else 'provided_materials'
            materials = context.get(materials_key, ()) if workflow_tools else ()
            source_ids = []
            source_aliases = {}
            for source in materials:
                if isinstance(source, dict) and 'artifact' in source:
                    artifact_id = source['artifact']['id']
                    source_ids.append(artifact_id)
                    source_ids.extend(source.get('provenance', {}).get('artifact_ids', ()))
                    if 'id' in source and source['id'] != artifact_id:
                        source_aliases[source['id']] = artifact_id
            source_ids = tuple(dict.fromkeys(source_ids))
            mounts = {'source_ids': source_ids} if source_ids else {}
            if source_aliases:
                mounts['source_aliases'] = source_aliases
            if role == 'build':
                mounts['build_context'] = context
            if role == 'build' and tool_policy.get('research_jobs'):
                mounts['research_jobs'] = tool_policy['research_jobs']
            plugin_access = tool_policy.get('plugins') if role == 'improve' else None
            if plugin_access is not None:
                mounts['plugin_access'] = plugin_access
            if candidate_path:
                mounts['candidate_path'] = candidate_path
            # The runtime scopes webpage acquisition and archive access by role.
            runtime = ToolRuntime(directory.parent.parent, directory, role,
                                  web_policy=web_policy if role in WEB_SEARCH_ROLES else None,
                                  allow_install=workflow_tools, background_web=workflow_tools, **mounts)
            options['tools'] = runtime
            if mounts.get('research_jobs') and (previous_research := runtime.previous_research):
                context = {**context, 'previous_research': previous_research}
        result = invoke(role, context, **options)
        if runtime is not None and role == 'build':
            researched = runtime.research_sources
            if researched:
                result['research_sources'] = researched
        return result
    if kind == 'sources':
        return _load_sources(payload, directory, pause_requested)
    if kind in ('check_scorers', 'measure') and uses_rubric(payload['questions']):
        execution = payload['execution'] if kind == 'check_scorers' else payload['config']['execution']
        scoring = checked_scoring_models(os.environ, timeout=execution['request_timeout_s'])
        if scoring != {role: model for role, model in payload['models'].items() if role in ('JUDGE', 'JUDGE_REVIEW')}:
            raise ScoringModelConfigurationError('Scoring model settings changed after this job was scheduled.')
    if kind == 'check_scorers':
        from .execution import check_scorers
        run_root = directory.parent.parent
        scratch = run_root / 'grading' / 'calibration'
        scratch.mkdir(parents=True, exist_ok=True)
        failures = []
        checks = check_scorers(payload['questions'], execution=payload['execution'], scratch=scratch,
                               rubric_checks=payload.get('rubric_checks'), models=payload.get('models'),
                               file_checks=payload.get('file_checks'), run_root=run_root,
                               sources=payload.get('sources'), scorer_catalog=payload.get('scorers'),
                               implementation=expected, pause_requested=pause_requested,
                               scorer_checks=payload.get('scorer_checks', {}), failures=failures)
        return {'checks': checks, 'failures': failures}
    if kind == 'measure':
        from .execution import measure
        return measure(payload, run_root=directory.parent.parent,
                       pause_requested=pause_requested,
                       progress=lambda value: atomic(directory / 'progress.json', value))
    raise ValueError('unknown worker operation')


def _execution_details(result, kind, exc):
    if kind == 'measure':
        fields = ('measurement_failures', 'measurement_issues', 'candidate_activation')
        partial = getattr(exc, 'measurement_partial', None)
    elif kind == 'check_scorers':
        fields = ('calibration_issue',)
        partial = getattr(exc, 'calibration_partial', None)
    else:
        return
    for field in fields:
        if (value := getattr(exc, field, None)):
            result.setdefault('diagnostics', {})[field] = dict(value) if field == 'measurement_failures' else value
    if partial is not None:
        result.setdefault('output', {})['partial'] = partial


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    directory = Path(args[0]).resolve()
    try:
        with lock(directory / '.execution.lock', blocking=False):
            if (directory / 'result.json').exists() or (directory / 'started.json').exists():
                return 0
            with timeline.span('worker', directory=directory, phase='read_input') as received:
                request = read_json(directory / 'request.json')
                input_sha256 = digest(request)
                if len(args) > 1 and input_sha256 != args[1]:
                    received['code'] = 'input_changed'
                    raise ValueError('job input changed after scheduling')
            atomic(directory / 'started.json', {'process': process_identity(os.getpid()),
                                                'pgid': os.getpgrp(), 'at': time.time()})
            started = time.monotonic()
            kind = request.get('kind') if isinstance(request, dict) else None
            payload = request.get('payload') if isinstance(request, dict) else None
            role = payload.get('role', kind) if isinstance(payload, dict) else kind
            timeline.record('job', 'started', directory=directory, operation=kind, role=role)
            store = Store(directory.parent.parent) if directory.parent.name == 'jobs' else None
            pause_requested = store.pause_requested if store is not None else None
            try:
                with (timeline.bind(directory, operation=kind, role=role),
                      record_activity(directory, env=os.environ), timeline.span('worker', phase='execute')):
                    output = execute(request, directory, pause_requested)
                result = {'status': 'completed', 'output': output}
            except WorkflowPaused as exc:
                result = {'status': 'paused'}
                with suppress(OSError, ValueError):
                    if store is not None and (progress := store.progress(directory.name)):
                        result['progress'] = progress
                _execution_details(result, kind, exc)
            except Exception as exc:
                # Existing EndpointError is credential-safe. Do not include provider
                # response bodies, arbitrary stdout or Python locals in receipts.
                execution_error = exc
                result = {'status': 'failed', 'error': f'{type(exc).__name__}: {exc}'}
                from .execution import RubricCalibrationError
                if isinstance(exc, (ScoringModelConfigurationError, RubricCalibrationError)):
                    result['diagnostics'] = {'scoring_issue': 'judge-configuration' if isinstance(
                        exc, ScoringModelConfigurationError) else 'judge-calibration'}
                    if isinstance(exc, ScoringModelConfigurationError) and exc.missing:
                        result['diagnostics']['missing'] = list(exc.missing)
                    exc = exc.__cause__ or exc
                if isinstance(exc, UnresolvedReview):
                    result.setdefault('diagnostics', {})['unresolved_review'] = exc.review
                from harnessgrad.improvement.model import EndpointError, ModelReplyError
                if isinstance(exc, ModelReplyError):
                    result.setdefault('diagnostics', {}).update(exc.diagnostics)
                    result['output'] = {'usage': exc.usage}
                if isinstance(exc, EndpointError):
                    result.setdefault('diagnostics', {}).update(response_received=exc.response_received,
                                                                 transport_attempts=exc.attempts)
                    if hasattr(exc, 'usage'):
                        result['output'] = {'usage': exc.usage}
                from .agents import MainDecisionError
                if isinstance(exc, MainDecisionError):
                    diagnostics = result.setdefault('diagnostics', {})
                    diagnostics.update(exc.diagnostics)
                    cause = exc.diagnostics.get('request_failure', {})
                    if exc.role == 'build' and cause.get('type') == 'ModelReplyError':
                        diagnostics.update(cause['diagnostics'])
                    result['output'] = {'usage': exc.usage, 'role': exc.role,
                                       'decision_repairs' if exc.role == 'main' else 'contract_repairs': exc.repairs}
                _execution_details(result, kind, execution_error)
            result.update(input_sha256=input_sha256, elapsed_s=time.monotonic() - started)
            with timeline.span('worker', directory=directory, operation=kind, role=role, phase='persist_result'):
                atomic(directory / 'result.json', result)
            return int(result['status'] == 'failed')
    except BlockingIOError:
        return 0


if __name__ == '__main__':
    raise SystemExit(main())
