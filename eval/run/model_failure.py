"""Trial invalidation from platform-observed model failures."""
import json
import os
import re

from data.scaffolds.runtime_extensions import validate_model_failure_policy


def service_status(status):
    return type(status) is int and (status in (401, 403, 429) or 500 <= status <= 599)


def enabled(verifier):
    if 'model_failure_policy' not in (verifier or {}):
        return False
    validate_model_failure_policy(verifier['model_failure_policy'])
    return True


def admit(*, sandbox, setup, env):
    if (not sandbox or (env or {}).get('kind', 'files') != 'files'
            or (setup or {}).get('workers') is not None
            or (os.environ.get('HG_AGENT_BACKEND', 'mock') != 'mock'
                and (env or {}).get('network') != 'none')):
        raise ValueError('model_failure_policy v1 requires sandboxed files without workers and an isolated live model route')


def failure(result, policy):
    if result.get('invalid'):
        return None
    report = (result.get('runtime_services') or {}).get('agent_model_http') or {}
    statuses = policy['invalidate_on_http_status']
    if report.get('version') == 1:
        for index, call in enumerate(report.get('calls', [])):
            if (call.get('operation') in ('chat.completions', 'completions', 'responses')
                    and call.get('status') in statuses):
                # The observer has matched final response headers to an inference
                # request. A partial body or another broken connection cannot
                # erase that status. This policy excludes interference; it does
                # not claim that the error caused the Harness to terminate.
                status = call['status']
                return {'stage': 'harness model call', 'service': 'agent model',
                        'detail': f'Platform observed inference HTTP {status}; configured trial validity policy excludes this trial regardless of recovery or task score',
                        'http_status': status, 'operation': call['operation'], 'call_index': index,
                        'reason': 'configured_http_status', 'policy': 'model_failure_policy.v1'}
    return None


def terminal_chat_failure(result):
    """Use the model relay when the actor exits during a provider retry."""
    verdict = result.get('verdict') or {}
    if result.get('invalid') or not result.get('exit_code') or verdict.get('passed'):
        return None
    report = (result.get('runtime_services') or {}).get('agent_model_http') or {}
    if report.get('version') != 1:
        return None
    calls = report['calls']
    for index in reversed(range(len(calls))):
        call = calls[index]
        status = call.get('status')
        error = call.get('transport_error')
        if (call['operation'] in ('completions', 'responses') and type(status) is int
                and 200 <= status < 300 and not error):
            break  # A successful alternate inference route can recover an earlier Chat error.
        if call['operation'] not in ('chat.completions', 'connect'):
            continue
        if status is None and not error:
            continue  # A retry may not have received a response at task shutdown.
        evidence = {'stage': 'harness model call', 'service': 'agent model',
                    'operation': call['operation'], 'call_index': index}
        if status in (401, 403) and call.get('configured_credential') is False:
            break
        if service_status(status):
            return {**evidence, 'http_status': status, 'reason': 'terminal_http_status',
                    'detail': f'The harness exited after the model relay observed inference HTTP {status}'}
        if error:
            return {**evidence, 'transport_error': error, 'reason': 'terminal_transport_error',
                    'detail': f'The harness exited after the model relay observed an upstream {error} failure'}
        break
    return None


def terminal_actor_trace(result):
    """Classify the terminal outcome recorded by a native adapter."""
    trace = result.get('trace')
    if not isinstance(trace, str):
        return {}
    disposition = {}
    for line in reversed(trace.splitlines()):
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict):
            continue
        error = row.get('error')
        if error in ('codex timed out', 'dsh timed out', 'claude timed out'):
            return {'code': 'actor_timeout'}
        if isinstance(error, str) and error.startswith('Missing or unsafe submission files: '):
            # The supported adapters emit this only after native execution
            # returns successfully and the declared delivery check fails.
            disposition = {'code': 'file_submission_incomplete'}
        native = row.get('codex_event')
        if not isinstance(native, dict):
            continue
        if native.get('type') == 'turn.completed':
            return disposition
        if native.get('type') == 'turn.failed':
            error = native.get('error')
            message = error.get('message') if isinstance(error, dict) else None
            http = re.match(r'unexpected status ([45][0-9]{2})\b', message) if isinstance(message, str) else None
            return ({'code': 'actor_model_http_error', 'status_code': int(http[1])} if http else
                    {'code': 'actor_model_turn_failed'})
    return disposition
