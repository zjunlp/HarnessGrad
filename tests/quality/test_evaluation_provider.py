"""Explicit offline provider controls; these do not execute a real benchmark."""
import json
from pathlib import Path
import sys
from types import ModuleType

import pytest

from harnessgrad.execution.evaluation_provider import (CATALOG_SCHEMA, RESULT_SCHEMA,
    agent_configuration, export_candidate, validate_result)


class FakeEvaluationProvider:
    def __init__(self):
        self.events = []
        self.requests = []
        self.interrupt = False
        self.unclean = False
    def catalog(self, dataset):
        self.events.append('catalog')
        return {'schema': CATALOG_SCHEMA, 'benchmark': {'id': dataset, 'revision': 'fixture-1'},
                'metric': {'name': 'fixture-score', 'direction': 'maximize'},
                'tasks': [{'task_id': 'train-one', 'goal': 'public train prompt'},
                          {'task_id': 'heldout', 'goal': 'public heldout prompt'}],
                'partitions': {'train': ['train-one'], 'eval': ['heldout']}}
    def evaluate(self, candidate, task_ids, trials, context):
        self.events.append('evaluate')
        self.requests.append((candidate, task_ids, trials, context))
        if self.interrupt:
            raise KeyboardInterrupt('synthetic interruption')
        catalog = self.catalog(context['dataset'])
        return {'schema': RESULT_SCHEMA, 'benchmark': catalog['benchmark'],
                'candidate_digest': candidate['digest'],
                'aggregate': {'value': 17.0 + context['round'], 'metric': catalog['metric']},
                'measurement': {'per_task': {tid: 0.5 for tid in task_ids}, 'trials': trials,
                    'traces': {tid: '{"event":"synthetic trace"}\n' for tid in task_ids},
                    'verdicts': {tid: {'score': 0.5, 'detail': 'public fixture feedback',
                        'evidence': {'verify_run_id': 'fixture-verify'}} for tid in task_ids}},
                'execution': {'status': 'succeeded'}, 'cleanup': {'complete': not self.unclean},
                'validity': {'valid': True}, 'artifacts': []}
    def cancel(self):
        self.events.append('cancel')
    def close(self):
        self.events.append('close')


@pytest.fixture
def harness(tmp_path):
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'agent.py').write_text('print("synthetic candidate")\n')
    (root / 'harness.json').write_text(json.dumps({'name': 'fixture', 'version': '1',
                                                 'entrypoint': 'agent.py', 'env_kinds': ['files']}))
    return root


@pytest.fixture
def driver_control(tmp_path, monkeypatch, harness):
    import driver
    from harnessgrad import config
    from harnessgrad.execution import candidate_runtime
    from harnessgrad.provenance import verification_context
    from data.scaffolds import registry
    provider = FakeEvaluationProvider()
    module = ModuleType('offline_evaluation_fixture')
    module.create = lambda options: provider
    monkeypatch.setitem(sys.modules, module.__name__, module)
    monkeypatch.setenv('HG_REVIEWED_ENVIRONMENT_ONLY', '1')
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    monkeypatch.setenv('HG_AGENT_MODEL', 'driver-fixture-model')
    monkeypatch.setenv('HG_AGENT_API_KEY', 'synthetic-secret-value')
    config.reset()
    def forbidden(*args, **kwargs):
        pytest.fail('external evaluation called native benchmark execution or grading')
    for name in ('load', 'load_split', 'load_tasks', 'load_envs'):
        monkeypatch.setattr(registry, name, forbidden)
    monkeypatch.setattr(driver, 'evaluate', forbidden)
    monkeypatch.setattr(candidate_runtime, 'prepare', forbidden)
    monkeypatch.setattr(candidate_runtime, 'admit', forbidden)
    monkeypatch.setattr(verification_context, 'capture', forbidden)
    argv = ['driver.py', '--harness-path', str(harness), '--dataset', 'benchmark-only-fixture',
            '--sampling', 'all', '--rounds', '1', '--trials', '1', '--jobs', '1',
            '--improver', 'none', '--method-entrypoint', f'{sys.executable} {Path(driver.__file__).parent}/methods/noop/run.py',
            '--no-sandbox', '--evaluation-provider', module.__name__ + ':create',
            '--run-id', 'external-control', '--runs-root', str(tmp_path / 'runs'),
            '--work-root', str(tmp_path / 'work')]
    yield driver, argv, provider, tmp_path / 'runs' / 'external-control'
    config.reset()


