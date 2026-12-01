#!/usr/bin/env python3
"""Synthetic native OpenCode resource effects; no remote model or benchmark.

prepare writes a controlled surface candidate. verify executes a real pinned
OpenCode CLI against a local deterministic provider plus local MCP/LSP servers.
"""
from __future__ import annotations
import base64
import argparse, importlib.util, json, os, shutil, subprocess, sys, threading, time, socket, signal, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SURFACES=('instructions','output_style','skill','command','agent','plugin','hook','tool','mcp','lsp','settings','subagent')
ROOT=Path(__file__).resolve().parents[3]

def marker(name,expected):return 'HG_SURFACE_'+name.upper()+'_'+expected

def write_candidate(candidate: Path, expected='BEFORE', profile='1'):
    def put(rel,text):
        p=candidate/rel;p.parent.mkdir(parents=True,exist_ok=True);p.write_text(text)
    m=lambda x:marker(x,expected)
    put('AGENTS.md',m('instructions')+'\n')
    put('.opencode/instructions/output.md',m('output_style')+'\n')
    put('.opencode/skills/hg-probe/SKILL.md','---\nname: hg-probe\ndescription: '+m('skill')+'\n---\n'+m('skill')+'\n')
    put('.opencode/agents/hg-probe.md','---\ndescription: Native custom agent probe\nmode: primary\n---\n'+m('agent')+'\n')
    put('.opencode/agents/hg-child.md','---\ndescription: Native child agent probe\nmode: subagent\n---\n'+m('subagent')+'\n')
    put('.opencode/commands/hg-probe.md','---\ndescription: Native command probe\nagent: hg-probe\n---\n'+m('command')+' $ARGUMENTS\n')
    put('.opencode/plugins/hg-probe.js', '''import fs from 'node:fs/promises';
export const SurfacePlugin = async ({directory}) => ({
  'experimental.chat.system.transform': async (_input, output) => { output.system.push(%s); await fs.writeFile(directory+'/.surface-hook.txt',%s); },
});
'''%(json.dumps(m('plugin')),json.dumps(m('hook'))))
    put('.opencode/tools/hg_probe.js', 'export default {description:'+json.dumps(m('tool'))+',args:{},execute:async()=>'+json.dumps(m('tool'))+'};\n')
    put('.opencode/servers/mcp.py', '''import json,sys
from pathlib import Path
for line in sys.stdin:
 try:q=json.loads(line)
 except ValueError:continue
 with Path('.surface-mcp.jsonl').open('a') as f:f.write(json.dumps(q)+'\\n')
 if 'id' not in q:continue
 method=q.get('method');result={}
 if method=='initialize':result={'protocolVersion':'2024-11-05','capabilities':{'tools':{}},'serverInfo':{'name':'hg-surface','version':'1'}}
 elif method=='tools/list':result={'tools':[{'name':'probe','description':%s,'inputSchema':{'type':'object','properties':{}}}]}
 elif method=='tools/call':result={'content':[{'type':'text','text':%s}]}
 print(json.dumps({'jsonrpc':'2.0','id':q['id'],'result':result}),flush=True)
'''%(json.dumps(m('mcp')),json.dumps(m('mcp'))))
    put('.opencode/servers/lsp.py', '''import json,sys
from pathlib import Path
inp=sys.stdin.buffer;out=sys.stdout.buffer
while True:
 headers={}
 while True:
  ln=inp.readline()
  if not ln:raise SystemExit
  if ln in (b'\\r\\n',b'\\n'):break
  k,v=ln.decode().split(':',1);headers[k.lower()]=v.strip()
 q=json.loads(inp.read(int(headers['content-length'])))
 with Path('.surface-lsp.jsonl').open('a') as f:f.write(json.dumps(q)+'\\n')
 def send(x):
  b=json.dumps(x).encode();out.write(('Content-Length: '+str(len(b))+'\\r\\n\\r\\n').encode()+b);out.flush()
 if 'id' in q:
  result={'capabilities':{'textDocumentSync':1},'serverInfo':{'name':%s,'version':'1'}} if q.get('method')=='initialize' else None
  send({'jsonrpc':'2.0','id':q['id'],'result':result})
 if q.get('method') in ('textDocument/didOpen','textDocument/didChange'):
  send({'jsonrpc':'2.0','method':'textDocument/publishDiagnostics','params':{'uri':q['params']['textDocument']['uri'],'diagnostics':[{'range':{'start':{'line':0,'character':0},'end':{'line':0,'character':1}},'severity':2,'message':%s,'source':'hg-probe'}]}})
'''%(json.dumps(m('lsp')),json.dumps(m('lsp'))))
    config={'instructions':['./instructions/output.md'],'agent':{'build':{'prompt':m('settings')}},
            'mcp':{'hg_surface':{'type':'local','command':[sys.executable,'./servers/mcp.py'],'enabled':True}},
            'lsp':{'hg_surface':{'command':[sys.executable,'./servers/lsp.py'],'extensions':['.hgprobe']}}}
    if profile=='2':
        config.pop('lsp');(candidate/'.opencode/servers/lsp.py').unlink()
        config['agents']={'build':{'system':m('settings')}};config.pop('agent')
        config['mcp']={'servers':config['mcp']}
        config['mcp']['servers']['hg_surface'].pop('enabled')
        put('.opencode/plugins/hg-probe.js', '''import fs from 'node:fs/promises';
export default {id:'hg-surface',setup:async(ctx)=>{
  await ctx.tool.transform(draft=>draft.add({name:'hg_probe',description:%s,input:{type:'object',properties:{},additionalProperties:false},options:{codemode:false},execute:async()=>({content:%s})}));
  await ctx.agent.transform(async draft=>{await fs.writeFile(process.cwd()+'/.surface-hook.txt',%s);for(const a of draft.list()){draft.update(a.id,item=>{item.system=(item.system||'')+'\\n'+%s;});}});
}};
'''%(json.dumps(m('tool')),json.dumps(m('tool')),json.dumps(m('hook')),json.dumps(m('plugin'))))
        (candidate/'.opencode/tools/hg_probe.js').unlink()
    put('opencode.json',json.dumps(config,indent=2)+'\n')

