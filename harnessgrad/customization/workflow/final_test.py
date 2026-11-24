"""Explicit final-test entrypoint, unavailable to the customization agents."""
from __future__ import annotations

from pathlib import Path
import time

from .acceptance import summary
from .contracts import digest, model_identity, read_json
from .data import assert_scoring_protocol, questions
from .execution import private_artifact_paths
from .store import Store, atomic


def launch(workflow, dataset):
    with workflow.store.transaction():
        original = workflow.store.read()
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
                if (store.root / 'report.json').exists():
                    return read_json(store.root / 'report.json')
                return {'status': state['stage'], 'count': state['count']}
            state = {'identity': identity, 'events': [], 'pending': None,
                     'stage': 'running', 'count': len(rows), 'created_at': time.time(),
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


def poll(workflow):
    store = Store(workflow.store.root / 'final-test')
    with store.transaction():
        state = store.read()
        if state['stage'] != 'running':
            return read_json(store.root / 'report.json')
        result = store.poll(state, env=workflow.env)
        if result is None:
            return {'status': 'running', 'progress': store.progress(state['pending']['id'])}
        if result['status'] == 'completed':
            report = summary(state['questions'], result['output']['measurements'], state['trials'])
            report = {key: value for key, value in report.items() if key != 'per_task'}
            report.update(status='completed', identity=state['identity'])
        else:
            report = {'status': 'incomplete', 'error': result.get('error'), 'identity': state['identity']}
        state['stage'] = report['status']
        atomic(store.root / 'report.json', report)
        store.save(state)
        # Deliberately no update to the customization state, history, or main context.
        return report
