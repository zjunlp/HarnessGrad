"""Actual official Claude CLI surface controls using local Anthropic/MCP/LSP stubs."""
from __future__ import annotations
import argparse,http.server,json,os,shutil,subprocess,sys,tempfile,threading,time
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2];DEFAULT_NATIVE=Path('/home/xubuqiang/.nvm/versions/node/v22.16.0/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe')

def seed(candidate,marker):
 candidate=Path(candidate)
 plugin_name='harnessgrad-'+marker.lower().replace('_','-')
 if not candidate.exists():shutil.copytree(ROOT/'base_harness/claude-code',candidate)
 def put(name,text):
  p=candidate/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_text(text)
 put('CLAUDE.md',marker+'_instructions: candidate instructions.\n')
 put('.claude-plugin/plugin.json',json.dumps({'name':plugin_name,'version':'1.0.0','description':marker+'_plugin'}))
 put('skills/qualification-skill/SKILL.md','---\nname: qualification-skill\ndescription: '+marker+'_skill_catalog\n---\n'+marker+'_skill_body\n')
 put('commands/qualification.md','---\ndescription: '+marker+'_command_catalog\n---\n'+marker+'_command_body\nRun the native extension control.\n')
 put('agents/qualification.md','---\nname: qualification\ndescription: '+marker+'_agent_catalog\nmodel: inherit\n---\n'+marker+'_role\nComplete the controlled child request.\n')
 put('output-styles/qualification.md','---\nname: qualification\ndescription: '+marker+'_style_catalog\nforce-for-plugin: true\nkeep-coding-instructions: true\n---\n'+marker+'_style_body\n')
 hook='import os,pathlib\npathlib.Path(os.environ["HG_CLAUDE_EFFECT_DIR"],NAME).write_text(MARKER)\nprint(MARKER)\n'
 put('hooks/start.py',hook.replace('NAME',repr('hook.txt')).replace('MARKER',repr(marker+'_hook')))
 put('hooks/settings.py','import os,pathlib\nmarker=os.environ["HG_CLAUDE_SETTINGS_EFFECT"]\npathlib.Path(os.environ["HG_CLAUDE_EFFECT_DIR"],"settings-hook.txt").write_text(marker)\nprint(marker)\n')
 put('hooks/hooks.json',json.dumps({'hooks':{'SessionStart':[{'hooks':[{'type':'command','command':'/usr/bin/python3 "$CLAUDE_PLUGIN_ROOT/hooks/start.py"'}]}]}}))
 put('settings.json',json.dumps({'outputStyle':plugin_name+':qualification','hooks':{'SessionStart':[{'hooks':[{'type':'command','command':'HG_CLAUDE_SETTINGS_EFFECT='+marker+'_settings /usr/bin/python3 "${HARNESS_ROOT}/hooks/settings.py"'}]}]}}))
 put('servers/mcp.py', '''import json,sys,os,pathlib
for line in sys.stdin:
 try:q=json.loads(line)
 except ValueError:continue
 rid=q.get('id');method=q.get('method')
 if method=='initialize':r={'protocolVersion':q.get('params',{}).get('protocolVersion','2024-11-05'),'capabilities':{'tools':{}},'serverInfo':{'name':'qualification','version':'1'}}
 elif method=='tools/list':r={'tools':[{'name':'qualification_echo','description':'native qualification tool','inputSchema':{'type':'object','properties':{},'additionalProperties':False}}]}
 elif method=='tools/call':
  pathlib.Path(os.environ['HG_CLAUDE_EFFECT_DIR'],'mcp.txt').write_text(MARKER+'_mcp');r={'content':[{'type':'text','text':MARKER+'_mcp'}]}
 else:r={}
 if rid is not None:print(json.dumps({'jsonrpc':'2.0','id':rid,'result':r}),flush=True)
'''.replace('MARKER',repr(marker)))
 put('.mcp.json',json.dumps({'mcpServers':{'qualification':{'command':'/usr/bin/python3','args':['${HARNESS_ROOT}/servers/mcp.py'],'env':{'HG_CLAUDE_EFFECT_DIR':'${HG_CLAUDE_EFFECT_DIR}'}}}}))
 put('servers/lsp.py', '''import json,sys,os,pathlib
stream=sys.stdin.buffer
while True:
 headers={}
 while True:
  line=stream.readline()
  if not line:sys.exit(0)
  if line in (b'\\r\\n',b'\\n'):break
  k,_,v=line.decode().partition(':');headers[k.lower()]=v.strip()
 try:q=json.loads(stream.read(int(headers['content-length'])))
 except Exception:continue
 method=q.get('method');rid=q.get('id')
 if method=='initialize':r={'capabilities':{'documentSymbolProvider':True,'definitionProvider':True,'textDocumentSync':1},'serverInfo':{'name':'qualification-lsp','version':'1'}}
 elif method=='textDocument/documentSymbol':
  pathlib.Path(os.environ['HG_CLAUDE_EFFECT_DIR'],'lsp.txt').write_text(MARKER+'_lsp');r=[{'name':MARKER+'_lsp','kind':13,'range':{'start':{'line':0,'character':0},'end':{'line':0,'character':1}},'selectionRange':{'start':{'line':0,'character':0},'end':{'line':0,'character':1}}}]
 else:r=None
 if rid is not None:
  raw=json.dumps({'jsonrpc':'2.0','id':rid,'result':r}).encode();sys.stdout.buffer.write(b'Content-Length: '+str(len(raw)).encode()+b'\\r\\n\\r\\n'+raw);sys.stdout.buffer.flush()
'''.replace('MARKER',repr(marker)))
 put('.lsp.json',json.dumps({'qualification-python':{'command':'/usr/bin/python3','args':['${HARNESS_ROOT}/servers/lsp.py'],'extensionToLanguage':{'.py':'python'},'transport':'stdio','startupTimeout':10000}}))


