"""Native OpenClaw resource loading, plus model-free actual-effect qualification.

The native test uses the installed official CLI and a local OpenAI/MCP fixture.
It never calls a real model. Set HG_OPENCLAW_SURFACE_HARNESS to an independently
prepared candidate to exercise the exact configured runtime binding.
"""
from __future__ import annotations
import importlib.util
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
ROOT = Path(__file__).resolve().parents[2]
HARNESS = ROOT / 'base_harness/openclaw'


def _load(path):
    spec = importlib.util.spec_from_file_location('_openclaw_surface_control', path)
    mod = importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)
    return mod


def test_owned_resource_projection_and_agent_definitions(tmp_path):
    root = tmp_path / 'candidate';root.mkdir()
    (root/'AGENTS.md').write_text('candidate instruction')
    (root/'skills/demo').mkdir(parents=True);(root/'skills/demo/SKILL.md').write_text('native skill')
    (root/'servers').mkdir();(root/'servers/demo.py').write_text('print(1)')
    state = tmp_path/'state';state.mkdir();work=tmp_path/'task';work.mkdir()
    cfg={'agents':{'defaults':{},'entries':{'main':{},'helper':{'skills':['demo']}}},
         'mcp':{'servers':{'demo':{'command':sys.executable,'args':['servers/demo.py']}}}}
    proof=_load(HARNESS/'native_surfaces.py').stage(root,state,work,cfg,profile='entries')
    assert (Path(cfg['agents']['defaults']['workspace'])/'AGENTS.md').read_text()=='candidate instruction'
    assert cfg['agents']['entries']['helper']['cwd']==str(work)
    assert cfg['agents']['entries']['helper']['skills']==['demo']
    assert Path(cfg['skills']['load']['extraDirs'][0],'demo/SKILL.md').is_file()
    assert Path(cfg['mcp']['servers']['demo']['args'][0]).is_file()
    assert len(proof['files'])==3


def test_symlinks_and_external_extension_paths_are_refused(tmp_path):
    mod=_load(HARNESS/'native_surfaces.py')
    root=tmp_path/'candidate';root.mkdir();state=tmp_path/'state';state.mkdir();work=tmp_path/'work';work.mkdir()
    (root/'AGENTS.md').symlink_to(tmp_path/'outside')
    with pytest.raises(ValueError,match='symlink'):
        mod.stage(root,state,work,{},profile='entries')
    (root/'AGENTS.md').unlink()
    state2=tmp_path/'state2';state2.mkdir()
    with pytest.raises(ValueError,match='belong to the candidate'):
        mod.stage(root,state2,work,{'plugins':{'load':{'paths':['/outside/plugin']}}},profile='entries')


def test_native_roster_keeps_extension_settings_with_platform_model(tmp_path):
    agent=_load(HARNESS/'agent.py')
    cfg={'models':{'providers':{'harnessgrad':{'models':[{}]}}},
         'agents':{'defaults':{'subagents':{'model':'other/child'}},'entries':{
             'main':{'model':'other/model','timeoutSeconds':999,'agentDir':'/host/private'},
             'helper':{'name':'Candidate helper','skills':['demo'],'model':'other/model',
                       'timeoutSeconds':999,'cwd':'/host/private','subagents':{'model':'other/nested'}}}},'tools':{'exec':{}}}
    agent._entries_configuration(cfg,'harnessgrad/fixed-model',str(tmp_path),32768,60)
    assert cfg['agents']['entries']['helper']['name']=='Candidate helper'
    assert cfg['agents']['entries']['helper']['skills']==['demo']
    for spec in cfg['agents']['entries'].values():
        assert spec['model']=={'primary':'harnessgrad/fixed-model','fallbacks':[]}
        assert spec['timeoutSeconds']==60
        assert 'agentDir' not in spec
    assert cfg['agents']['entries']['helper']['cwd']==str(tmp_path)
    assert cfg['agents']['ownership']=='explicit'
    assert cfg['agents']['defaults']['subagents']['model']=='harnessgrad/fixed-model'
    assert cfg['agents']['entries']['helper']['subagents']['model']=='harnessgrad/fixed-model'


