"""Release entrypoints fail before H0; a surviving H0 is not run completion."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
from types import SimpleNamespace
from types import ModuleType

import pytest

from harnessgrad import config
from harnessgrad.orchestration import readiness
from harnessgrad.experiment.completion import describe
from harnessgrad.experiment.config import to_argv

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(autouse=True)
def isolated_configuration(monkeypatch):
    for name in tuple(os.environ):
        if name.startswith(('HG_METHOD_', 'HG_IMPROVER', 'HG_AGENT_', 'HG_JUDGE_', 'HG_ENV_')) or name == 'DEEPSEEK_API_KEY':
            monkeypatch.delenv(name)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    config.reset()
    yield
    config.reset()


def args(name='noop', **changes):
    values = dict(side='train', rounds=1, sampling='all', trials=1, harness='loop',
        harness_dir=str(ROOT/'base_harness/loop'), improver=None, improver_model=None,
        method_entrypoint=f'{sys.executable} {ROOT}/methods/{name}/run.py')
    values.update(changes)
    return SimpleNamespace(**values)


def endpoint_env(monkeypatch, prefix, base):
    for field, value in [('BASE_URL',base), ('MODEL','local-scripted'), ('API_KEY','PRIVATE_CONTROL_KEY')]:
        monkeypatch.setenv(prefix+field,value)
    config.reset()


def test_live_agent_configuration_is_checked_locally_and_redacted(monkeypatch):
    monkeypatch.setenv('HG_AGENT_BACKEND','openai');config.reset()
    rows = readiness.configuration_checks(args())
    assert rows[0].name == 'agent' and not rows[0].ok and rows[0].required
    assert 'HG_AGENT_MODEL' in rows[0].detail and 'HG_AGENT_API_KEY' in rows[0].detail
    endpoint_env(monkeypatch,'HG_AGENT_','http://127.0.0.1:1/v1')
    assert readiness.configuration_checks(args())[0].ok
    assert 'PRIVATE_CONTROL_KEY' not in readiness.render(readiness.configuration_checks(args()))


def test_known_published_method_requires_cli_editor_even_with_endpoint_credentials(monkeypatch):
    endpoint_env(monkeypatch, 'HG_METHOD_', 'http://127.0.0.1:1/v1')
    rows = readiness.configuration_checks(args('dgm', improver='none'))
    by_name = {row.name: row for row in rows}
    assert set(by_name) == {'editor', 'method'}
    assert by_name['editor'].required and not by_name['editor'].ok
    assert 'CLI Meta-Harness' in by_name['editor'].detail
    assert by_name['method'].ok
    assert 'checked separately' in by_name['method'].detail


@pytest.fixture
def declared_cli(monkeypatch, tmp_path):
    registry = tmp_path / 'improvers.json'
    registry.write_text(json.dumps({
        'default': 'release-test-cli',
        'improvers': {'release-test-cli': {'name': 'release-test-cli', 'kind': 'cli',
            'launcher': sys.executable, 'provider': 'release-fixture', 'model': 'scripted'}},
    }))
    monkeypatch.setenv('HG_IMPROVER_CONFIG', str(registry))
    return 'release-test-cli'


def test_local_configuration_check_never_connects(monkeypatch, declared_cli):
    def forbidden(*_args,**_kwargs): raise AssertionError('local preflight contacted a provider')
    monkeypatch.setattr(readiness.urllib.request,'urlopen',forbidden)
    assert readiness.all_required_ok(readiness.configuration_checks(args('dgm', improver=declared_cli)))


@pytest.mark.parametrize('name', ['noop','echo_base'])
def test_model_free_and_external_methods_are_not_assumed_to_need_editor(name,tmp_path):
    assert readiness.configuration_checks(args(name))==[]
    script=tmp_path/'own.py';script.write_text('pass\n')
    assert readiness.configuration_checks(args(method_entrypoint=f'{sys.executable} {script}'))==[]
    assert readiness.configuration_checks(args('dgm',side='eval'))==[]
    assert readiness.configuration_checks(args('dgm',rounds=0))==[]


def test_instruction_module_and_trial_requirements_are_local(monkeypatch, declared_cli, tmp_path):
    # Exercise requirement declarations with an authored method, independently of
    # any published method implementation or third-party search strategy.
    requirements = {'instruction_file': True}
    monkeypatch.setattr(readiness, '_method_plan', lambda _args: {
        'name': 'authored-requirements-control', 'requires': requirements,
        'needs_editor': False})
    tree = tmp_path / 'harness'
    tree.mkdir()
    (tree / 'harness.json').write_text(json.dumps({
        'name': 'requirements-control', 'version': '1', 'entrypoint': 'agent.py'}))
    (tree / 'agent.py').write_text('pass\n')
    rows = readiness.configuration_checks(args(harness_dir=str(tree)))
    assert not rows[-1].ok and 'instruction_path' in rows[-1].detail
    (tree / 'AGENTS.md').write_text('Authored instruction resource.\n')
    assert readiness.configuration_checks(args(harness_dir=str(tree)))[-1].ok
    requirements.clear(); requirements.update(modules=True, min_trials=2)
    rows = readiness.configuration_checks(args(harness_dir=str(tree)))
    assert not rows[-1].ok
    monkeypatch.setenv('HG_POLICY_CONFIG', json.dumps({'modules': {'core': ['agent.py']}}))
    assert readiness.configuration_checks(args(harness_dir=str(tree), trials=2))[-1].ok
    monkeypatch.setenv('HG_POLICY_CONFIG', json.dumps({'modules': {'core': ['../private']}}))
    assert not readiness.configuration_checks(args(harness_dir=str(tree), trials=2))[-1].ok


@contextmanager
def server(status=200):
    calls=[]
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_):pass
        def do_GET(self):
            calls.append((self.command,self.path));raw=b'{"data":[]}'
            self.send_response(status);self.send_header('Content-Length',str(len(raw)))
            self.end_headers();self.wfile.write(raw)
        def do_POST(self):
            calls.append(('POST',self.path));self.send_error(500,'generation forbidden')
    http=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
    try:yield f'http://127.0.0.1:{http.server_port}/v1',calls
    finally:http.shutdown();http.server_close();thread.join()


@pytest.mark.parametrize('method_name', ['dgm', 'rrsi', 'meta_harness'])
def test_requested_network_checks_only_needed_channels_without_generation(monkeypatch, declared_cli,
                                                                         method_name):
    with server() as (agent, calls_a), server(503) as (role, calls_r):
        monkeypatch.setenv('HG_AGENT_BACKEND', 'openai')
        endpoint_env(monkeypatch, 'HG_AGENT_', agent)
        endpoint_env(monkeypatch, 'HG_METHOD_', role)
        rows = readiness.endpoint_checks(args(method_name, improver=declared_cli, rounds=2))
        assert rows[0].name == 'agent-endpoint' and rows[0].ok
        assert calls_a == [('GET', '/v1/models')]
        assert len(rows) == 1 and not calls_r
        assert 'PRIVATE_CONTROL_KEY' not in readiness.render(rows)


def test_malformed_endpoint_url_never_echoes_private_value(monkeypatch,tmp_path):
    marker='PRIVATE_URL_MARKER_RELEASE_CONTROL'
    result=readiness._probe_endpoint('agent-endpoint','invalid:'+marker,'private-key')
    assert not result.ok and result.required
    assert marker not in readiness.render([result])
    env=clean_env();env.update(HG_AGENT_BACKEND='openai',HG_AGENT_MODEL='local-scripted',
        HG_AGENT_BASE_URL=marker,HG_AGENT_API_KEY='private-key')
    completed=driver(tmp_path,rounds=0,extra=('--check-net',),env=env)
    assert completed.returncode==2
    assert marker not in completed.stdout+completed.stderr
    assert 'Traceback' not in completed.stderr


@pytest.mark.parametrize('role,prefix',[('judge','HG_JUDGE_'),('environment','HG_ENV_')])
def test_selected_judge_and_environment_configuration_uses_no_key_placeholder(role,prefix,monkeypatch):
    spec={'model':'local-scripted','max_calls':1}
    tables={'verifiers':{'chosen':{'judge':spec}} if role=='judge' else {},
        'setups':{'chosen':{'tool_relay':{'model':spec}}} if role=='environment' else {}}
    rows=readiness.selected_model_checks(args(),**tables)
    assert len(rows)==1 and not rows[0].ok and prefix+'BASE_URL' in rows[0].detail
    with server() as (base,calls):
        monkeypatch.setenv(prefix+'BASE_URL',base)
        if role=='environment': monkeypatch.setenv(prefix+'MODEL','local-scripted')
        # Ordinary Judge admits an absent key for a local unauthenticated server.
        config.reset()
        rows=readiness.selected_model_checks(args(check_net=True),**tables)
        assert all(row.ok and row.required for row in rows)
        assert [row.name for row in rows]==[role,role+'-endpoint']
        assert calls==[('GET','/v1/models')]


@pytest.fixture
def selected_judged_dataset(monkeypatch):
    from collections.abc import Mapping
    module=ModuleType('data.demo')
    module.KIND='fixture';module.ORACLE_SOURCE='released'
    tasks=[{'task_id':name,'goal':'Write a public answer.'} for name in ('chosen','unavailable','exam')]
    module.load=lambda:(tasks,{t['task_id']:'expected' for t in tasks})
    module.SPLIT={'train':['chosen','unavailable'],'eval':['exam']}
    reads=[]
    class Selected(Mapping):
        def __init__(self,values):self.values=values
        def __iter__(self):return iter(('chosen','unavailable','exam'))
        def __len__(self):return 3
        def __getitem__(self,key):
            reads.append(key)
            if key!='chosen':raise RuntimeError('unselected model/runtime is unavailable')
            return self.values
    module.SETUP=Selected({'files':[]})
    module.VERIFY=Selected({'kind':'command','argv':['python3','grader.py'],
        'reward_file':'/verifier/reward.txt',
        'judge':{'model':'local-scripted','max_calls':1},
        'result_contract':{'version':1,'score_range':[0,1],'require_exit_zero':True}})
    module.ENV=Selected({'kind':'files'})
    monkeypatch.setitem(sys.modules,'data.demo',module)
    return module,reads


def test_readonly_preflight_only_loads_selected_model_declarations(selected_judged_dataset,monkeypatch):
    _,reads=selected_judged_dataset
    with server() as (base,calls):
        monkeypatch.setenv('HG_JUDGE_BASE_URL',base);config.reset()
        rows=readiness.selected_model_checks(args(dataset='demo',tasks='chosen',split='declared',check_net=True))
        assert all(row.ok for row in rows)
        assert reads==['chosen','chosen']
        assert calls==[('GET','/v1/models')]


def test_missing_selected_judge_blocks_driver_before_actor_without_curve(selected_judged_dataset,tmp_path,monkeypatch):
    import driver as entry
    _,reads=selected_judged_dataset
    monkeypatch.setattr(entry,'load_env',lambda *_:{})
    monkeypatch.setattr(entry,'_probe_tool_calls',lambda *_args,**_kwargs:pytest.fail('must not call a model'))
    monkeypatch.setattr(entry,'evaluate',lambda *_args,**_kwargs:pytest.fail('actor must not run before judge configuration'))
    monkeypatch.setattr(sys,'argv',['driver.py','--dataset','demo','--harness','loop',
        '--tasks','chosen','--sampling','all','--rounds','0','--improver','none',
        '--run-id','judge-missing','--runs-root',str(tmp_path/'runs'),'--work-root',str(tmp_path/'work')])
    assert entry.main()==2
    assert reads==['chosen','chosen','chosen']
    assert not (tmp_path/'runs').exists()
    assert not (tmp_path/'work').exists()


def test_whole_pool_status_failure_does_not_override_selected_source_ready(selected_judged_dataset,tmp_path,monkeypatch):
    module,reads=selected_judged_dataset
    module.KIND='dataset'
    module.provision_status=lambda:{'present':False,'source_prepared':True,
        'detail':'other instance runtime not provisioned'}
    monkeypatch.setattr(readiness.datasets,'published',lambda:('demo',))
    monkeypatch.setenv('HG_JUDGE_BASE_URL','http://127.0.0.1:1/v1');config.reset()
    # This control isolates selected dataset readiness, without the separate
    # managed-Python actor sandbox requirement of the shipped Loop template.
    harness=tmp_path/'source-ready-fixture';harness.mkdir()
    (harness/'harness.json').write_text(json.dumps({'name':'source-ready-fixture',
        'version':'test','entrypoint':'agent.py','backend':'cli','env_kinds':['files','exec']}))
    (harness/'agent.py').write_text('''import argparse
from pathlib import Path
p=argparse.ArgumentParser();p.add_argument('--task');p.add_argument('--workdir')
a=p.parse_args();w=Path(a.workdir);w.mkdir(parents=True,exist_ok=True)
(w/'answer.txt').write_text('fixture')
(w/'trace.jsonl').write_text('{}\\n')
''')
    plan=args(dataset='demo',tasks='chosen',split='declared',rounds=0,sandbox=False,
        harness='source-ready-fixture',harness_dir=str(harness),
        runs_root=str(tmp_path/'runs'),work_root=str(tmp_path/'work'),check_net=False)
    rows=readiness.plan_checks(plan)
    dataset=next(row for row in rows if row.name=='dataset')
    assert dataset.ok and 'source loaded' in dataset.detail
    assert readiness.all_required_ok(rows),rows
    assert reads==['chosen','chosen']
    # A full-pool status implementation can probe unavailable unselected images.
    # Run readiness must not call it, even merely to print an informational hint.
    def full_pool_probe():raise AssertionError('whole-pool runtime probe is forbidden')
    module.provision_status=full_pool_probe
    reads.clear()
    rows=readiness.plan_checks(plan)
    assert readiness.all_required_ok(rows),rows
    assert reads==['chosen','chosen']
    # A genuinely unavailable selected runtime must still fail the same preflight.
    plan.tasks='unavailable'
    rows=readiness.plan_checks(plan)
    assert not readiness.all_required_ok(rows)
    assert any(row.name=='selected-models' and not row.ok for row in rows)
    assert not (tmp_path/'runs').exists() and not (tmp_path/'work').exists()


def clean_env():
    env={k:v for k,v in os.environ.items() if not k.startswith(('HG_METHOD_','HG_IMPROVER','HG_AGENT_'))
        and k!='DEEPSEEK_API_KEY'}
    env.update(HG_AGENT_BACKEND='mock',PYTHONDONTWRITEBYTECODE='1')
    return env


def driver(tmp_path,method='noop',run_id='control',extra=(),env=None,rounds=2):
    method_path=ROOT/'methods'/method/'run.py' if isinstance(method,str) else method
    return subprocess.run([sys.executable,'driver.py','--dataset','demo','--harness','loop',
        '--sampling','all','--rounds',str(rounds),'--method-entrypoint',f'{sys.executable} {method_path}',
        '--improver','none','--runs-root',str(tmp_path/'runs'),'--work-root',str(tmp_path/'work'),
        '--run-id',run_id,*extra],cwd=ROOT,env=env or clean_env(),capture_output=True,text=True,timeout=90)


def test_published_missing_editor_refuses_before_any_paid_baseline(tmp_path):
    result=driver(tmp_path,method='dgm',extra=('--fail-on-incomplete',))
    assert result.returncode==2,result.stdout+result.stderr
    # The earlier method_checks gate refuses even before task loading, so it need
    # not use the later gate's specific wording. Its action and timing are the contract.
    assert 'refusing editor:' in result.stderr and 'CLI Meta-Harness' in result.stderr
    assert not (tmp_path/'runs').exists()
    assert not (tmp_path/'work').exists()


def test_editor_gate_precedes_task_loading_and_paid_calls(tmp_path, monkeypatch):
    import driver as entry
    monkeypatch.setattr(entry, 'load_env', lambda *_: {})
    endpoint_env(monkeypatch, 'HG_METHOD_', 'http://127.0.0.1:1/v1')
    monkeypatch.setattr(entry.datasets, 'load_split',
                        lambda *_: pytest.fail('dataset must not load before editor refusal'))
    monkeypatch.setattr(entry, '_probe_tool_calls',
                        lambda *_args, **_kwargs: pytest.fail('model must not be called'))
    monkeypatch.setattr(entry, 'evaluate',
                        lambda *_args, **_kwargs: pytest.fail('H0 must not start'))
    monkeypatch.setattr(sys, 'argv', ['driver.py', '--dataset', 'demo', '--harness', 'loop',
        '--sampling', 'all', '--rounds', '1', '--method-entrypoint',
        f'{sys.executable} {ROOT}/methods/dgm/run.py', '--improver', 'none',
        '--run-id', 'missing-editor', '--runs-root', str(tmp_path/'runs'),
        '--work-root', str(tmp_path/'work')])
    assert entry.main() == 2
    assert not (tmp_path/'runs').exists() and not (tmp_path/'work').exists()


def test_check_only_bad_endpoint_is_required_failure_and_leaves_no_run(tmp_path):
    with server(401) as (base,calls):
        env=clean_env();env.update(HG_AGENT_BACKEND='openai',HG_AGENT_MODEL='local-scripted',
            HG_AGENT_BASE_URL=base,HG_AGENT_API_KEY='PRIVATE_CONTROL_KEY')
        result=driver(tmp_path,rounds=0,extra=('--check-only','--check-net'),env=env)
        assert result.returncode==2,result.stdout+result.stderr
        assert 'agent-endpoint' in result.stdout and 'FAIL' in result.stdout
        assert 'PRIVATE_CONTROL_KEY' not in result.stdout+result.stderr
        assert calls==[('GET','/v1/models')]
        assert not (tmp_path/'runs').exists()


@pytest.mark.parametrize('strict',[False,True])
def test_method_runtime_failure_keeps_h0_but_reports_incomplete(tmp_path,strict):
    failed=tmp_path/'failed.py';failed.write_text('raise SystemExit(9)\n')
    result=driver(tmp_path,method=failed,rounds=1,extra=('--fail-on-incomplete',) if strict else ())
    assert result.returncode==(2 if strict else 0),result.stdout+result.stderr
    meta=json.loads((tmp_path/'runs/control/run_meta.json').read_text())
    assert meta['completion']['status']=='incomplete'
    assert meta['completion']['completed_rounds']==0
    assert meta['completion']['requested_rounds']==1
    assert meta['completion']['failed_rounds']==[1]
    points=[json.loads(line) for line in (tmp_path/'runs/control/curve.jsonl').read_text().splitlines()]
    assert [p['round'] for p in points]==[0]
    assert 'INCOMPLETE: 0/1' in result.stdout


@pytest.mark.parametrize('method,expected',[('noop','early_stop'),('echo_base','complete')])
def test_graceful_stop_and_completed_measurements_are_distinct_successes(tmp_path,method,expected):
    result=driver(tmp_path,method=method,extra=('--fail-on-incomplete',))
    assert result.returncode==0,result.stdout+result.stderr
    meta=json.loads((tmp_path/'runs/control/run_meta.json').read_text())
    assert meta['completion']['status']==expected
    assert meta['completion']['completed_rounds']==(1 if method=='noop' else 2)
    assert meta['completion']['coverage_complete'] is True


def test_partial_or_unmeasured_results_are_incomplete_and_retries_can_recover():
    h0={'round':0,'measured_by_platform':True,'score':0.,'n_scored':1}
    step={'round':1,'measured_by_platform':True,'score':0.,'n_scored':1}
    assert describe([h0,step],requested_rounds=1,failed_steps=[{'round':1}])['status']=='complete'
    assert describe([h0,{**step,'invalid':{'task':'environment failure'}}],requested_rounds=1)['status']=='incomplete'
    assert describe([{**h0,'n_scored':0}],requested_rounds=0)['status']=='incomplete'
    assert to_argv({'fail_on_incomplete':True})==['--fail-on-incomplete']
    assert to_argv({'fail_on_incomplete':False})==[]


def test_h0_only_smoke_does_not_demand_or_start_an_optimizer(tmp_path):
    result = subprocess.run([sys.executable, 'driver.py', '--dataset', 'demo', '--harness', 'loop',
        '--sampling', 'all', '--rounds', '0', '--improver', 'none', '--fail-on-incomplete',
        '--runs-root', str(tmp_path/'runs'), '--work-root', str(tmp_path/'work'), '--run-id', 'control'],
        cwd=ROOT, env=clean_env(), capture_output=True, text=True, timeout=90)
    assert result.returncode == 0, result.stdout + result.stderr
    assert 'needs --method-entrypoint' not in result.stderr
    meta = json.loads((tmp_path/'runs/control/run_meta.json').read_text())
    assert meta['completion']['status'] == 'complete'
    assert meta['completion']['completed_rounds'] == 0
