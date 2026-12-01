"""Run the actual Loop entrypoint against a deterministic local provider."""
from __future__ import annotations
import argparse,hashlib,json,os,subprocess,sys,threading
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
PROMPT_MARKER='HG_LOOP_META_PROMPT_20261201'
CODE_MARKER='HG_LOOP_META_CODE_20261201'
BASE='HG_LOOP_BASE_RESULT'
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*args):pass
 def do_POST(self):
  obj=json.loads(self.rfile.read(int(self.headers['Content-Length'])));self.server.calls.append(obj)
  content=json.dumps({'tool':'bash','command':f'printf %s {BASE} > answer.txt'}) if len(self.server.calls)==1 else json.dumps({'answer':'done'})
  data=json.dumps({'id':'local-fixture','object':'chat.completion','created':0,'model':obj['model'],'choices':[{'index':0,'message':{'role':'assistant','content':content},'finish_reason':'stop'}],'usage':{'prompt_tokens':0,'completion_tokens':0,'total_tokens':0}}).encode()
  self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
def main():
 p=argparse.ArgumentParser();p.add_argument('--candidate',type=Path,required=True);p.add_argument('--phase',choices=['baseline','candidate','relocated'],required=True);p.add_argument('--receipt',type=Path,required=True);a=p.parse_args()
 root=a.receipt.parent;work=root/'task';work.mkdir();task=root/'task.json';task.write_text(json.dumps({'task_id':'synthetic-loop-surface','goal':'Use the shell tool once to write the requested result into answer.txt, then submit.'}))
 server=ThreadingHTTPServer(('127.0.0.1',0),Handler);server.calls=[];threading.Thread(target=server.serve_forever,daemon=True).start()
 env={k:v for k,v in os.environ.items() if not k.startswith(('HG_','OPENAI_','DEEPSEEK_','ANTHROPIC_'))}
 env.update(HG_AGENT_BACKEND='openai',HG_AGENT_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1',HG_AGENT_API_KEY='local-fixture',HG_AGENT_MODEL='surface-loop-local-stub',HG_AGENT_MAX_STEPS='3',HG_AGENT_RETRIES='1',PYTHONDONTWRITEBYTECODE='1')
 try:r=subprocess.run([sys.executable,str(a.candidate/'agent.py'),'--task',str(task),'--workdir',str(work)],cwd=work,env=env,capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=45)
 finally:server.shutdown();server.server_close()
 (root/'loop.stdout').write_text(r.stdout);(root/'loop.stderr').write_text(r.stderr);(root/'requests.json').write_text(json.dumps(server.calls,indent=2));trace=work/'trace.jsonl';answer=(work/'answer.txt').read_text() if (work/'answer.txt').exists() else None
 encoded=json.dumps(server.calls);prompt=bool(server.calls) and PROMPT_MARKER in str(server.calls[0]['messages'][0]['content']);expected=BASE if a.phase=='baseline' else CODE_MARKER
 checks={'native_exit':r.returncode==0,'task_model_calls':len(server.calls)>=2,'prompt':prompt==(a.phase!='baseline'),'code':answer==expected,'trace':trace.is_file() and bool(trace.stat().st_size)}
 surfaces={name:{'status':('absent' if a.phase=='baseline' else 'passed') if checks[name] else 'failed','evidence':[str(root/'requests.json') if name=='prompt' else str(work/'answer.txt'),{'actual_answer':answer,'native_calls':len(server.calls)}]} for name in ('prompt','code')}
 result={'execution_kind':'native','scope':'actual Loop agent.py subprocess and shell with deterministic local provider; no real task model','runtime':{'executable':sys.executable,'executable_sha256':hashlib.sha256(Path(sys.executable).read_bytes()).hexdigest(),'agent_sha256':hashlib.sha256((a.candidate/'agent.py').read_bytes()).hexdigest()},'surfaces':surfaces,'checks':checks,'paid_task_calls':0}
 a.receipt.write_text(json.dumps(result,indent=2));print(json.dumps(checks));return 0 if all(checks.values()) else 1
if __name__=='__main__':raise SystemExit(main())