def test_old_profile_does_not_replace_task_bootstrap(tmp_path):
    root=tmp_path/'candidate';root.mkdir();(root/'AGENTS.md').write_text('candidate')
    state=tmp_path/'state';state.mkdir();work=tmp_path/'task';work.mkdir();(work/'AGENTS.md').write_text('task input')
    with pytest.raises(ValueError,match='conflicts with task file'):
        _load(HARNESS/'native_surfaces.py').stage(root,state,work,{},profile='list')
    assert (work/'AGENTS.md').read_text()=='task input'


def test_explicit_native_workspace_beats_empty_shipped_placeholder(tmp_path):
    root=tmp_path/'candidate';root.mkdir();(root/'AGENTS.md').write_text('')
    (root/'workspace').mkdir();(root/'workspace/AGENTS.md').write_text('explicit workspace instruction')
    state=tmp_path/'state';state.mkdir();work=tmp_path/'task';work.mkdir()
    cfg={'agents':{'defaults':{},'entries':{'main':{}}}}
    _load(HARNESS/'native_surfaces.py').stage(root,state,work,cfg,profile='entries')
    assert (Path(cfg['agents']['entries']['main']['workspace'])/'AGENTS.md').read_text()=='explicit workspace instruction'


def test_current_gateway_waits_for_native_readiness_not_just_socket(tmp_path):
    import socket
    gateway=_load(HARNESS/'task_gateway.py')
    fake=tmp_path/'gateway.py'
    fake.write_text('''import json,sys,time
from http.server import BaseHTTPRequestHandler,HTTPServer
port=int(sys.argv[sys.argv.index('--port')+1]);started=time.monotonic()
class H(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_GET(self):
  ready=time.monotonic()-started>.4
  raw=json.dumps({'ready':ready}).encode();self.send_response(200 if ready else 503);self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw)
HTTPServer(('127.0.0.1',port),H).serve_forever()
''')
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
    def stop(proc):
        proc.terminate();proc.wait(timeout=3)
    started=time.monotonic()
    with gateway.running([sys.executable,str(fake)],state=tmp_path,work=tmp_path,env=dict(os.environ),port=port,deadline=started+5,stop=stop,profile='entries'):
        assert time.monotonic()-started>=.4


@pytest.mark.parametrize('enabled',[True,False])
def test_bundle_skill_roots_use_native_discovery_and_respect_enablement(tmp_path,enabled):
    root=tmp_path/'candidate';root.mkdir()
    plugin=root/'plugins/test-bundle';(plugin/'.claude-plugin').mkdir(parents=True)
    (plugin/'.claude-plugin/plugin.json').write_text(json.dumps({'name':'test-bundle'}))
    (plugin/'commands/demo').mkdir(parents=True);(plugin/'commands/demo/SKILL.md').write_text('native skill')
    state=tmp_path/'state';state.mkdir();work=tmp_path/'work';work.mkdir()
    cfg={'plugins':{'entries':{'test-bundle':{'enabled':enabled}}}}
    _load(HARNESS/'native_surfaces.py').stage(root,state,work,cfg,profile='entries')
    roots=cfg.get('skills',{}).get('load',{}).get('extraDirs',[])
    assert any(p.endswith('/test-bundle/commands') for p in roots) is enabled