def test_formal_driver_h0_and_round_use_public_catalog_and_benchmark_aggregate(driver_control, monkeypatch):
    driver, argv, provider, run_dir = driver_control
    monkeypatch.setattr(sys, 'argv', argv)
    assert driver.main() == 0
    points = [json.loads(line) for line in (run_dir / 'curve.jsonl').read_text().splitlines()]
    assert [point['score'] for point in points] == [17.0, 18.0]
    assert all(point['per_task'] == {'train-one': 0.5} for point in points)
    assert [request[1] for request in provider.requests] == [['train-one'], ['train-one']]
    candidate = provider.requests[0][0]
    assert candidate['configuration']['env']['HG_AGENT_MODEL'] == 'driver-fixture-model'
    assert candidate['configuration']['credential_env']['HG_AGENT_API_KEY'] == 'HG_AGENT_API_KEY'
    assert 'synthetic-secret-value' not in json.dumps(candidate)
    assert provider.events[-1] == 'close' and 'cancel' not in provider.events
    assert (run_dir / 'evaluations' / 'round-1' / 'result.json').is_file()


def test_formal_driver_eval_side_uses_same_provider(driver_control, monkeypatch):
    driver, argv, provider, run_dir = driver_control
    monkeypatch.setattr(sys, 'argv', [*argv, '--side', 'eval'])
    assert driver.main() == 0
    assert len(provider.requests) == 1
    assert provider.requests[0][1] == ['heldout']
    point = json.loads((run_dir / 'curve.jsonl').read_text())
    assert point['side'] == 'eval' and point['score'] == 17.0


def test_driver_cancels_and_closes_provider_on_interrupt(driver_control, monkeypatch):
    driver, argv, provider, run_dir = driver_control
    provider.interrupt = True
    monkeypatch.setattr(sys, 'argv', argv)
    with pytest.raises(KeyboardInterrupt, match='synthetic interruption'):
        driver.main()
    assert provider.events[-2:] == ['cancel', 'close']
    assert not (run_dir / 'curve.jsonl').exists()


def test_unconfirmed_cleanup_never_publishes_curve(driver_control, monkeypatch):
    driver, argv, provider, run_dir = driver_control
    provider.unclean = True
    monkeypatch.setattr(sys, 'argv', argv)
    with pytest.raises(ValueError, match='cleanup'):
        driver.main()
    assert provider.events[-2:] == ['cancel', 'close']
    assert not (run_dir / 'curve.jsonl').exists()


def test_agent_configuration_excludes_judge_and_secret_values():
    value = agent_configuration({'HG_AGENT_API_KEY': 'private', 'HG_AGENT_BEARER_TOKEN': 'bearer',
                                 'HG_AGENT_MODEL': 'a', 'HG_JUDGE_MODEL': 'b'})
    assert value['env']['HG_AGENT_MODEL'] == 'a'
    assert 'HG_JUDGE_MODEL' not in value['env']
    assert value['credential_env']['HG_AGENT_BEARER_TOKEN'] == 'HG_AGENT_BEARER_TOKEN'
    assert 'private' not in json.dumps(value) and 'bearer' not in json.dumps(value)


def test_unsupported_candidate_runtime_is_explicit(harness, tmp_path):
    manifest = json.loads((harness / 'harness.json').read_text())
    manifest['runtime_paths'] = ['/unbound/runtime']
    (harness / 'harness.json').write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match='runtime paths'):
        export_candidate(harness, tmp_path / 'export')


def test_old_trial_executor_flags_are_removed():
    from harnessgrad.entrypoints.run_parser import build_parser
    with pytest.raises(SystemExit):
        build_parser().parse_args(['--trial-executor', 'old:factory'])


@pytest.mark.parametrize('name', ['methods.editor', 'base_harness.loop', '../plugin', 'a:b'])
def test_provider_module_cannot_import_a_method_or_candidate(name):
    from harnessgrad.execution.evaluation_provider import provider_module
    with pytest.raises(ValueError, match='trusted plugin'):
        provider_module(name)


