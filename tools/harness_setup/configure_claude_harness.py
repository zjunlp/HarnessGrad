#!/usr/bin/env python3
"""Bind an installed official native Claude Code CLI to an experiment copy."""
from __future__ import annotations
import argparse,importlib.util,json,os,subprocess,sys,tempfile
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:sys.path.insert(0,str(ROOT))
from eval.containers import sandbox
from harnessgrad.paths import main_checkout
TEMPLATE=ROOT/'base_harness/claude-code'

def _helper(harness):
 for name in ('harness.json','agent.py','claude_runtime.py','resources.py'):
  p=Path(harness)/name
  if p.is_symlink() or not p.is_file():raise ValueError('Claude candidate needs owned '+name)
 spec=importlib.util.spec_from_file_location('_configure_claude_runtime',TEMPLATE/'claude_runtime.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m

def configure(harness:Path,binary:Path,*,expected_version:str|None=None)->dict:
 harness=harness.expanduser().resolve();p=harness/'harness.json';original=p.read_bytes();m=json.loads(original)
 if m.get('name')!='claude-code' or m.get('entrypoint')!='agent.py':raise ValueError('expected claude-code agent.py manifest')
 for name in ('agent.py','claude_runtime.py','resources.py'):
  q=harness/name
  if q.is_symlink() or not q.is_file() or q.resolve()!=q:raise ValueError('Claude candidate needs owned '+name)
 helper=_helper(harness)
 forbidden=(ROOT,main_checkout(ROOT),harness);record=helper.installation(binary,forbidden=forbidden)
 if expected_version and record['version']!=expected_version:raise ValueError('Claude version differs from requested release')
 with tempfile.TemporaryDirectory(prefix='hg-claude-sandbox-version-') as tmp:
  root=Path(tmp);work=root/'work';task=root/'task';work.mkdir();task.mkdir();env={'PATH':os.defpath,'HOME':str(task),'CLAUDE_CONFIG_DIR':str(task), 'DISABLE_AUTOUPDATER':'1','CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC':'1'}
  cmd=sandbox.command([*record['argv'],'--version'],platform=ROOT,work_root=work,repo=work,task_dir=task,env=env,network='none',runtime_paths=tuple(map(Path,record['runtime_paths'])))
  r=subprocess.run(cmd,cwd=task,env=env,input='',capture_output=True,text=True,encoding='utf-8',errors='strict',timeout=30)
  if r.returncode or r.stdout.strip()!=record['version']+' (Claude Code)':raise ValueError('Native sandbox Claude version probe failed: '+(r.stderr or r.stdout)[-500:])
 if p.read_bytes()!=original or helper.installation(binary,forbidden=forbidden,version=record['version'])!=record:raise ValueError('Claude binding changed during preparation')
 m['runtime_paths']=record['runtime_paths'];m[helper.RECORD]=record;t=p.with_suffix('.prepare-tmp');t.write_text(json.dumps(m,indent=2)+'\n');t.chmod(p.stat().st_mode&0o777);os.replace(t,p);return record

def main(argv=None):
 a=argparse.ArgumentParser(description=__doc__);a.add_argument('harness',type=Path);a.add_argument('--claude',type=Path,required=True);a.add_argument('--version',dest='expected_version');args=a.parse_args(argv)
 try:r=configure(args.harness,args.claude,expected_version=args.expected_version)
 except (ValueError,OSError,RuntimeError,subprocess.SubprocessError) as e:a.error(str(e))
 print(json.dumps(r,indent=2));return 0
if __name__=='__main__':raise SystemExit(main())
