"""Explicit final-test entrypoint, unavailable to the customization agents."""
from __future__ import annotations

from pathlib import Path
import time

from .acceptance import summary
from .contracts import digest, model_identity, read_json
from .data import assert_scoring_protocol, questions
from .execution import private_artifact_paths
from .store import Store, atomic, lock, alive, group_active


def launch(workflow, dataset, *, resume=False):
    with workflow.store.transaction():
        original = workflow.store.read()
        if digest(original['config']) != original['config_sha256']:
            raise ValueError('frozen configuration changed')
        if original['stage'] != 'frozen':
            raise ValueError('final test requires a frozen adopted version')
        if original['implementation_sha256'] != workflow.implementation:
            raise ValueError('final-test executor differs from frozen implementation')
        if original['models'] != model_identity(workflow.env):
            raise ValueError('final test model configuration differs from frozen configuration')
        # This is the only entrypoint that opens a final-test dataset. The normal
        # run/resume path has no test path and never discovers one automatically.
        raw = read_json(dataset)
        if not isinstance(raw, dict) or set(raw) != {'questions'}:
            raise ValueError('final dataset needs the explicit authored questions schema')
        rows = questions(raw['questions'])
        assert_scoring_protocol(rows, original['config']['protocol'])
        store = Store(workflow.store.root / 'final-test')
        identity = digest({'dataset': rows, 'candidate': original['current'],
                           'models': original['models'], 'config': original['config_sha256']})
        with store.transaction():
            if (store.root / 'state.json').exists():
                state = store.read()
                if state['identity'] != identity:
                    raise ValueError('final test already exists with different inputs')
                if state.get('dataset_path') != str(Path(dataset).resolve()):
                    raise ValueError('final-test dataset path changed; reuse the original protected file')
                if state.get('implementation_sha256') != workflow.implementation:
                    raise ValueError('final-test implementation identity is missing or changed')
                if state['questions'] != rows or state['trials'] != original['config']['execution']['trials']:
                    raise ValueError('saved final-test dataset or trial count changed')
                if state['stage'] == 'running':
                    return {'status': 'running', 'count': state['count']}
                if resume and state['stage'] == 'incomplete':
                    pending = state['pending']
                    request = read_json(store.root / 'jobs' / pending['id'] / 'request.json')
                    if digest(request) != pending['input_sha256']:
                        raise ValueError('final-test request changed after scheduling')
                    expected = {'questions': rows, 'candidate': original['current'], 'models': original['models'],
                                'config': original['config'], 'sample': 'final',
                                'implementation_sha256': workflow.implementation}
                    if request['kind'] != 'measure' or any(request['payload'].get(k) != v for k, v in expected.items()):
                        raise ValueError('final-test request no longer matches frozen inputs')
                    directory = store.root / 'jobs' / pending['id']
                    try:
                        with lock(directory / '.execution.lock', blocking=False):
                            started = read_json(directory / 'started.json') if (directory / 'started.json').exists() else {}
                            if alive(started.get('process')) or group_active(started.get('pgid')):
                                raise ValueError('previous final-test worker or child is still active')
                    except BlockingIOError:
                        raise ValueError('previous final-test worker is still active') from None
                    finished = store.poll(state, env=workflow.env)
                    if finished is None:
                        raise ValueError('previous final-test worker is still active')
                    _, result = finished
                    if result['status'] not in ('failed', 'interrupted'):
                        raise ValueError('only an unsuccessful final-test attempt may resume')
                    if result.get('diagnostics', {}).get('unresolved_review') == 'rubric_judgment':
                        raise ValueError('final-test rubric judgment is unresolved; resume would reuse the same judgments')
                    old_report = read_json(store.root / 'report.json')
                    archive = store.root / 'reports' / (pending['id'] + '.json')
                    if archive.exists() and read_json(archive) != old_report:
                        raise ValueError('historical final-test report changed')
                    atomic(archive, old_report)
                    state['stage'] = 'running'
                    store.event(state, 'resumed', previous_job=pending['id'])
                    store.submit(state, 'measure', request['payload'], env=workflow.env)
                    return {'status': 'running', 'count': state['count']}
                if (store.root / 'report.json').exists():
                    return read_json(store.root / 'report.json')
                return {'status': state['stage'], 'count': state['count']}
            if resume:
                raise ValueError('cannot resume a final test that has not started')
            state = {'identity': identity, 'events': [], 'pending': None,
                     'stage': 'running', 'count': len(rows), 'created_at': time.time(),
                     'dataset_path': str(Path(dataset).resolve()),
                     'implementation_sha256': workflow.implementation,
                     'questions': rows, 'trials': original['config']['execution']['trials']}
            store.submit(state, 'measure', {'run_id': original['run_id'] + '-final',
                         'config': original['config'], 'models': original['models'],
                         'implementation_sha256': original['implementation_sha256'],
                         # Final measurement has its own root. Keep parent
                         # development artifacts private as well; do not hide
                         # the entire parent/final-test tree, which also hosts
                         # the public candidate execution workspace.
                         'private_paths': [str(Path(dataset).resolve()),
                                           *(str(path) for path in private_artifact_paths(workflow.store.root))],
                         'questions': rows, 'candidate': original['current'], 'sample': 'final'}, env=workflow.env)
        return {'status': 'running', 'count': len(rows)}


def poll(workflow, *, launch_missing=True):
    store = Store(workflow.store.root / 'final-test')
    with store.transaction():
        state = store.read()
        if state['stage'] != 'running':
            return read_json(store.root / 'report.json')
        finished = store.poll(state, env=workflow.env, launch_missing=launch_missing)
        if finished is None:
            return {'status': 'running', 'progress': store.progress(state['pending']['id'])}
        _, result = finished
        if result['status'] == 'completed':
            report = summary(state['questions'], result['output']['measurements'], state['trials'])
            report = {key: value for key, value in report.items() if key != 'per_task'}
            report.update(status='completed', identity=state['identity'])
        else:
            report = {'status': 'incomplete', 'error': result.get('error'), 'identity': state['identity']}
            if result.get('diagnostics', {}).get('unresolved_review') == 'rubric_judgment':
                report['unresolved_review'] = 'rubric_judgment'
        state['stage'] = report['status']
        store.event(state, 'attempt_finished', job=state['pending']['id'], status=report['status'])
        atomic(store.root / 'reports' / (state['pending']['id'] + '.json'), report)
        atomic(store.root / 'report.json', report)
        store.save(state)
        # Deliberately no update to the customization state, history, or main context.
        return report
