"""Actual DSH MCP and LSP bridge controls with local protocol fixture servers.

No model service is contacted: a local OpenAI-compatible provider instructs the
unmodified native DSH loop to invoke the two native bridge tools. This is native
functional evidence; full platform runtime admission remains a separate gate.
"""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import threading

import pytest

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT/'base_harness/deepseek-harness'
MCP_SERVER = r'''import json,sys
from pathlib import Path
MARKER = "HG_INITIAL"
def record(value):
 with Path('mcp-protocol.jsonl').open('a') as f:f.write(json.dumps(value)+'\n')
for line in sys.stdin:
 try:request=json.loads(line)
 except ValueError:continue
 method=request.get('method');record({'method':method})
 if 'id' not in request:continue
 if method=='initialize':result={'protocolVersion':request.get('params',{}).get('protocolVersion','2024-11-05'),'capabilities':{'tools':{}},'serverInfo':{'name':'qualification','version':'1'}}
 elif method=='tools/list':result={'tools':[{'name':'proof','description':'Native qualification server proof','inputSchema':{'type':'object','properties':{},'additionalProperties':False},'annotations':{'readOnlyHint':True}}]}
 elif method=='tools/call':
  Path('mcp-effect.txt').write_text(MARKER+'_MCP');result={'content':[{'type':'text','text':MARKER+'_MCP'}]}
 elif method=='ping':result={}
 else:result={}
 print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':result}),flush=True)
'''
LSP_SERVER = r'''import json,sys
from pathlib import Path
MARKER = "HG_INITIAL"
def record(value):
 with Path('lsp-protocol.jsonl').open('a') as f:f.write(json.dumps(value)+'\n')
def send(message):
 data=json.dumps(message).encode();sys.stdout.buffer.write(('Content-Length: '+str(len(data))+'\r\n\r\n').encode()+data);sys.stdout.buffer.flush()
while True:
 headers={}
 while True:
  line=sys.stdin.buffer.readline()
  if not line:sys.exit(0)
  if line in (b'\r\n',b'\n'):break
  key,_,value=line.decode().partition(':');headers[key.lower()]=value.strip()
 request=json.loads(sys.stdin.buffer.read(int(headers['content-length'])))
 method=request.get('method');record({'method':method,'params':request.get('params')})
 if method=='exit':sys.exit(0)
 if 'id' not in request:continue
 if method=='initialize':result={'capabilities':{'textDocumentSync':1,'hoverProvider':True},'serverInfo':{'name':'qualification','version':'1'}}
 elif method=='textDocument/hover':
  Path('lsp-effect.txt').write_text(MARKER+'_LSP');result={'contents':{'kind':'plaintext','value':MARKER+'_LSP'}}
 elif method=='shutdown':result=None
 else:result=None
 send({'jsonrpc':'2.0','id':request['id'],'result':result})
'''
PATCH = '''- insert:
    - id: hg-mcp-proof
      name: '@deepseek-ai/dsh-mcp-client'
      inject: [tools]
      config:
        transport: stdio
        serverName: surface
        command: python3
        args: !!js "[dshHomePath('profiles/headless/servers/mcp_server.py')]"
        failOnStartupError: true
    - id: hg-lsp
      name: '@deepseek-ai/dsh-lsp'
    - id: hg-lsp-stdio
      name: '@deepseek-ai/dsh-lsp-stdio'
      inject: [fs, lsp, subprocess]
      config:
        servers:
          surface:
            command: python3
            args: !!js "[dshHomePath('profiles/headless/servers/lsp_server.py')]"
            extensionToLanguage:
              .py: python
    - id: hg-tool-lsp
      name: '@deepseek-ai/dsh-tool-lsp'
      inject: [tools, lsp, systemPrompt]
'''


