"""Authored provider fixtures for retained public QA entry points.

Only the fixture writer/provider imports Arrow. The platform is an empty venv,
and every row is synthetic; no released task or real model is evaluated.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import venv

import pytest

from harnessgrad import config
from harnessgrad.datasets import runtime as dataset_runtime
from harnessgrad.execution.python_runtime.python_artifacts import remove_instance

ROOT = Path(__file__).resolve().parents[2]
NAMES = ('triviaqa', 'hotpotqa')
GUARD = '''
import importlib.abc, importlib.util, json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
for name in ('pip','pyarrow','openai','httpx','yaml','requests'):
    assert importlib.util.find_spec(name) is None, name + ' entered platform'
class Guard(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname in ('data.datasets.gsm8k','data.datasets.triviaqa','data.datasets.hotpotqa') or fullname.split('.')[0] == 'pyarrow':
            raise AssertionError('platform imported provider-owned module: ' + fullname)
sys.meta_path.insert(0, Guard())
def assert_platform_imports():
    assert not any(name in sys.modules for name in ('pyarrow','data.datasets.gsm8k','data.datasets.triviaqa','data.datasets.hotpotqa'))
'''


@pytest.fixture(scope='module')
def qa_platform(tmp_path_factory):
    if not shutil.which('uv'):
        pytest.skip('QA provider controls require uv and cached pyarrow 23 wheels')
    root = Path(tempfile.mkdtemp(prefix='hg-qa-provider-test-', dir=Path.home() / '.cache'))
    directory = tmp_path_factory.mktemp('authored-qa')
    try:
        with pytest.MonkeyPatch.context() as patch:
            patch.setenv('HG_REVIEWED_ENVIRONMENT_ONLY', '1')
            patch.setenv('UV_OFFLINE', '1')
            patch.setenv('UV_PYTHON_DOWNLOADS', 'never')
            config.reset()
            try:
                runtimes = {name: dataset_runtime.prepare(name, root=root / 'providers', timeout_s=120)
                            for name in (*NAMES, 'gsm8k')}
            except (dataset_runtime.DatasetRuntimeUnavailable, ValueError) as exc:
                if any(text in str(exc) for text in ('not found in the cache', 'not cached',
                        'needs to be downloaded from a registry', 'No interpreter found')):
                    pytest.skip('QA controls need installed CPython 3.12 and cached pyarrow 23: ' + str(exc))
                raise
        platform = root / 'platform'
        venv.EnvBuilder(with_pip=False, system_site_packages=False, symlinks=True).create(platform)
        # Only this trusted fixture writer enters an Arrow environment. The
        # platform and actor remain unable to import the loader dependency.
        writer = r'''
import sys
from pathlib import Path
import pyarrow as pa
import pyarrow.parquet as pq
root = Path(sys.argv[1])
for split, count in (('validation',4),('train',4003)):
    path=root/'triviaqa/rc.nocontext';path.mkdir(parents=True,exist_ok=True)
    rows=[{'question':f'Authored TriviaQA {split} row {i}.',
           'answer':{'value':f'Authored canonical {i}',
                     'normalized_aliases':['authored response',f'authored canonical {i}',f'AUTHORED_PRIVATE_ALIAS_{split}_{i}']}}
          for i in range(count)]
    pq.write_table(pa.Table.from_pylist(rows),path/f'{split}-00000-of-00001.parquet')
path=root/'hotpotqa/fullwiki';path.mkdir(parents=True)
rows=[{'question':f'Authored HotpotQA row {i}.','answer':'AUTHORED_RESPONSE',
       'supporting_facts':{'title':[f'AUTHORED_PRIVATE_EVIDENCE_{i}'],'sent_id':[i]}}
      for i in range(8)]
pq.write_table(pa.Table.from_pylist(rows),path/'validation-00000-of-00001.parquet')
path=root/'gsm8k/main';path.mkdir(parents=True)
for split in ('train','test'):
    pq.write_table(pa.Table.from_pylist([{'question':'Authored two plus two?',
        'answer':'AUTHORED_PRIVATE_REASONING\n#### 4'}]),path/f'{split}-00000-of-00001.parquet')
'''
        result = subprocess.run([runtimes['triviaqa']['python'],'-I','-B','-c',writer,
                                 str(directory / 'datasets')], capture_output=True, text=True, timeout=60)
        assert result.returncode == 0, result.stdout + result.stderr
        environment = {key:value for key,value in os.environ.items()
                       if not key.startswith(('HG_', 'HARNESSGRAD_', 'PYTHON'))}
        environment.update(PATH=str(platform/'bin') + os.pathsep + os.environ['PATH'],
            HG_REVIEWED_ENVIRONMENT_ONLY='1', HG_DATASET_RUNTIME_ROOT=str(root/'providers'),
            HG_DATA_ROOT=str(directory/'datasets'), HG_AGENT_BACKEND='mock',
            UV_OFFLINE='1', UV_PYTHON_DOWNLOADS='never', PYTHONDONTWRITEBYTECODE='1')
        (directory/'provider-runtimes.json').write_text(json.dumps(runtimes, indent=2))
        yield SimpleNamespace(root=root, directory=directory, env=environment,
                              python=platform/'bin/python', runtimes=runtimes)
    finally:
        config.reset()
        remove_instance(root)


def run(platform, code, *args, extra_env=None, label='control'):
    result = subprocess.run([str(platform.python),'-I','-B','-c',GUARD + code,str(ROOT),*map(str,args)],
        env={**platform.env, **(extra_env or {})}, cwd=platform.directory,
        capture_output=True, text=True, errors='replace', timeout=180)
    (platform.directory / (label + '.log')).write_text(result.stdout + result.stderr)
    assert result.returncode == 0, result.stdout + result.stderr
    return result