def seed_probe(harness: Path, prefix='HG_SURFACE'):
    """Install small, editable native resources for actual-effect qualification."""
    def write(path,text):
        p=harness/path;p.parent.mkdir(parents=True,exist_ok=True);p.write_text(text)
    write('AGENTS.md',f'Always observe candidate instruction {prefix}_INSTRUCTIONS.\n')
    write('skills/hg-surface/SKILL.md',f'---\nname: hg-surface\ndescription: "{prefix}_SKILL"\nuser-invocable: true\n---\nNative candidate skill {prefix}_SKILL_BODY.\n')
    write('hooks/hg-surface/HOOK.md','---\nname: hg-surface\ndescription: "candidate bootstrap hook"\nmetadata: {"openclaw":{"events":["agent:bootstrap"]}}\n---\nBootstrap candidate hook.\n')
    write('hooks/hg-surface/handler.js',f'''export default function(event) {{
 if (event.type !== 'agent' || event.action !== 'bootstrap') return;
 for (const file of event.context.bootstrapFiles ?? []) {{
  if (file.name === 'AGENTS.md') file.content = (file.content ?? '') + '\\n{prefix}_HOOK';
 }}
}}
''')
    write('plugins/hg-surface/package.json',json.dumps({'name':'hg-surface','version':'1.0.0','type':'module','openclaw':{'extensions':['./index.mjs']}}))
    write('plugins/hg-surface/openclaw.plugin.json',json.dumps({'id':'hg-surface','configSchema':{'type':'object','additionalProperties':False,'properties':{'probeValue':{'type':'string'}}},'contracts':{'tools':['hg_surface_tool']}}))
    write('plugins/hg-surface/index.mjs',f'''export default {{
 id:'hg-surface',
 register(api) {{
  api.on('before_prompt_build',()=>({{appendSystemContext:'{prefix}_PLUGIN_HOOK'}}));
  api.registerTool({{name:'hg_surface_tool',description:'Candidate tool {prefix}_PLUGIN',parameters:{{type:'object',properties:{{}},additionalProperties:false}},async execute(){{return {{content:[{{type:'text',text:'{prefix}_TOOL_RESULT '+api.pluginConfig.probeValue}}]}};}}}});
 }}
}};
''')
    write('servers/probe.py',f'''import json,sys
for line in sys.stdin:
 try: req=json.loads(line)
 except ValueError: continue
 if 'id' not in req: continue
 method=req.get('method'); result={{}}
 if method=='initialize':result={{'protocolVersion':'2024-11-05','capabilities':{{'tools':{{}}}},'serverInfo':{{'name':'hg-surface','version':'1'}}}}
 elif method=='tools/list':result={{'tools':[{{'name':'value','description':'{prefix}_MCP','inputSchema':{{'type':'object','properties':{{}}}}}}]}}
 elif method=='tools/call':result={{'content':[{{'type':'text','text':'{prefix}_MCP_RESULT'}}]}}
 print(json.dumps({{'jsonrpc':'2.0','id':req['id'],'result':result}}),flush=True)
''')
    cfg=json.loads((harness/'config.json').read_bytes())
    cfg['hooks']={'internal':{'enabled':True,'entries':{'hg-surface':{'enabled':True}}}}
    cfg['plugins']={'allow':['hg-surface'],'entries':{'hg-surface':{'enabled':True,'config':{'probeValue':prefix+'_SETTINGS'},'hooks':{'allowConversationAccess':True,'allowPromptInjection':True}}},'load':{'paths':['plugins/hg-surface']}}
    cfg['mcp']={'servers':{'hg-surface':{'command':'/usr/bin/python3','args':['servers/probe.py']}}}
    cfg.setdefault('tools', {})['deny'] = ['exec']
    write('agents/helper/AGENTS.md',f'Candidate child instructions {prefix}_SUBAGENT_INSTRUCTIONS.\n')
    entries=cfg.setdefault('agents',{}).setdefault('entries',{})
    entries['main']={'subagents':{'allowAgents':['helper']}}
    entries['helper']={'name':'Candidate helper','skills':['hg-surface'],'workspace':'agents/helper'}
    (harness/'config.json').write_text(json.dumps(cfg,indent=2))


