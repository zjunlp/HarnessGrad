"""One durable scheduler job; workers survive the scheduling CLI exiting."""
from __future__ import annotations

import os
from pathlib import Path
import sys
import time

from .contracts import UnresolvedReview, digest, implementation_identity, read_json
from .store import atomic, lock, process_identity


def execute(request, directory):
    kind, payload = request['kind'], request['payload']
    expected = payload.get('implementation_sha256')
    if expected is not None and expected != implementation_identity():
        raise ValueError('execution implementation changed after submission')
    if kind == 'agent':
        from .agents import invoke
        return invoke(payload['role'], payload['context'], timeout=payload['timeout'])
    if kind == 'sources':
        from .data import load_source
        return {'sources': [load_source(source, timeout=payload['timeout'], web_policy=payload.get('web_policy'))
                            for source in payload['sources']]}
    if kind == 'discover_sources':
        from .agents import invoke
        from .web_sources import discover
        return discover(payload['policy'], timeout=payload['timeout'], known_urls=payload['known_urls'],
                        record_path=directory / 'web-requests.jsonl', invoke=invoke,
                        progress=lambda value: atomic(directory / 'progress.json', value))
    if kind == 'improve_proposal':
        from .candidate_proposals import generate
        return generate(payload)
    if kind == 'check_scorers':
        from .execution import check_scorers
        scratch = directory.parent.parent / 'grading' / 'calibration'
        scratch.mkdir(parents=True, exist_ok=True)
        return {'checks': check_scorers(payload['questions'], execution=payload['execution'], scratch=scratch,
                    rubric_checks=payload.get('rubric_checks'), models=payload.get('models'))}
    if kind == 'check_relations':
        from .relations import check
        return check(payload['questions'], payload['retrieval'], root=directory.parent.parent / 'relations',
                     timeout=payload['timeout'], identity=payload['identity'], preferred=payload['preferred'],
                     progress=lambda value: atomic(directory / 'progress.json', value))
    if kind == 'measure':
        from .execution import measure
        return measure(payload, run_root=directory.parent.parent,
                       progress=lambda value: atomic(directory / 'progress.json', value))
    raise ValueError('unknown worker operation')


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    directory = Path(args[0]).resolve()
    try:
        with lock(directory / '.execution.lock', blocking=False):
            if (directory / 'result.json').exists() or (directory / 'started.json').exists():
                return 0
            request = read_json(directory / 'request.json')
            input_sha256 = digest(request)
            if len(args) > 1 and input_sha256 != args[1]:
                raise ValueError('job input changed after scheduling')
            atomic(directory / 'started.json', {'process': process_identity(os.getpid()),
                                                'pgid': os.getpgrp(), 'at': time.time()})
            started = time.monotonic()
            try:
                output = execute(request, directory)
                result = {'status': 'completed', 'output': output}
            except Exception as exc:
                # Existing EndpointError is credential-safe. Do not include provider
                # response bodies, arbitrary stdout or Python locals in receipts.
                result = {'status': 'failed', 'error': f'{type(exc).__name__}: {exc}'}
                if isinstance(exc, UnresolvedReview):
                    result['diagnostics'] = {'unresolved_review': exc.review}
                from harnessgrad.improvement.model import EndpointError, ModelReplyError
                if isinstance(exc, ModelReplyError):
                    result['diagnostics'] = exc.diagnostics
                    result['output'] = {'usage': exc.usage}
                if isinstance(exc, EndpointError):
                    result['diagnostics'] = {'response_received': exc.response_received,
                                             'transport_attempts': exc.attempts}
                    if hasattr(exc, 'usage'):
                        result['output'] = {'usage': exc.usage}
                from .agents import MainDecisionError
                if isinstance(exc, MainDecisionError):
                    result['diagnostics'] = exc.diagnostics
                    result['output'] = {'usage': exc.usage, 'role': exc.role,
                                       'decision_repairs' if exc.role == 'main' else 'contract_repairs': exc.repairs}
                if request['kind'] == 'improve_proposal':
                    from .candidate_proposals import InvalidProposal
                    if isinstance(exc, InvalidProposal):
                        result['output'] = {'usage': exc.usage}
            result.update(input_sha256=input_sha256, elapsed_s=time.monotonic() - started)
            atomic(directory / 'result.json', result)
            return 0 if result['status'] == 'completed' else 1
    except BlockingIOError:
        return 0


if __name__ == '__main__':
    raise SystemExit(main())
