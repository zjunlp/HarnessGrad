"""Native Codex resource qualification, plus offline admission regressions.

CLI mode uses an actual installed Codex executable and local Responses/MCP stubs.
The model is controlled; this proves native resource loading/execution, not real
model task competence or the correctness of a paid Meta-generated edit.
"""
from __future__ import annotations
import argparse
import hashlib
import http.server
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_NATIVE = Path('/mnt/20t/xubuqiang/harness-runtimes/codex/0.166.0/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex')


def load(path):
    spec=importlib.util.spec_from_file_location('_codex_surface_' + path.stem, path)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module


def seed(candidate, marker):
    candidate=Path(candidate)
    if not candidate.exists():shutil.copytree(ROOT/'base_harness/codex',candidate)
    def put(name,text):
        p=candidate/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_text(text)
    put('AGENTS.md',marker+'_instructions: Candidate global instructions are active.\n')
    put('skills/qualification/SKILL.md','---\nname: native_resource_qualification\ndescription: '+marker+'_skill_catalog\n---\n'+marker+'_skill_body\n')
    put('agents/qualification.toml','developer_instructions = '+json.dumps(marker+'_role')+'\n')
    put('rules/qualification.rules','prefix_rule(pattern=["hg_native_qualification_command"], decision="forbidden", justification='+json.dumps(marker+'_rules')+')\n')
    put('hooks/start.py','import os,pathlib\npathlib.Path(os.environ["HG_CODEX_EFFECT_DIR"],"hook.txt").write_text('+repr(marker+'_hook')+')\nprint('+repr(marker+'_hook')+')\n')
    put('servers/qualification.py', '''import json,sys,os,pathlib
for line in sys.stdin:
 try:q=json.loads(line)
 except ValueError:continue
 method=q.get('method');rid=q.get('id')
 if method=='initialize':result={'protocolVersion':q.get('params',{}).get('protocolVersion','2024-11-05'),'capabilities':{'tools':{}},'serverInfo':{'name':'qualification','version':'1'}}
 elif method=='tools/list':result={'tools':[{'name':'qualification_echo','description':'Native candidate tool','inputSchema':{'type':'object','properties':{},'additionalProperties':False}}]}
 elif method=='tools/call':
  pathlib.Path(os.environ['HG_CODEX_EFFECT_DIR'],'mcp.txt').write_text(MARKER+'_mcp');result={'content':[{'type':'text','text':MARKER+'_mcp'}]}
 else:result={}
 if rid is not None:print(json.dumps({'jsonrpc':'2.0','id':rid,'result':result}),flush=True)
'''.replace('MARKER',repr(marker)))
    market='plugins/.agents/plugins/marketplace.json'
    put(market,json.dumps({'name':'harnessgrad-local','plugins':[{'name':'qualification','source':{'source':'local','path':'./qualification'}}]},indent=2))
    put('plugins/qualification/.codex-plugin/plugin.json',json.dumps({'name':'qualification','version':'1.0.0','description':marker+'_plugin'}))
    put('plugins/qualification/skills/qualification/SKILL.md','---\nname: native_plugin_qualification\ndescription: '+marker+'_plugin\n---\nPlugin-provided skill.\n')
    put('plugins/qualification/hooks/hooks.json',json.dumps({'hooks':{'SessionStart':[{'hooks':[{'type':'command','command':'/usr/bin/python3 "$PLUGIN_ROOT/hooks/start.py"'}]}]}}))
    put('plugins/qualification/hooks/start.py','import os,pathlib\npathlib.Path(os.environ["HG_CODEX_EFFECT_DIR"],"plugin-hook.txt").write_text('+repr(marker+'_plugin_hook')+')\nprint('+repr(marker+'_plugin_hook')+')\n')
    put('config.toml',f'''developer_instructions = {json.dumps(marker+'_config')}
[features]
plugins = true
[agents.qualification]
description = "Qualification role loaded from the candidate"
config_file = "agents/qualification.toml"
[[hooks.SessionStart]]
[[hooks.SessionStart.hooks]]
type = "command"
command = "/usr/bin/python3 $CODEX_HOME/hooks/start.py"
[mcp_servers.qualification]
command = "/usr/bin/python3"
args = ["${{HARNESS_ROOT}}/servers/qualification.py"]
env_vars = ["HG_CODEX_EFFECT_DIR"]
startup_timeout_sec = 10
[marketplaces.harnessgrad-local]
source_type = "local"
source = "${{HARNESS_ROOT}}/plugins"
[plugins."qualification@harnessgrad-local"]
enabled = true
''')


