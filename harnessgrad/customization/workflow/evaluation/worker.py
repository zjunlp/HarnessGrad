"""One isolated trusted scoring or measurement process."""
from __future__ import annotations

import ctypes
import os
from pathlib import Path
import signal
import sys
from threading import Event

from .. import execution, timeline
from ..activity import _redact, _secret_pattern
from ..contracts import (ScoringModelConfigurationError, WorkflowPaused, checked_scoring_models,
                         identifier, read_json, uses_rubric)
from ..store import atomic, lock


def _execute(kind, payload, *, root, scratch, cancelled):
    settings = payload['execution'] if kind == 'check_scorers' else payload['config']['execution']
    if uses_rubric(payload['questions']):
        current = checked_scoring_models(os.environ, timeout=settings['request_timeout_s'])
        pinned = {role: profile for role, profile in payload['models'].items()
                  if role in ('JUDGE', 'JUDGE_REVIEW')}
        if current != pinned:
            raise ScoringModelConfigurationError('scoring model settings changed after the operation was submitted')
    if kind == 'measure':
        guard = identifier(payload['measurement_guard'])
        with lock(root / 'grading' / 'measurement-workers' / (guard + '.lock')):
            return execution.measure(payload, run_root=root, pause_requested=cancelled.is_set,
                                     progress=lambda value: atomic(scratch / 'progress.json', value))
    if kind == 'check_scorers':
        failures, control_results = [], []
        # Calibration evidence must outlive the transient transport directory.
        calibration = root / 'grading' / 'calibration'
        calibration.mkdir(parents=True, exist_ok=True)
        checks = execution.check_scorers(
            payload['questions'], execution=settings, scratch=calibration,
            run_root=root, sources=payload['sources'], scorer_catalog=payload['scorers'],
            implementation=payload['implementation_sha256'], models=payload['models'],
            scorer_checks=payload['scorer_checks'], rubric_checks=payload['rubric_checks'],
            file_checks=payload['file_checks'], failures=failures, pause_requested=cancelled.is_set,
            control_results=control_results)
        return {'checks': checks, 'failures': failures, 'control_results': control_results}
    raise ValueError('unknown evaluation operation')


def main(argv=None):
    root, kind, scratch, supervisor, *options = sys.argv[1:] if argv is None else argv
    root, scratch = Path(root).resolve(), Path(scratch).resolve()
    if scratch.parent != root / 'grading' / 'workers':
        raise ValueError('evaluation operation must use the private grading directory')
    cancelled = Event()

    def interrupt(*_):
        # Unwind a blocked native launch so its supervisor can reap its own
        # process group. A flag is not observed while communicate() is waiting.
        cancelled.set()
        raise WorkflowPaused()

    try:
        signal.signal(signal.SIGTERM, interrupt)
        # A measurement owns provider calls and native descendants even if its
        # controller dies before writing the ordinary cancellation signal.
        prctl = ctypes.CDLL(None, use_errno=True).prctl
        if prctl(1, signal.SIGTERM, 0, 0, 0) != 0:  # PR_SET_PDEATHSIG (Linux)
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))
        if os.getppid() != int(supervisor):
            raise WorkflowPaused()
        payload = read_json(scratch / 'request.json')
        tags = {'operation': kind, **({'job': options[0]} if options else {})}
        with timeline.bind(root, **tags):
            output = _execute(kind, payload, root=root, scratch=scratch, cancelled=cancelled)
        result = {'status': 'completed', 'output': output}
    except WorkflowPaused:
        result = {'status': 'paused'}
    except Exception as exc:
        if cancelled.is_set():
            result = {'status': 'paused'}
        else:
            details = {key: value for key in ('measurement_partial', 'measurement_failures', 'measurement_issues',
                                              'measurement_observations',
                                              'calibration_issue', 'calibration_partial')
                       if (value := getattr(exc, key, None)) is not None}
            result = {'status': 'failed', 'error': str(exc), 'error_type': type(exc).__name__, 'details': details}
            if isinstance(exc, ScoringModelConfigurationError):
                result['missing'] = list(exc.missing)
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    if result['status'] == 'failed' and (pattern := _secret_pattern(os.environ)):
        result = _redact(result, pattern)
    atomic(scratch / 'result.json', result)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