def test_invalid_evaluation_cannot_publish_score(harness, tmp_path):
    candidate = export_candidate(harness, tmp_path / 'export')
    provider = FakeEvaluationProvider()
    context = {'dataset': 'fixture', 'round': 0}
    result = provider.evaluate(candidate, ['train-one'], 1, context)
    result['validity'] = {'valid': False, 'reason': 'synthetic invalid'}
    with pytest.raises(ValueError, match='invalid evaluation cannot'):
        validate_result(result, catalog=provider.catalog('fixture'), candidate=candidate,
                        task_ids=['train-one'], trials=1)


def test_lower_is_better_is_not_silently_inverted(driver_control, monkeypatch):
    driver, argv, provider, run_dir = driver_control
    original = provider.catalog
    def catalog(dataset):
        result = original(dataset)
        result['metric']['direction'] = 'minimize'
        return result
    provider.catalog = catalog
    monkeypatch.setattr(sys, 'argv', argv)
    with pytest.raises(ValueError, match='maximize benchmark metric'):
        driver.main()
    assert not provider.requests
    assert provider.events[-2:] == ['cancel', 'close']


def test_method_receives_only_training_feedback(driver_control, monkeypatch, tmp_path):
    driver, argv, provider, run_dir = driver_control
    split = tmp_path / 'private-split.json'
    split.write_text(json.dumps({'train': ['train-one'], 'eval': ['heldout']}))
    argv += ['--split', str(split)]
    method = tmp_path / 'feedback_method.py'
    method.write_text('''import json, shutil, sys
from pathlib import Path
request=json.load(sys.stdin)
base=Path(request['base_harness'])
feedback=json.loads((base/'_harnessgrad/tasks/train-one.json').read_text())
assert feedback['goal']=='public train prompt'
assert feedback['score']==0.5
assert feedback['verdict']['detail']=='public fixture feedback'
assert feedback['verdict']['evidence']['verify_run_id']=='fixture-verify'
round_record=json.loads((base/'_harnessgrad/round.json').read_text())
assert round_record['split']=={'train':['train-one']}
assert round_record['split_protocol']['kind']=='custom-heldout'
for page in (base/'_harnessgrad/history').glob('*.json'):
    assert 'heldout' not in json.dumps(json.loads(page.read_text()).get('split'))
assert not (base/'_harnessgrad/tasks/heldout.json').exists()
assert request['incumbent_score']==17.0
dest=Path(request['workspace'])/'candidate'
shutil.copytree(base,dest)
(dest/'feedback_seen.json').write_text(json.dumps({'seen':True}))
Path(request['trajectory_out']).write_text(json.dumps({'steps':[{'harness_dir':str(dest)}]}))
print(json.dumps({'steps':1,'changed':True,'generation_tokens':0}))
''')
    argv[argv.index('--method-entrypoint') + 1] = f'{sys.executable} {method}'
    monkeypatch.setattr(sys, 'argv', argv)
    assert driver.main() == 0
    assert json.loads((run_dir / 'state_after_round1' / 'feedback_seen.json').read_text()) == {'seen': True}
    saved = json.loads((run_dir / 'verdicts/round-0/train-one.json').read_text())
    assert saved['evidence']['verify_run_id'] == 'fixture-verify'
    metadata = json.loads((run_dir / 'run_meta.json').read_text())
    assert metadata['split_protocol']['manifest']['eval'] == ['heldout']


def test_unmeasurable_candidate_does_not_call_native_aggregation(driver_control, monkeypatch, tmp_path):
    driver, argv, provider, run_dir = driver_control
    method = tmp_path / 'bad_candidate_method.py'
    method.write_text('''import json, shutil, sys
from pathlib import Path
request=json.load(sys.stdin)
dest=Path(request['workspace'])/'candidate'
shutil.copytree(Path(request['base_harness']),dest)
(dest/'agent.py').unlink()
Path(request['trajectory_out']).write_text(json.dumps({'steps':[{'harness_dir':str(dest)}]}))
print(json.dumps({'steps':1,'changed':True,'generation_tokens':0}))
''')
    argv[argv.index('--method-entrypoint') + 1] = f'{sys.executable} {method}'
    monkeypatch.setattr(sys, 'argv', argv)
    driver.main()
    points = [json.loads(line) for line in (run_dir / 'curve.jsonl').read_text().splitlines()]
    assert len(provider.requests) == 1
    assert points[-1]['unmeasured']
    assert points[-1]['score'] is None
    assert points[-1]['benchmark_evaluation']['execution']['status'] == 'not_run'