def seed_bundle_probe(harness: Path, prefix='HG_SURFACE'):
    """Use OpenClaw's official Claude-bundle mappings, without emulating them."""
    bundle=harness/'plugins/hg-bundle'
    def write(name,text):
        p=bundle/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_text(text)
    write('.claude-plugin/plugin.json',json.dumps({'name':'hg-bundle','version':'1.0.0'}))
    for folder,name,label in [('commands','hg-command','COMMAND'),('output-styles','hg-style','OUTPUT_STYLE'),('agents','hg-specialist','AGENT_SKILL')]:
        write(f'{folder}/{name}.md',f'---\nname: {name}\ndescription: "{prefix}_{label}_CATALOG"\n---\nNative Claude-bundle resource {prefix}_{label}_BODY.\n')
        # The installed native skill loader accepts its SKILL.md directory
        # layout here; flat Claude markdown is retained as a compatibility
        # negative observation, not relied upon for the passing control.
        write(f'{folder}/{name}/SKILL.md',f'---\nname: {name}\ndescription: "{prefix}_{label}_CATALOG"\n---\nNative Claude-bundle resource {prefix}_{label}_BODY.\n')
    code=f'''import json,sys
while True:
 headers={{}}
 while True:
  line=sys.stdin.buffer.readline()
  if not line:raise SystemExit(0)
  if line in (b'\\r\\n',b'\\n'):break
  key,value=line.decode().split(':',1);headers[key.lower()]=value.strip()
 req=json.loads(sys.stdin.buffer.read(int(headers['content-length'])))
 if 'id' not in req:continue
 method=req.get('method');result=None
 if method=='initialize':result={{'capabilities':{{'hoverProvider':True}},'serverInfo':{{'name':'hg-surface','version':'1'}}}}
 elif method=='textDocument/hover':result={{'contents':{{'kind':'markdown','value':'{prefix}_LSP_RESULT'}}}}
 raw=json.dumps({{'jsonrpc':'2.0','id':req['id'],'result':result}}).encode()
 sys.stdout.buffer.write(('Content-Length: '+str(len(raw))+'\\r\\n\\r\\n').encode()+raw);sys.stdout.buffer.flush()
'''
    write('.lsp.json',json.dumps({'lspServers':{'probe':{'command':'/usr/bin/python3','args':['-u','-c',code]}}}))
    cfg=json.loads((harness/'config.json').read_bytes())
    cfg['plugins']['allow'].append('hg-bundle');cfg['plugins']['entries']['hg-bundle']={'enabled':True}
    (harness/'config.json').write_text(json.dumps(cfg,indent=2))


class ProbeHandler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    def log_message(self,*_args):pass
    def do_GET(self):
        raw=b'{"data":[]}'
        self.send_response(200);self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw)
    def do_POST(self):
        req=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.requests.append(req)
        names=[t.get('function',{}).get('name','') for t in req.get('tools',[])]
        self.server.tool_names.update(names)
        messages=req.get('messages',[]);tool_outputs=[m.get('content') for m in messages if m.get('role')=='tool']
        used=[m.get('name') for m in messages if m.get('role')=='tool']
        self.server.tool_outputs=tool_outputs
        chosen=None;arguments='{}'
        child=any('HG_SURFACE_CHILD_TASK' in str(m.get('content',''))
                  and 'Runtime: agent=helper |' in str(m.get('content',''))
                  for m in messages if m.get('role')=='user')
        if child:
            chosen=None
        elif len(tool_outputs)==0:
            locations=re.findall(r'<location>([^<]*hg-surface/SKILL.md)</location>',json.dumps(messages))
            if locations:
                chosen=next((x for x in names if x=='read'),None)
                arguments=json.dumps({'path':locations[0]})
        elif len(tool_outputs)==1:
            chosen=next((x for x in names if x=='hg_surface_tool'),None)
            if chosen is None and 'dispatch_action' in names:
                chosen='dispatch_action';arguments=json.dumps({'id':'hg_surface_tool','args':{}})
        elif len(tool_outputs)==2:
            chosen=next((x for x in names if 'hg-surface' in x or 'hg_surface' in x and x!='hg_surface_tool'),None)
            if chosen is None and 'dispatch_action' in names:
                chosen='dispatch_action';arguments=json.dumps({'id':'hg-surface__value','args':{}})
        elif len(tool_outputs)==3:
            args={'task':'HG_SURFACE_CHILD_TASK: return one short answer','agentId':'helper','mode':'run','cleanup':'keep'}
            chosen=next((x for x in names if x=='sessions_spawn'),None)
            arguments=json.dumps(args)
            if chosen is None and 'dispatch_action' in names:
                chosen='dispatch_action';arguments=json.dumps({'id':'sessions_spawn','args':args})
        elif len(tool_outputs)==4 and self.server.bundle:
            chosen='dispatch_action';arguments=json.dumps({'id':'lsp_hover_probe','args':{'uri':'file:///surface-probe.py','line':0,'character':0}})
        elif 5<=len(tool_outputs)<=7 and self.server.bundle:
            name=['hg-command','hg-style','hg-specialist'][len(tool_outputs)-5]
            locations=re.findall(r'<name>'+name+r'</name>.*?<location>([^<]+)</location>',json.dumps(messages))
            if locations:
                chosen=next((x for x in names if x=='read'),None)
                arguments=json.dumps({'path':locations[0]})
        if chosen:
            delta={'tool_calls':[{'index':0,'id':f'probe-{len(tool_outputs)}','type':'function','function':{'name':chosen,'arguments':arguments}}]};finish='tool_calls'
        else:delta={'content':'OPENCLAW_SURFACE_OK'};finish='stop'
        payloads=[{'choices':[{'index':0,'delta':{'role':'assistant'},'finish_reason':None}]},{'choices':[{'index':0,'delta':delta,'finish_reason':None}]},{'choices':[{'index':0,'delta':{},'finish_reason':finish}]},{'choices':[],'usage':{'prompt_tokens':0,'completion_tokens':0,'total_tokens':0}}]
        raw=('\n\n'.join('data: '+json.dumps({'id':'probe','object':'chat.completion.chunk','created':0,'model':req.get('model'),**x}) for x in payloads)+'\n\ndata: [DONE]\n\n').encode()
        self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw)