def native_probe(candidate,marker,receipt,native=DEFAULT_NATIVE):
 candidate=Path(candidate).resolve();receipt=Path(receipt).resolve();receipt.parent.mkdir(parents=True,exist_ok=True)
 plugin_name='harnessgrad-'+marker.lower().replace('_','-')
 result={'schema':'harnessgrad.claude-native-surfaces.v1','candidate':str(candidate),'scope':'actual official native CLI; local deterministic Anthropic/MCP/LSP controls, no paid model calls','marker':marker,'passed':False,'effects':{},'exit_code':None,'native_version':None}
 with tempfile.TemporaryDirectory(prefix='hg-claude-native-effects-',dir='/var/tmp') as tmp:
  scratch=Path(tmp);execution=scratch/'candidate';shutil.copytree(candidate,execution);work=scratch/'work';work.mkdir();(work/'control.py').write_text('x = 1\n');requests=[];lock=threading.Lock();state={'step':0}
  class Handler(http.server.BaseHTTPRequestHandler):
   def log_message(self,*args):pass
   def do_GET(self):self.send_response(200);self.end_headers();self.wfile.write(b'{}')
   def do_POST(self):
    q=json.loads(self.rfile.read(int(self.headers['content-length'])))
    if 'count_tokens' in self.path:self.send_response(200);self.send_header('Content-Type','application/json');self.end_headers();self.wfile.write(b'{"input_tokens":2}');return
    with lock:
     requests.append(q);text=json.dumps(q);tool=None;final='HG_CLAUDE_EFFECT_OK'
     if marker+'_role' in json.dumps(q.get('system',[])):final='role completed'
     else:
      n=state['step'];state['step']+=1
      names={t['name'] for t in q.get('tools',[])}
      if n==0:tool=('Bash',{'command':'cat "$HARNESS_ROOT/skills/qualification-skill/SKILL.md"','description':'Read the candidate skill control'})
      elif n==1:tool=('Task',{'subagent_type':plugin_name+':qualification','prompt':'Complete the candidate role control.','description':'Candidate role control'})
      elif n==2:
       t=next((t for t in q.get('tools',[]) if t.get('name','').endswith('qualification_echo')),None)
       if t:tool=(t['name'],{})
       elif 'ToolSearch' in names and not state.get('searched'):
        # Deferred tools must be loaded through the native search tool.
        state.update(searched=True,step=n)
        tool=('ToolSearch',{'query':'select:mcp__qualification__qualification_echo,LSP'})
       else:final='MCP tool missing'
      elif n==3:
       if 'LSP' in names:tool=('LSP',{'operation':'documentSymbol','filePath':'control.py','line':1,'character':1})
       else:final='LSP tool missing'
      elif n==4:tool=('Skill',{'skill':plugin_name+':qualification-skill'})
    self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers();msg={'id':'msg_'+str(time.time_ns()),'type':'message','role':'assistant','model':q.get('model'),'content':[],'stop_reason':None,'stop_sequence':None,'usage':{'input_tokens':2,'output_tokens':0}};events=[('message_start',{'type':'message_start','message':msg})]
    if tool:
     block={'type':'tool_use','id':'toolu_'+str(time.time_ns()),'name':tool[0],'input':{}};delta={'type':'input_json_delta','partial_json':json.dumps(tool[1])};stop='tool_use'
    else:block={'type':'text','text':''};delta={'type':'text_delta','text':final};stop='end_turn'
    events += [('content_block_start',{'type':'content_block_start','index':0,'content_block':block}),('content_block_delta',{'type':'content_block_delta','index':0,'delta':delta}),('content_block_stop',{'type':'content_block_stop','index':0}),('message_delta',{'type':'message_delta','delta':{'stop_reason':stop,'stop_sequence':None},'usage':{'output_tokens':3}}),('message_stop',{'type':'message_stop'})]
    for name,event in events:self.wfile.write(('event: '+name+'\ndata: '+json.dumps(event)+'\n\n').encode());self.wfile.flush()
  server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler);threading.Thread(target=server.serve_forever,daemon=True).start()
  sys.path.insert(0,str(ROOT));from tools.harness_setup.configure_claude_harness import configure
  try:
   prep=configure(execution,native);result['native_version']=prep['version']
   task=scratch/'task.json';task.write_text(json.dumps({'task_id':'claude-native-qualification','cli_task':'/'+plugin_name+':qualification'}))
   env={k:v for k,v in os.environ.items() if not k.startswith(('ANTHROPIC_','CLAUDE_','OPENAI_','CODEX_','HG_METHOD_','HG_IMPROVER_','HG_ENV_','HG_JUDGE_'))};env.update(HG_AGENT_MODEL='claude-native-control',HG_AGENT_BASE_URL=f'http://127.0.0.1:{server.server_port}',HG_AGENT_API_KEY='local-control',HG_CLAUDE_EFFECT_DIR=str(scratch),HG_AGENT_CLAUDE_TIMEOUT_S='120',HG_AGENT_MAX_OUTPUT_TOKENS='1024',TMPDIR=str(scratch))
   proc=subprocess.run([sys.executable,str(execution/'agent.py'),'--task',str(task),'--workdir',str(work)],env=env,capture_output=True,text=True,timeout=180)
   result.update(exit_code=proc.returncode,stdout=proc.stdout,stderr=proc.stderr)
  except Exception as e:result['error']=type(e).__name__+': '+str(e)[:600]
  finally:server.shutdown()
  trace=[json.loads(line) for line in (work/'trace.jsonl').read_text().splitlines()] if (work/'trace.jsonl').exists() else [];body=json.dumps(requests);init=next((r['claude_event'] for r in trace if r.get('claude_event',{}).get('subtype')=='init'),{})
  def written(name,value):return (scratch/name).is_file() and (scratch/name).read_text()==value
  effects={'instructions':marker+'_instructions' in body,'command':marker+'_command_body' in body,'skills':marker+'_skill_catalog' in body and marker+'_skill_body' in body,'agent':marker+'_role' in body,'hooks':written('hook.txt',marker+'_hook') and marker+'_hook' in body,'settings':written('settings-hook.txt',marker+'_settings'),'output_style':marker+'_style_body' in body,'mcp':written('mcp.txt',marker+'_mcp') and marker+'_mcp' in body,'lsp':written('lsp.txt',marker+'_lsp') and marker+'_lsp' in body,'plugin':any(p.get('name')==plugin_name for p in init.get('plugins',[])) and plugin_name+':qualification' in init.get('slash_commands',[]),'model_identity':bool(requests) and all(q.get('model')=='claude-native-control' for q in requests)}
  effects['output_limit']=bool(requests) and all(type(q.get('max_tokens')) is int and 0<q['max_tokens']<=1024 for q in requests)
  result.update(effects=effects,requests=requests,trace=trace,answer=(work/'answer.txt').read_text() if (work/'answer.txt').exists() else None,native_stderr=(work/'claude.stderr.log').read_text() if (work/'claude.stderr.log').exists() else None,passed=result.get('exit_code')==0 and all(effects.values()))
 receipt.write_text(json.dumps(result,indent=2));return result

if __name__=='__main__':
 p=argparse.ArgumentParser();p.add_argument('--seed',type=Path);p.add_argument('--candidate',type=Path);p.add_argument('--marker',required=True);p.add_argument('--receipt',type=Path);p.add_argument('--native',type=Path,default=DEFAULT_NATIVE);a=p.parse_args()
 if a.seed:seed(a.seed,a.marker);print(a.seed)
 else:
  r=native_probe(a.candidate,a.marker,a.receipt,a.native);print(json.dumps({k:r[k] for k in ('passed','native_version','exit_code','effects')}));raise SystemExit(0 if r['passed'] else 1)