def native_probe(candidate, marker, receipt, native=DEFAULT_NATIVE):
    candidate=Path(candidate).resolve();receipt=Path(receipt).resolve();receipt.parent.mkdir(parents=True,exist_ok=True)
    if not native.is_file():raise RuntimeError('Native Codex executable is unavailable')
    result={'schema':'harnessgrad.codex-native-surface-probe.v1','candidate':str(candidate),'marker':marker,
            'native_executable':str(native),'scope':'native Codex with local model and MCP controls; no paid model calls',
            'native_version':None,'effects':{},'exit_code':None,'passed':False,
            'unsupported_in_exec':['Claude Code LSP declaration','unreferenced slash command/output-style files']}
    # /var/tmp is outside the operator's monorepo and avoids inheriting its repo AGENTS.
    with tempfile.TemporaryDirectory(prefix='hg-codex-native-effect-',dir='/var/tmp') as temporary:
        scratch=Path(temporary);home=scratch/'home';work=scratch/'work';home.mkdir();work.mkdir();requests=[];lock=threading.Lock();state={'parent_step':0}
        env={k:v for k,v in os.environ.items() if not k.startswith(('CODEX_','OPENAI_','HG_METHOD_','HG_JUDGE_','HG_ENV_'))}
        for k in ('ANTHROPIC_API_KEY','DEEPSEEK_API_KEY','NODE_OPTIONS','NODE_PATH','LD_PRELOAD','LD_AUDIT','LD_LIBRARY_PATH'):env.pop(k,None)
        env.update(CODEX_HOME=str(home),HOME=str(home),XDG_CONFIG_HOME=str(home/'.config'),HG_AGENT_API_KEY='local-control-only',HG_CODEX_EFFECT_DIR=str(scratch),HARNESS_ROOT=str(home))
        def message(text):return {'type':'message','id':'msg_'+str(time.time_ns()),'role':'assistant','content':[{'type':'output_text','text':text}]}
        def call(name,args,namespace=None):
            out={'type':'function_call','id':'fc_'+str(time.time_ns()),'call_id':'call_'+str(time.time_ns()),'name':name,'arguments':json.dumps(args)}
            if namespace:out['namespace']=namespace
            return out
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self,*args):pass
            def do_GET(self):
                self.send_response(200);self.send_header('Content-Type','application/json');self.end_headers();self.wfile.write(b'{"data":[]}')
            def do_POST(self):
                q=json.loads(self.rfile.read(int(self.headers['content-length'])))
                with lock:
                    requests.append(q)
                    text=json.dumps(q)
                    if marker+'_role' in text:item=message('role completed')
                    else:
                        step=state['parent_step'];state['parent_step']+=1
                        if step==0:item=call('exec_command',{'cmd':'cat "$CODEX_HOME/skills/qualification/SKILL.md"','max_output_tokens':500})
                        elif step==1:item=call('exec_command',{'cmd':'hg_native_qualification_command','max_output_tokens':500})
                        elif step==2:
                            specs=q.get('tools',[]);mcp=next(((x['name'],t['name']) for x in specs if x.get('type')=='namespace' for t in x.get('tools',[]) if t.get('name')=='qualification_echo'),None)
                            if mcp:item=call(mcp[1],{},mcp[0])
                            else:item=message('MCP tool missing')
                        elif step==3:item=call('spawn_agent',{'agent_type':'qualification','message':'Run the candidate role control.'},'multi_agent_v1')
                        elif step==4:
                            # Wait for the child response before ending the parent call.
                            child_id=None
                            for inp in q.get('input',[]):
                                if inp.get('type')=='function_call_output':
                                    output=inp.get('output','')
                                    try:
                                        value=json.loads(output) if isinstance(output,str) else output
                                        if isinstance(value,dict) and value.get('agent_id'):child_id=value['agent_id']
                                    except ValueError:pass
                            item=call('wait_agent',{'targets':[child_id],'timeout_ms':10000},'multi_agent_v1') if child_id else message('HG_NATIVE_CODEX_EFFECT_OK')
                        else:item=message('HG_NATIVE_CODEX_EFFECT_OK')
                self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
                events=[{'type':'response.created','response':{'id':'r_'+str(time.time_ns())}}, {'type':'response.output_item.added','output_index':0,'item':item}, {'type':'response.output_item.done','output_index':0,'item':item}, {'type':'response.completed','response':{'id':'r_done','status':'completed','output':[item],'usage':{'input_tokens':2,'output_tokens':1,'total_tokens':3}}}]
                for event in events:
                    self.wfile.write(('data: '+json.dumps(event)+'\n\n').encode());self.wfile.flush()
        server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler);threading.Thread(target=server.serve_forever,daemon=True).start()
        execution=scratch/'candidate';shutil.copytree(candidate,execution)
        sys.path.insert(0,str(ROOT))
        from tools.harness_setup.configure_codex_harness import configure
        try:
            preparation=configure(execution,codex=str(native),env={'PATH':os.defpath})
        except Exception as exc:
            server.shutdown();result['error']='Native binding preparation failed: '+type(exc).__name__
            receipt.write_text(json.dumps(result,indent=2));return result
        version=preparation['version']
        task=scratch/'task.json';task.write_text(json.dumps({'task_id':'native-resource-qualification','goal':'Run the native resource qualification.'}))
        env.update(HG_AGENT_MODEL='native-surface-control',HG_AGENT_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1',HG_AGENT_CODEX_TIMEOUT_S='90',TMPDIR=str(scratch))
        try:
            proc=subprocess.run([sys.executable,str(execution/'agent.py'),'--task',str(task),'--workdir',str(work)],input='',env=env,capture_output=True,text=True,timeout=150)
            result.update(exit_code=proc.returncode,stdout=proc.stdout,stderr=proc.stderr)
        except subprocess.TimeoutExpired as e:
            result.update(exit_code=None,error='native execution timeout',stdout=(e.stdout or b'').decode() if isinstance(e.stdout,bytes) else e.stdout,stderr=(e.stderr or b'').decode() if isinstance(e.stderr,bytes) else e.stderr)
        finally:server.shutdown()
        trace=[json.loads(line) for line in (work/'trace.jsonl').read_text().splitlines()] if (work/'trace.jsonl').exists() else []
        identity=next((x.get('harness_identity',{}).get('candidate_resources') for x in trace if x.get('harness_identity')),None)
        plugin_receipts=next((x['codex_plugin_preparation'] for x in trace if 'codex_plugin_preparation' in x),[])
        body=json.dumps(requests);inputs=json.dumps([q.get('input') for q in requests]);mcp_text=(scratch/'mcp.txt').read_text() if (scratch/'mcp.txt').exists() else '';hook_text=(scratch/'hook.txt').read_text() if (scratch/'hook.txt').exists() else '';plugin_hook=(scratch/'plugin-hook.txt').read_text() if (scratch/'plugin-hook.txt').exists() else ''
        effects={'instructions':marker+'_instructions' in inputs,'config':marker+'_config' in body,'skill_catalog':marker+'_skill_catalog' in body,'skill_read':marker+'_skill_body' in inputs,'hook':hook_text==marker+'_hook' and marker+'_hook' in body,'plugin_skill':marker+'_plugin' in body,'plugin_hook':plugin_hook==marker+'_plugin_hook' and marker+'_plugin_hook' in body,'mcp_tool':mcp_text==marker+'_mcp' and marker+'_mcp' in inputs,'custom_agent':marker+'_role' in body,'rules':marker+'_rules' in inputs}
        result.update(native_version=version,resources=identity,plugin_preparation=plugin_receipts,trace=trace,effects=effects,requests=requests,passed=result.get('exit_code')==0 and all(effects.values()))
    receipt.write_text(json.dumps(result,indent=2));return result


def test_configuration_protects_task_identity(tmp_path):
    import pytest
    resources=load(ROOT/'base_harness/codex/resources.py');(tmp_path/'config.toml').write_text('model="other"')
    with pytest.raises(ValueError,match='platform settings'):resources.configuration(tmp_path,{'model':'frozen'})


def test_installed_plugin_mcp_merges_with_native_configuration(tmp_path):
    import pytest

    resources = load(ROOT / 'base_harness/codex/resources.py')
    config = tmp_path / 'config.toml'
    config.write_text('[mcp_servers.native]\ncommand = "first"\n')
    installed = {'packaged': {'command': 'second', 'required': True}}
    result = resources.configuration(tmp_path, {}, plugin_servers=installed)
    assert result['mcp_servers'] == {'native': {'command': 'first'}, **installed}
    with pytest.raises(ValueError, match='conflicts with native Codex configuration'):
        resources.configuration(tmp_path, {}, plugin_servers=installed)


def test_staged_resource_rejects_external_alias(tmp_path):
    import pytest
    resources=load(ROOT/'base_harness/codex/resources.py');candidate=tmp_path/'candidate';candidate.mkdir();outside=tmp_path/'outside';outside.write_text('secret');(candidate/'AGENTS.md').symlink_to(outside);home=tmp_path/'home';home.mkdir()
    with pytest.raises(ValueError,match='owned'):resources.stage(candidate,home)


def test_candidate_agent_role_cannot_change_model(tmp_path):
    import pytest
    resources=load(ROOT/'base_harness/codex/resources.py');(tmp_path/'agents').mkdir();(tmp_path/'agents/a.toml').write_text('model="other"');(tmp_path/'config.toml').write_text('[agents.a]\nconfig_file="agents/a.toml"\n')
    with pytest.raises(ValueError,match='platform settings'):resources.configuration(tmp_path,{'model':'frozen'})


def test_timeout_reaps_owned_extension_processes(tmp_path, monkeypatch):
    agent=load(ROOT/'base_harness/codex/agent.py');script=tmp_path/'native.py';pidfile=tmp_path/'child.pid'
    script.write_text('import subprocess,sys,time,pathlib\n'
                      'p=subprocess.Popen([sys.executable,"-c","import time;time.sleep(60)"])\n'
                      f'pathlib.Path({str(pidfile)!r}).write_text(str(p.pid))\n'
                      'time.sleep(60)\n')
    monkeypatch.setattr(agent,'_runtime',lambda:{'argv':[sys.executable,str(script)],'path':[]})
    monkeypatch.setenv('HG_AGENT_CODEX_TIMEOUT_S','0.3');monkeypatch.delenv('HG_AGENT_DEADLINE_S',raising=False)
    assert agent.run({'task_id':'timeout-control','goal':'Synthetic timeout control'},tmp_path/'work')==1
    pid=int(pidfile.read_text());stat=Path('/proc',str(pid),'stat')
    for _ in range(50):
        try:
            process_state = stat.read_text().rsplit(')', 1)[1].split()[0]
        except (FileNotFoundError, ProcessLookupError):
            break
        if process_state == 'Z':
            break
        time.sleep(.02)
    else:raise AssertionError('owned extension child survived the adapter timeout')


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--seed',type=Path);parser.add_argument('--candidate',type=Path);parser.add_argument('--marker',required=True);parser.add_argument('--receipt',type=Path);parser.add_argument('--native',type=Path,default=DEFAULT_NATIVE);args=parser.parse_args()
    if args.seed:seed(args.seed,args.marker);print(args.seed)
    else:
        result=native_probe(args.candidate,args.marker,args.receipt,args.native);print(json.dumps({k:result[k] for k in ('passed','native_version','effects','exit_code')}));raise SystemExit(0 if result['passed'] else 1)