def test_parallel_executor_cancels_before_waiting_for_running_tasks():
    import threading
    from eval.run.scheduling import _in_parallel
    ready, stopped = threading.Event(), threading.Event()
    completed = []
    def measure(index, task):
        if task['task_id'] == 'failure':
            assert ready.wait(3)
            raise KeyboardInterrupt('controller stopped')
        ready.set()
        assert stopped.wait(3), 'cancellation must precede thread drain'
        completed.append(task['task_id'])
        return task
    with pytest.raises(KeyboardInterrupt, match='controller stopped'):
        _in_parallel([{'task_id': 'failure'}, {'task_id': 'running'}], measure, 2,
                     cancel=stopped.set)
    assert completed == ['running']



def test_each_round_uses_framework_selected_task_ids(driver_control, monkeypatch, tmp_path):
    driver, argv, provider, run_dir = driver_control
    original = provider.catalog
    def catalog(dataset):
        value = original(dataset)
        value['tasks'].append({'task_id': 'train-two', 'goal': 'second training task'})
        value['partitions']['train'].append('train-two')
        return value
    provider.catalog = catalog
    policy = tmp_path / 'selector.py'
    policy.write_text("def select(**request):\n    assert list(request['pool']) == ['train-one', 'train-two']\n    return ['train-two']\n")
    monkeypatch.setattr(sys, 'argv', [*argv, '--round-task-selector', str(policy)])
    assert driver.main() == 0
    assert [request[1] for request in provider.requests] == [['train-one', 'train-two'], ['train-two']]
    points = [json.loads(line) for line in (run_dir / 'curve.jsonl').read_text().splitlines()]
    assert points[1]['sampling']['task_ids'] == ['train-two']
    assert points[1]['score'] == 18.0
    assert (run_dir / 'round_tasks' / 'round-1.json').is_file()



def test_method_early_stop_keeps_native_completion_semantics(driver_control, monkeypatch):
    driver, argv, provider, run_dir = driver_control
    argv[argv.index('--rounds') + 1] = '3'
    monkeypatch.setattr(sys, 'argv', argv)
    assert driver.main() == 0
    assert len(provider.requests) == 2
    metadata = json.loads((run_dir / 'run_meta.json').read_text())
    assert metadata['completion']['status'] == 'early_stop'



def test_explicit_agent_flags_are_exported_and_restored(driver_control, monkeypatch):
    import os
    driver, argv, provider, run_dir = driver_control
    monkeypatch.setenv('HG_AGENT_BACKEND', 'openai')
    monkeypatch.setattr(sys, 'argv', [*argv, '--agent-model', 'explicit-cli-model', '--agent-backend', 'mock'])
    assert driver.main() == 0
    for candidate, *_ in provider.requests:
        assert candidate['configuration']['env']['HG_AGENT_MODEL'] == 'explicit-cli-model'
        assert candidate['configuration']['env']['HG_AGENT_BACKEND'] == 'mock'
    assert os.environ['HG_AGENT_MODEL'] == 'driver-fixture-model'
    assert os.environ['HG_AGENT_BACKEND'] == 'openai'


def test_random_sampling_keeps_native_deterministic_rule(monkeypatch):
    from types import SimpleNamespace
    from harnessgrad.orchestration.external_evaluation import _partition
    from eval.run.metrics import select_task_set
    ids = [f'task-{index}' for index in range(12)]
    catalog = {'tasks': [{'task_id': task} for task in ids]}
    args = SimpleNamespace(split=None, side='train', tasks=None, sampling='random_3')
    monkeypatch.setenv('HARNESSGRAD_SEED', 'first-run-seed')
    first = _partition(args, catalog)[1]
    monkeypatch.setenv('HARNESSGRAD_SEED', 'second-run-seed')
    assert _partition(args, catalog)[1] == first == select_task_set({}, 'random_3', within=ids)