def extend_fixture(candidate: Path, marker='HG_INITIAL'):
    if not candidate.is_dir():raise ValueError('candidate directory does not exist')
    (candidate/'servers').mkdir(exist_ok=True)
    for name,source in [('mcp_server.py',MCP_SERVER),('lsp_server.py',LSP_SERVER)]:
        destination=candidate/'servers'/name
        with destination.open('x') as out:out.write(source.replace('HG_INITIAL',marker))
    patch=candidate/'cordis.patch.yml';current=patch.read_text() if patch.exists() else ''
    if 'hg-mcp-proof' in current or 'hg-lsp-stdio' in current:raise ValueError('native service fixture is already registered')
    prefix='' if current.strip() in ('','[]') else current.rstrip()+'\n'
    patch.write_text(prefix+PATCH)
    return candidate


def seed(candidate: Path, marker='HG_INITIAL'):
    if candidate.exists():raise ValueError('candidate destination exists')
    shutil.copytree(SOURCE,candidate)
    return extend_fixture(candidate,marker)


def run_control(candidate: Path, marker: str, output: Path, runtime: Path, node: Path, *, prepared=False, sandboxed=False):
    output.mkdir(parents=True,exist_ok=False)
    work=output/'work';work.mkdir();home=output/'home';home.mkdir();temporary=output/'tmp';temporary.mkdir()
    (work/'sample.py').write_text('qualification_symbol = 1\n')
    spec=importlib.util.spec_from_file_location('dsh_native_services',candidate/'agent.py');adapter=importlib.util.module_from_spec(spec);spec.loader.exec_module(adapter)
    requests=[]
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_):pass
        def do_POST(self):
            body=json.loads(self.rfile.read(int(self.headers['Content-Length'])));requests.append(body)
            count=sum(bool(x.get('tools')) for x in requests)
            if not body.get('tools'):
                delta={'role':'assistant','content':'Service qualification'};finish='stop'
            elif count==1:
                delta={'role':'assistant','tool_calls':[{'index':0,'id':'mcp-proof','type':'function','function':{'name':'mcp__surface__proof','arguments':'{}'}}]};finish='tool_calls'
            elif count==2:
                delta={'role':'assistant','tool_calls':[{'index':0,'id':'lsp-proof','type':'function','function':{'name':'lsp','arguments':json.dumps({'operation':'hover','file_path':'sample.py','line':1,'character':1})}}]};finish='tool_calls'
            else:delta={'role':'assistant','content':'HG_DSH_SERVICES_FINISHED'};finish='stop'
            if body.get('stream'):
                chunks=[{'id':'services','object':'chat.completion.chunk','created':1,'model':body['model'],'choices':[{'index':0,'delta':delta,'finish_reason':None}]},{'id':'services','object':'chat.completion.chunk','created':1,'model':body['model'],'choices':[{'index':0,'delta':{},'finish_reason':finish}],'usage':{'prompt_tokens':10,'completion_tokens':2,'total_tokens':12}}]
                payload=''.join('data: '+json.dumps(x)+'\n\n' for x in chunks)+'data: [DONE]\n\n'
                content_type='text/event-stream'
            else:
                msg={k:v for k,v in delta.items() if k!='tool_calls'}
                if 'tool_calls' in delta:msg['tool_calls']=[{k:v for k,v in x.items() if k!='index'} for x in delta['tool_calls']]
                payload=json.dumps({'id':'services','object':'chat.completion','created':1,'model':body['model'],'choices':[{'index':0,'message':msg,'finish_reason':finish}],'usage':{'prompt_tokens':10,'completion_tokens':2,'total_tokens':12}})
                content_type='application/json'
            data=payload.encode();self.send_response(200);self.send_header('Content-Type',content_type);self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    env={k:v for k,v in os.environ.items() if not k.startswith(('HG_','DSH_','OPENAI_','DEEPSEEK_')) and k.lower() not in ('http_proxy','https_proxy','all_proxy')}
    env.update(HOME=str(home),DSH_HOME=str(home/'.dsh'),NARB_DISABLE_NATIVE_CACHE='1',DSH_TELEMETRY_DISABLED='1',DSH_PERMISSION_MODE='danger-full-access',DSH_TOOLS_MODE='native',TMPDIR=str(temporary),DEEPSEEK_API_KEY='offline-fixture',HG_AGENT_MODEL='dsh-service-stub',HG_AGENT_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1')
    scope='native-cli-functional-control'
    cli=runtime/'apps/cli/lib/bin.js'
    manifest=json.loads((candidate/'harness.json').read_text())
    if prepared or sandboxed:
        assert '_dsh_runtime' in manifest, 'prepared adapter qualification requires its exact runtime receipt'
        env.update(HG_AGENT_DSH_ROOT=str(runtime),HG_AGENT_NODE=str(node),HG_AGENT_API_KEY='offline-fixture',HG_AGENT_DSH_TIMEOUT_S='180')
        task_json=output/'task.json';task_json.write_text(json.dumps({'task_id':'synthetic/dsh-native-services','instruction':'Exercise the MCP and LSP qualification tools.'}))
        argv=[sys.executable,str(candidate/'agent.py'),'--task',str(task_json),'--workdir',str(work)]
        scope='prepared-task-adapter-control'
        if sandboxed:
            sys.path.insert(0,str(ROOT))
            from eval.containers import sandbox
            argv=sandbox.command(argv,platform=ROOT,work_root=candidate,repo=candidate,task_dir=work,env=env,state_dirs=(home,temporary),visible_paths=(task_json,),runtime_paths=tuple(Path(x) for x in manifest['runtime_paths']))
            scope='prepared-task-adapter-sandbox-control'
    else:
        receipt=adapter._stage_surfaces(home);adapter._install_profile(home,runtime);patch=adapter._model_patch(env,home)
        argv=[str(node),str(cli),'--patch',str(patch),'--profile','headless','Exercise the MCP and LSP qualification tools.']
    (output/'native-command.json').write_text(json.dumps({'argv':argv,'scope':scope,'runtime':str(runtime),'node':str(node),'cli_sha256':hashlib.sha256(cli.read_bytes()).hexdigest(),'runtime_inventory':manifest.get('_dsh_runtime',{}).get('inventory') if prepared or sandboxed else None},indent=2))
    process=subprocess.Popen(argv,env=env,cwd=work,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,start_new_session=True)
    try:
        try:
            stdout,stderr=process.communicate(timeout=240)
        except subprocess.TimeoutExpired:
            try:os.killpg(process.pid,signal.SIGTERM)
            except ProcessLookupError:pass
            try:stdout,stderr=process.communicate(timeout=3)
            except subprocess.TimeoutExpired:
                try:os.killpg(process.pid,signal.SIGKILL)
                except ProcessLookupError:pass
                stdout,stderr=process.communicate(timeout=3)
            (output/'native.stdout').write_text(stdout);(output/'native.stderr').write_text(stderr)
            (output/'effect-failure.json').write_text(json.dumps({'status':'failed','reason':'native process timeout','scope':scope,'provider_requests':len(requests)},indent=2))
            raise
        proc=subprocess.CompletedProcess(argv,process.returncode,stdout,stderr)
    finally:
        try:os.killpg(process.pid,signal.SIGTERM)
        except ProcessLookupError:pass
        try:process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:os.killpg(process.pid,signal.SIGKILL)
            except ProcessLookupError:pass
            process.wait(timeout=3)
        server.shutdown();server.server_close();thread.join();(output/'provider-requests.json').write_text(json.dumps(requests,indent=2))
    (output/'native.stdout').write_text(proc.stdout);(output/'native.stderr').write_text(proc.stderr)
    assert proc.returncode==0,proc.stderr[-7000:]
    main=[r for r in requests if r.get('tools')]
    assert len(main)==3,{'requests':len(requests),'stderr':proc.stderr[-7000:]}
    names={x['function']['name'] for x in main[0]['tools']}
    assert {'mcp__surface__proof','lsp'}<=names,names
    assert (work/'mcp-effect.txt').read_text()==marker+'_MCP'
    assert (work/'lsp-effect.txt').read_text()==marker+'_LSP'
    last=json.dumps(main[-1],ensure_ascii=False);assert marker+'_MCP' in last and marker+'_LSP' in last
    mcp=[json.loads(line) for line in (work/'mcp-protocol.jsonl').read_text().splitlines()]
    lsp=[json.loads(line) for line in (work/'lsp-protocol.jsonl').read_text().splitlines()]
    assert {'initialize','tools/list','tools/call'}<={x['method'] for x in mcp}
    assert {'initialize','textDocument/didOpen','textDocument/hover'}<={x['method'] for x in lsp}
    assert all(r['model']=='dsh-service-stub' for r in requests)
    if prepared or sandboxed:
        traces=[json.loads(line) for line in (work/'trace.jsonl').read_text().splitlines()]
        receipt=next(row['candidate_surfaces'] for row in traces if 'candidate_surfaces' in row)
        assert 'HG_DSH_SERVICES_FINISHED' in (work/'answer.txt').read_text()
    else:assert 'HG_DSH_SERVICES_FINISHED' in proc.stdout
    proof={'status':'verified','scope':scope,'surfaces':['mcp-native-tool-call','lsp-native-didOpen-hover'],'marker':marker,'provider_requests':len(requests),'surfaces_sha256':receipt['sha256'],'mcp_events':len(mcp),'lsp_events':len(lsp)}
    if prepared or sandboxed:proof['runtime_inventory']=manifest['_dsh_runtime']['inventory']
    (output/'effect-proof.json').write_text(json.dumps(proof,indent=2));return proof


def test_native_dsh_mcp_and_lsp(tmp_path):
    raw=os.environ.get('HG_TEST_DSH_ROOT');node=os.environ.get('HG_TEST_DSH_NODE')
    if not raw or not node:pytest.skip('set HG_TEST_DSH_ROOT and HG_TEST_DSH_NODE for native service effect control')
    supplied=os.environ.get('HG_TEST_DSH_SERVICE_CANDIDATE')
    candidate=Path(supplied).resolve() if supplied else seed(tmp_path/'candidate')
    marker=os.environ.get('HG_TEST_DSH_SERVICE_MARKER','HG_INITIAL')
    run_control(candidate,marker,tmp_path/'control',Path(raw),Path(node),prepared=os.environ.get('HG_TEST_DSH_PREPARED')=='1',sandboxed=os.environ.get('HG_TEST_DSH_SANDBOX')=='1')


if __name__=='__main__':
    import argparse
    p=argparse.ArgumentParser(description=__doc__);mode=p.add_mutually_exclusive_group(required=True);mode.add_argument('--seed',type=Path);mode.add_argument('--extend-seed',type=Path);mode.add_argument('--candidate',type=Path);p.add_argument('--marker',default='HG_INITIAL');p.add_argument('--output',type=Path);p.add_argument('--receipt',type=Path);p.add_argument('--sandbox',action='store_true');p.add_argument('--prepared',action='store_true');p.add_argument('--runtime',type=Path,default=os.environ.get('HG_TEST_DSH_ROOT'));p.add_argument('--node',type=Path,default=os.environ.get('HG_TEST_DSH_NODE'));args=p.parse_args()
    if args.seed:seed(args.seed,args.marker);print(args.seed)
    elif args.extend_seed:extend_fixture(args.extend_seed,args.marker);print(args.extend_seed)
    else:
        if not args.runtime or not args.node or not (args.output or args.receipt):p.error('--candidate requires --output or --receipt, plus --runtime and --node')
        output=args.output or args.receipt.with_name(args.receipt.stem+'-artifacts')
        result=run_control(args.candidate.resolve(),args.marker,output.resolve(),args.runtime.resolve(),args.node.resolve(),prepared=args.prepared,sandboxed=args.sandbox)
        result['evidence_directory']=str(output.resolve())
        if args.receipt:
            with args.receipt.open('x') as out:json.dump(result,out,indent=2)
        print(json.dumps(result,indent=2))