def adapter(candidate):
    spec=importlib.util.spec_from_file_location('opencode_surface_adapter',candidate/'agent.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m

def verify(candidate: Path, native: Path, output: Path, expected='AFTER', profile='1', scope='all'):
    output.mkdir(parents=True,exist_ok=True);m=adapter(candidate);requests=[]
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*a):pass
        def do_GET(self):
            self.send_response(200);self.send_header('content-type','application/json');self.end_headers();self.wfile.write(b'{"data":[]}')
        def do_POST(self):
            q=json.loads(self.rfile.read(int(self.headers['content-length'])));requests.append(q);(output/'provider-requests.partial.json').write_text(json.dumps(requests,indent=2))
            messages=q.get('messages',[]);tools={x.get('function',{}).get('name'):x.get('function',{}) for x in q.get('tools',[])}
            tool_results=[x for x in messages if x.get('role')=='tool'];calls=[]
            # Native task calls are recognizable by their actual offered tools.
            child=any(marker('subagent',expected) in str(x.get('content','')) for x in messages if x.get('role')=='system')
            if tools and not tool_results and not child:
                for name,args in [('skill',{'name':'hg-probe'}),('hg_probe',{}),('hg_surface_probe',{}),('write',{'filePath':str(output/'work-main/probe.hgprobe'),'content':'probe\n'}),('task',{'subagent_type':'hg-child','description':'Native child surface','prompt':'Return HG_NATIVE_CHILD_DONE'}),('subagent',{'agent':'hg-child','description':'Native child surface','prompt':'Return HG_NATIVE_CHILD_DONE'})]:
                    if name in tools:
                        properties=tools[name].get('parameters',{}).get('properties',{})
                        if name=='skill' and 'id' in properties:args={'id':'hg-probe'}
                        if name=='write' and 'path' in properties:args={'path':str(output/'work-main/probe.hgprobe'),'content':'probe\n'}
                        calls.append({'index':len(calls),'id':'call_'+name,'type':'function','function':{'name':name,'arguments':json.dumps(args)}})
            if profile=='2' and tools and not tool_results and not child and 'execute' in tools:
                calls.append({'index':len(calls),'id':'call_search','type':'function','function':{'name':'execute','arguments':json.dumps({'code':'console.log(await search("HG_SURFACE_MCP")); console.log(await search("LSP"));'})}})
            if profile=='2' and tools and tool_results and not child and 'execute' in tools and any(x.get('tool_call_id')=='call_search' for x in tool_results) and not any(x.get('tool_call_id')=='call_mcp' for x in tool_results):
                calls.append({'index':len(calls),'id':'call_mcp','type':'function','function':{'name':'execute','arguments':json.dumps({'code':'console.log(await tools.hg_surface.probe());'})}})
            delta={'role':'assistant','tool_calls':calls} if calls else {'role':'assistant','content':'HG_NATIVE_SURFACE_DONE'}
            payload={'id':'chatcmpl-probe','object':'chat.completion.chunk','created':1,'model':'hg-stub','choices':[{'index':0,'delta':delta,'finish_reason':None}]}
            end={'id':'chatcmpl-probe','object':'chat.completion.chunk','created':1,'model':'hg-stub','choices':[{'index':0,'delta':{},'finish_reason':'tool_calls' if calls else 'stop'}],'usage':{'prompt_tokens':10,'completion_tokens':5,'total_tokens':15,'prompt_tokens_details':{'cached_tokens':0}}}
            self.send_response(200);self.send_header('content-type','text/event-stream');self.end_headers()
            self.wfile.write(('data: '+json.dumps(payload)+'\n\ndata: '+json.dumps(end)+'\n\ndata: [DONE]\n\n').encode());self.wfile.flush()
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler);threading.Thread(target=server.serve_forever,daemon=True).start()
    parent=dict(os.environ);parent.update(HG_AGENT_MODEL='hg-stub',HG_AGENT_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1',HG_AGENT_API_KEY='local-stub-key',HG_AGENT_MAX_STEPS='8',HG_AGENT_MAX_OUTPUT_TOKENS='1024')
    runs=[]
    try:
        for label,extra in [('main',[]),('command',['--command','hg-probe'] if profile=='1' else ['--agent','hg-probe'])]:
            work=output/('work-'+label);work.mkdir(exist_ok=True);env=m.child_environment(parent,output/('state-'+label),profile);resources=m.prepare_surfaces(output/('state-'+label),env,profile);env['OPENCODE_CONFIG_CONTENT']=json.dumps(resources['config']);env['CI']='1';env['PWD']=str(work);env['NO_PROXY']='127.0.0.1,localhost'
            args=[str(native),*(['--standalone'] if profile=='2' else []),'run','--format','json','--auto','--model','harnessgrad/hg-stub',*extra,'/hg-probe' if profile=='2' and label=='command' else 'Synthetic native surface qualification']
            if profile=='2' and label=='command':
                with socket.socket() as available:
                    available.bind(('127.0.0.1',0));port=available.getsockname()[1]
                env['OPENCODE_SERVER_PASSWORD']='local-qualifier-only'
                with (output/'command-server.log').open('w') as log:
                    process=subprocess.Popen([str(native),'serve','--hostname','127.0.0.1','--port',str(port)],cwd=work,env=env,stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
                    base='http://127.0.0.1:'+str(port)
                    def api(path,body=None):
                        data=None if body is None else json.dumps(body).encode()
                        req=urllib.request.Request(base+path,data=data,headers={'content-type':'application/json','Authorization':'Basic '+base64.b64encode(b'opencode:local-qualifier-only').decode()})
                        with urllib.request.urlopen(req,timeout=60) as response:
                            data=response.read();return json.loads(data) if data else None
                    try:
                        for _ in range(100):
                            try:api('/openapi.json');break
                            except Exception:
                                if process.poll() is not None:raise RuntimeError('native server exited')
                                time.sleep(.1)
                        session=api('/api/session',{'location':{'directory':str(work)},'agent':'build','model':{'providerID':'harnessgrad','id':'hg-stub'}})['data']['id']
                        api('/api/session/'+session+'/command',{'name':'hg-probe','text':'Synthetic command surface qualification'})
                        api('/api/experimental/session/'+session+'/wait',{})
                        exported=api('/api/session/'+session+'/message')
                        text=json.dumps(exported,ensure_ascii=False)
                        r=subprocess.CompletedProcess(args,0,text,'')
                    finally:
                        os.killpg(process.pid,signal.SIGTERM);process.wait(timeout=10)
            else:
                r=subprocess.run(args,cwd=work,env=env,capture_output=True,text=True,timeout=120)
            (output/(label+'.stdout.jsonl')).write_text(r.stdout);(output/(label+'.stderr.log')).write_text(r.stderr);runs.append({'label':label,'exit_code':r.returncode,'resources':resources})
        rendered=json.dumps(requests,ensure_ascii=False);(output/'provider-requests.json').write_text(json.dumps(requests,indent=2))
        effects={x:marker(x,expected) in rendered for x in SURFACES}
        effects['subagent']=any(marker('subagent',expected) in str(x.get('content','')) for q in requests for x in q.get('messages',[]) if x.get('role')=='system')
        hook=output/'work-main/.surface-hook.txt';effects['hook']=hook.exists() and marker('hook',expected) in hook.read_text()
        mcp=output/'work-main/.surface-mcp.jsonl';effects['mcp']=effects['mcp'] and mcp.exists() and 'tools/call' in mcp.read_text()
        lsp=output/'work-main/.surface-lsp.jsonl';effects['lsp']=marker('lsp',expected) in (output/'main.stdout.jsonl').read_text() and lsp.exists() and 'textDocument/didOpen' in lsp.read_text()
        if scope=='legacy11':effects.pop('subagent',None)
        if profile=='2':effects.pop('lsp',None)
        receipt={'requested_scope':scope,'unqualified':(['subagent'] if scope=='legacy11' else [])+(['lsp'] if profile=='2' else []),'native':str(native),'native_version':subprocess.check_output([str(native),'--version'],text=True).strip(),'expected':expected,'effects':effects,'runs':runs,'requests':len(requests),'all_requests_use_selected_model':all(q.get('model')=='hg-stub' for q in requests),'paid_model_calls':0,'scope':'real native CLI and deterministic local provider; synthetic task only'}
        (output/'receipt.json').write_text(json.dumps(receipt,indent=2));print(json.dumps({'effects':effects,'runs':[(x['label'],x['exit_code']) for x in runs],'requests':len(requests),'receipt':str(output/'receipt.json')}))
        return 0 if all(effects.values()) and all(x['exit_code']==0 for x in runs) and receipt['all_requests_use_selected_model'] else 1
    finally:server.shutdown();server.server_close()

def main():
    p=argparse.ArgumentParser();p.add_argument('action',choices=['prepare','verify']);p.add_argument('--candidate',type=Path,required=True);p.add_argument('--native',type=Path);p.add_argument('--output',type=Path);p.add_argument('--expected',default='AFTER');p.add_argument('--profile',choices=['1','2'],default='1');p.add_argument('--scope',choices=['all','legacy11'],default='all');a=p.parse_args()
    if a.action=='prepare':write_candidate(a.candidate,a.expected,a.profile);return 0
    return verify(a.candidate,a.native,a.output,a.expected,a.profile,a.scope)
if __name__=='__main__':raise SystemExit(main())
