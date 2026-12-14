"""Real local signal delivery against an explicitly fake pending provider."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time

import pytest

from harnessgrad.orchestration.external_evaluation import _cancel_on_term


def test_signal_scope_restores_handler_and_leaves_worker_threads_unchanged():
    previous = signal.getsignal(signal.SIGTERM)
    with _cancel_on_term() as begin_cleanup:
        current = signal.getsignal(signal.SIGTERM)
        assert current is not previous
        begin_cleanup()
        current(signal.SIGTERM, None)
    assert signal.getsignal(signal.SIGTERM) is previous
    observed = []
    def worker():
        with _cancel_on_term():
            observed.append(signal.getsignal(signal.SIGTERM))
    thread = threading.Thread(target=worker)
    thread.start()
    thread.join(2)
    assert not thread.is_alive() and observed == [previous]
    assert signal.getsignal(signal.SIGTERM) is previous


@pytest.mark.parametrize('signal_group', [False, True])
def test_formal_driver_sigterm_cancels_pending_provider_before_exit(tmp_path, signal_group):
    platform = Path(__file__).resolve().parents[2]
    events = tmp_path / 'events.jsonl'
    module = tmp_path / 'fake_pending_provider.py'
    module.write_text('''import json, subprocess, sys, time
from pathlib import Path
class Provider:
    def __init__(self, options):
        self.path=Path(options['events'])
    def record(self, value):
        with self.path.open('a') as stream:
            stream.write(json.dumps(value)+'\\n')
    def catalog(self, dataset):
        return {'schema':'harnessgrad.evaluation-catalog/1',
            'benchmark':{'id':dataset,'revision':'synthetic-1'},
            'metric':{'name':'fixture-score','direction':'maximize'},
            'tasks':[{'task_id':'fixture','goal':'Synthetic pending evaluation'}]}
    def evaluate(self, candidate, task_ids, trials, context):
        self.record('pending')
        child = ('import json,sys,time; from pathlib import Path; '
                 'p=Path(sys.argv[1]); '
                 'p.open(\"a\").write(json.dumps(\"wait-child-ready\")+chr(10)); time.sleep(120)')
        subprocess.run([sys.executable, '-c', child, str(self.path)], check=True)
    def cancel(self):
        self.record('cancel')
        time.sleep(0.3)
        subprocess.run([sys.executable, '-c', 'pass'], check=True)
        self.record('cleanup-complete')
    def close(self):
        self.record('close')
def create(options):
    return Provider(options)
''')
    source = tmp_path / 'candidate'
    source.mkdir()
    (source / 'agent.py').write_text('print("synthetic candidate; never executed")\n')
    (source / 'harness.json').write_text(json.dumps({'name':'signal-fixture', 'version':'1',
        'entrypoint':'agent.py','env_kinds':['files']}))
    config = tmp_path / 'provider.json'
    config.write_text(json.dumps({'events':str(events)}))
    launcher = tmp_path / 'controller.py'
    launcher.write_text('''import json, signal, sys
from pathlib import Path
import driver
path=Path(sys.argv[1])
def record(value):
    with path.open('a') as stream:
        stream.write(json.dumps(value)+'\\n')
def old(signum, frame):
    raise RuntimeError('old handler must not receive active-provider termination')
signal.signal(signal.SIGTERM, old)
sys.argv=['driver.py', *sys.argv[2:]]
try:
    driver.main()
except KeyboardInterrupt:
    record('interrupted')
    code=130
else:
    code=0
finally:
    record('handler-restored' if signal.getsignal(signal.SIGTERM) is old else 'handler-leaked')
raise SystemExit(code)
''')
    argv = [sys.executable, str(launcher), str(events), '--harness-path', str(source),
        '--dataset', 'synthetic-pending', '--sampling', 'all', '--rounds', '0', '--trials', '1',
        '--jobs', '1', '--improver', 'none', '--no-sandbox', '--no-summary',
        '--evaluation-provider', 'fake_pending_provider:create', '--evaluation-config', str(config),
        '--run-id', 'signal-control', '--runs-root', str(tmp_path/'runs'), '--work-root', str(tmp_path/'work')]
    env = {'PATH':os.environ.get('PATH',os.defpath), 'LANG':'C.UTF-8', 'PYTHONDONTWRITEBYTECODE':'1',
        'PYTHONPATH':str(tmp_path)+os.pathsep+str(platform), 'HG_REVIEWED_ENVIRONMENT_ONLY':'1',
        'HG_AGENT_BACKEND':'mock', 'HG_AGENT_MODEL':'synthetic-model'}
    with subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                          cwd=platform, env=env, start_new_session=True) as process:
        def wait_for(value):
            end = time.monotonic() + 10
            while time.monotonic() < end:
                recorded = events.read_text().splitlines() if events.exists() else []
                if json.dumps(value) in recorded:
                    return
                if process.poll() is not None:
                    output, errors = process.communicate()
                    raise AssertionError(f'controller exited before {value}: {output}\n{errors}')
                time.sleep(0.02)
            process.kill()
            raise AssertionError(f'timed out before {value}')
        wait_for('wait-child-ready')
        if signal_group:
            os.killpg(process.pid, signal.SIGTERM)
        else:
            process.send_signal(signal.SIGTERM)
        wait_for('cancel')
        process.send_signal(signal.SIGTERM)
        output, errors = process.communicate(timeout=10)
        assert process.returncode == 130, output + errors
    assert [json.loads(line) for line in events.read_text().splitlines()] == [
        'pending', 'wait-child-ready', 'cancel', 'cleanup-complete', 'close', 'interrupted', 'handler-restored']