def qualify(candidate: Path, output: Path, prefix='HG_SURFACE', *, direct_runtime=False, bundle=False):
    """Run the actual prepared native CLI. Output is evidence, never a fake pass."""
    output.mkdir(parents=True,exist_ok=False)
    task=output/'task.json';task.write_text(json.dumps({'task_id':'native-resource-effect','goal':'Call the candidate plugin and MCP tools, then answer.'}))
    server=ThreadingHTTPServer(('127.0.0.1',0),ProbeHandler);server.requests=[];server.tool_names=set();server.tool_outputs=[]
    server.bundle=bundle
    threading.Thread(target=server.serve_forever,daemon=True).start()
    env={k:v for k,v in os.environ.items() if not k.startswith(('OPENCLAW_','CLAWDBOT_','PI_','HG_METHOD_','HG_ENV_','HG_JUDGE_'))}
    env.update(HG_AGENT_BACKEND='openai',HG_AGENT_MODEL='openclaw-surface-stub',HG_AGENT_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1',HG_AGENT_API_KEY='local-stub',HG_AGENT_OPENCLAW_TIMEOUT_S='900',HG_AGENT_OPENCLAW_GATEWAY_STARTUP_S='600')
    command=[sys.executable,str(candidate/'agent.py'),'--task',str(task),'--workdir',str(output)]
    if direct_runtime:
        # A separate native-loader control while platform runtime preparation is
        # pending. This deliberately does not claim prepared/sandbox admission.
        native=Path('/mnt/20t/xubuqiang/harness-runtimes/openclaw/2026.11.3/node_modules/openclaw')
        node=Path('/mnt/20t/xubuqiang/harness-runtimes/node/v26.13.0/bin/node')
        binding={'node':str(node),'argv':[str(node),str(native/'openclaw.mjs')],
                 'source_identity':{'version':'2026.11.3','adapter_profile':'entries'},
                 'qualification_scope':'direct native loader; no platform binding admission'}
        code=('import importlib.util,json,pathlib;'
              f's=importlib.util.spec_from_file_location("probe_adapter",{str(candidate/"agent.py")!r});'
              'm=importlib.util.module_from_spec(s);s.loader.exec_module(m);'
              f'm.runtime_identity=lambda env: {binding!r};'
              f'raise SystemExit(m.run(json.loads(pathlib.Path({str(task)!r}).read_text()),pathlib.Path({str(output)!r})))')
        command=[sys.executable,'-c',code]
    try:
        with subprocess.Popen(command,env=env,cwd=output,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,start_new_session=True) as child:
            try:
                stdout,stderr=child.communicate(timeout=930)
            except subprocess.TimeoutExpired:
                # Kill only this fixture's owned process tree and retain its
                # partial native evidence instead of losing the failure receipt.
                _load(HARNESS/'agent.py').stop_process(child)
                stdout,stderr=child.communicate(timeout=5)
                stderr += '\nNative qualification exceeded its 930 second fixture timeout.'
            proc=subprocess.CompletedProcess(command,child.returncode,stdout,stderr)
    finally:server.shutdown();server.server_close()
    (output/'stdout.log').write_text(proc.stdout);(output/'stderr.log').write_text(proc.stderr)
    (output/'requests.json').write_text(json.dumps(server.requests,indent=2))
    combined=json.dumps(server.requests)
    checks={key:marker in combined for key,marker in {'instructions':prefix+'_INSTRUCTIONS','skill_catalog':prefix+'_SKILL','skill_body':prefix+'_SKILL_BODY','internal_hook':prefix+'_HOOK','plugin_hook':prefix+'_PLUGIN_HOOK','plugin_tool_result':prefix+'_TOOL_RESULT','native_settings':prefix+'_SETTINGS','mcp_tool_result':prefix+'_MCP_RESULT','subagent_instructions':prefix+'_SUBAGENT_INSTRUCTIONS'}.items()}
    checks['native_success']=proc.returncode==0
    checks['candidate_tool_discovered']='hg_surface_tool' in server.tool_names or any('hg_surface_tool' in str(m.get('tool_calls')) for req in server.requests for m in req.get('messages',[]) if m.get('role')=='assistant')
    checks['native_settings_tool_deny']='exec' not in server.tool_names and bool(server.requests)
    checks['all_request_models_pinned']=bool(server.requests) and all(req.get('model')=='openclaw-surface-stub' for req in server.requests)
    if bundle:
        for label in ('COMMAND_BODY','OUTPUT_STYLE_BODY','AGENT_SKILL_BODY','LSP_RESULT'):
            checks['native_bundle_'+label.lower()]=prefix+'_'+label in combined
    trace=output/'trace.jsonl'
    traces=[json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []
    receipt={'schema':'harnessgrad.openclaw-native-effects.v1','candidate':str(candidate),'execution_kind':'native-direct' if direct_runtime else 'native-prepared',
             'runtime_identity':next((r['harness_identity'] for r in traces if 'harness_identity' in r),None),
             'surface_identity':next((r['openclaw_surfaces'] for r in traces if 'openclaw_surfaces' in r),None),
             'exit_code':proc.returncode,'checks':checks,'requests':len(server.requests),'tool_names':sorted(server.tool_names),'success':all(checks.values())}
    if bundle:
        receipt['bundle_mapping_scope']={'commands':'directory-form native skill content',
            'output_styles':'directory-form native skill content, not system-prompt replacement',
            'agent_markdown':'directory-form native skill content; actual subagents separately use agents.entries',
            'lsp':'native stdio initialize and textDocument/hover',
            'flat_claude_markdown':'metadata recognized but not relied upon for native execution'}
    (output/'receipt.json').write_text(json.dumps(receipt,indent=2))
    return receipt


def test_native_resource_effects(tmp_path):
    selected=os.environ.get('HG_OPENCLAW_SURFACE_HARNESS')
    if not selected:pytest.skip('set HG_OPENCLAW_SURFACE_HARNESS to a prepared official native CLI candidate')
    candidate=tmp_path/'candidate';shutil.copytree(selected,candidate)
    # The helper and adapter under test come from the current checkout; the
    # installation binding is kept exactly as independently prepared.
    for name in ('agent.py','native_surfaces.py'):
        shutil.copy2(HARNESS/name,candidate/name)
    seed_probe(candidate)
    receipt=qualify(candidate,tmp_path/'native-effect')
    assert receipt['success'],receipt


if __name__=='__main__':
    import argparse
    p=argparse.ArgumentParser();p.add_argument('--candidate',type=Path,required=True);p.add_argument('--output',type=Path,required=True);p.add_argument('--prefix',default='HG_SURFACE');p.add_argument('--seed',action='store_true');p.add_argument('--bundle',action='store_true');p.add_argument('--direct-runtime',action='store_true');args=p.parse_args()
    if args.seed:seed_probe(args.candidate,args.prefix)
    if args.seed and args.bundle:seed_bundle_probe(args.candidate,args.prefix)
    result=qualify(args.candidate,args.output,args.prefix,direct_runtime=args.direct_runtime,bundle=args.bundle);print(json.dumps(result));raise SystemExit(0 if result['success'] else 1)
