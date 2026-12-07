#!/usr/bin/env python3
"""Run the official native Claude Code CLI with candidate-owned native extensions."""
from __future__ import annotations
import argparse,hashlib,importlib.util,json,math,os,signal,subprocess,tempfile
from pathlib import Path
ROOT=Path(__file__).resolve().parent

def helper(name):
 spec=importlib.util.spec_from_file_location('_task_claude_'+name,ROOT/(name+'.py'));m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m

def runtime():return helper('claude_runtime').resolve(ROOT,dict(os.environ))

def limits(env):
 def positive(name,default=None):
  raw=env.get(name,default)
  if raw is None:return None
  value=float(raw)
  if not math.isfinite(value) or value<=0:raise ValueError(name+' must be finite and positive')
  return value
 deadline=positive('HG_AGENT_DEADLINE_S');margin=float(env.get('HG_AGENT_STOP_MARGIN_S','90'))
 if not math.isfinite(margin) or margin<0:raise ValueError('HG_AGENT_STOP_MARGIN_S must be finite and nonnegative')
 timeout=max(.01,deadline-margin) if deadline is not None else positive('HG_AGENT_CLAUDE_TIMEOUT_S','780')
 turns=int(env.get('HG_AGENT_CLAUDE_MAX_TURNS','30'))
 if turns<1:raise ValueError('Claude max turns must be positive')
 output=env.get('HG_AGENT_MAX_OUTPUT_TOKENS',env.get('HG_AGENT_MAX_TOKENS'));thinking=env.get('HG_AGENT_MAX_THINKING_TOKENS')
 for name,raw in (('HG_AGENT_MAX_OUTPUT_TOKENS',output),('HG_AGENT_MAX_THINKING_TOKENS',thinking)):
  if raw is not None and int(raw)<1:raise ValueError(name+' must be positive')
 return timeout,turns,int(output) if output is not None else None,int(thinking) if thinking is not None else None

class ClaudeTrace:
 def __init__(self,record):self.record=record;self.result=None;self.calls=0;self.pending={};self.delegated=False;self.extension_errors=[]
 def feed(self,text):
  for line in (text or '').splitlines():
   if not line.strip():continue
   try:event=json.loads(line)
   except ValueError:self.record({'claude_event_raw':line});continue
   self.record({'claude_event':event})
   if not isinstance(event,dict):continue
   parent=event.get('parent_tool_use_id')
   if parent:self.delegated=True
   if event.get('type')=='system' and event.get('subtype')=='init':
    self.extension_errors.extend(event.get('plugin_errors') or [])
    self.extension_errors.extend({'server':s.get('name'),'status':s.get('status')} for s in event.get('mcp_servers',[]) if s.get('status') in ('failed','needs-auth'))
   if event.get('type')=='assistant':
    self.calls+=1;content=(event.get('message') or {}).get('content') or []
    self.record({'reply':'\n'.join(str(x.get('text','')) for x in content if isinstance(x,dict) and x.get('type')=='text'),'parent_tool_use_id':parent})
    for item in content:
     if isinstance(item,dict) and item.get('type')=='tool_use':
      self.pending[item['id']]=item
      if item.get('name') in ('Task','Agent'):self.delegated=True
      self.record({'native_tool_request':item,'parent_tool_use_id':parent})
   elif event.get('type')=='user':
    for item in (event.get('message') or {}).get('content') or []:
     if isinstance(item,dict) and item.get('type')=='tool_result':
      original=self.pending.get(item.get('tool_use_id'),{});name=original.get('name','unknown');body=item.get('content','')
      self.record({'command':name,'native_tool_input':original.get('input'),'parent_tool_use_id':parent,'observation':{'kind':'shell' if name=='Bash' else 'mcp' if name.startswith('mcp__') else 'lsp' if name=='LSP' else 'filesystem','returncode':None,'is_error':item.get('is_error'),'output_chars':len(json.dumps(body,ensure_ascii=False)),'truncated':False}})
   elif event.get('type')=='result' and not parent:
    self.result=event;u=event.get('usage')
    u=u if isinstance(u,dict) else {};fields=('input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens')
    usage={k:u[k] if k in u and type(u[k]) in (int,float) else None for k in fields}
    # Claude's result aggregate fills absent provider cache counters with zero.
    # Preserve that native report, but do not reconstruct raw provider presence.
    usage.update(cache_read_input_tokens=None,cache_creation_input_tokens=None,total_tokens=None,calls=None,calls_lower_bound=self.calls,source='claude_native_result',raw=dict(u),native_presence={k:k in u for k in fields},provider_presence={k:None for k in fields},scope='native_result_cache_presence_unknown' if u else 'native_result_usage_unreported',usage_complete=False)
    if self.delegated:
     usage.update({k:None for k in fields});usage.update(scope='subagent_usage_unverified',reported_native_result=dict(u))
    self.record({'usage':usage})

def _answer_stamp(path: Path):
    """What `answer.txt` held before the CLI ran, so a change can be attributed."""
    try:
        return path.read_bytes()
    except OSError:
        return None


def submission_paths(task: dict) -> list[str] | None:
    """Public delivery metadata only; never infer a contract from IDs or the grader.

    Omission keeps legacy text transport. File presence is a completion check,
    not a correctness check: the platform still owns all content validation.
    """
    if "submission" not in task:
        return None
    spec = task["submission"]
    if spec == {"kind": "text"}:
        return None
    if not isinstance(spec, dict) or set(spec) != {"kind", "paths"} or spec["kind"] != "files":
        raise ValueError("Invalid public submission descriptor")
    paths = spec["paths"]
    if not isinstance(paths, list) or not paths:
        raise ValueError("File submission paths must be a nonempty list")
    for name in paths:
        if (not isinstance(name, str) or not name.strip() or "\\" in name or ":" in name
                or any(part in ("", ".", "..") for part in name.split("/"))):
            raise ValueError("File submission paths must be relative paths within the workdir")
    return paths



def file_submission(work: Path, task: dict) -> dict | None:
    paths = submission_paths(task)
    if paths is None:
        return None
    root = work.resolve()
    missing = []
    for name in paths:
        path = root / name
        if (not path.resolve().is_relative_to(root) or not path.is_file()
                or any(p.is_symlink() for p in (path, *path.parents) if p != root and root in p.parents)):
            missing.append(name)
    if missing:
        raise ValueError("Missing or unsafe submission files: " + ", ".join(missing))
    return {"submitted": True, "answer": "", "answer_source": "files", "submitted_files": paths}



def task_prompt(task):
 public=task.get('cli_task')
 if public is not None:
  if not isinstance(public,str) or not public.strip():raise ValueError('cli_task must be nonempty text')
  return public
 goal=task.get('goal') or task.get('instruction')
 if not isinstance(goal,str) or not goal.strip():raise ValueError('task requires a nonempty public goal')
 if task.get('inputs') is not None:goal+='\n\nTask inputs:\n'+json.dumps(task['inputs'],ensure_ascii=False)
 paths=submission_paths(task)
 if paths is not None:goal+='\n\nTask delivery:\nLeave these files in the working directory: '+json.dumps(paths,ensure_ascii=False)
 return goal

def command(selected,resource,settings,mcp,instructions,*,model,max_turns):
 args=[*selected['argv'],'--print','--verbose','--output-format','stream-json','--include-hook-events','--dangerously-skip-permissions','--no-session-persistence','--setting-sources','','--settings',str(settings),'--strict-mcp-config','--mcp-config',str(mcp),'--plugin-dir',str(resource),'--max-turns',str(max_turns)]
 if model:args+=['--model',model]
 if instructions.strip():args+=['--append-system-prompt',instructions]
 return args

def run(task,workdir):
 selected=runtime();workdir=Path(workdir).resolve();workdir.mkdir(parents=True,exist_ok=True);answer=workdir/'answer.txt';before=_answer_stamp(answer);submission_paths(task);prompt=task_prompt(task)
 # Role-local auth/settings. Candidate resources contain no login state.
 env={k:v for k,v in os.environ.items() if not k.startswith(('ANTHROPIC_','CLAUDE_','OPENAI_','CODEX_','HG_METHOD_','HG_CUSTOMIZATION_','HG_IMPROVER_','HG_ENV_','HG_JUDGE_')) and k not in ('DEEPSEEK_API_KEY','NODE_OPTIONS','NODE_PATH','LD_PRELOAD','LD_AUDIT','LD_LIBRARY_PATH','MAX_THINKING_TOKENS','FALLBACK_FOR_ALL_PRIMARY_MODELS')}
 model=env.get('HG_AGENT_MODEL','');url=env.get('HG_AGENT_BASE_URL');key=env.get('HG_AGENT_API_KEY')
 if not model or not url or not key:raise ValueError('Claude Task Harness requires explicit HG_AGENT_MODEL, HG_AGENT_BASE_URL and HG_AGENT_API_KEY')
 timeout,turns,output,thinking=limits(env)
 with tempfile.TemporaryDirectory(prefix='hg-task-claude-') as tmp:
  home=Path(tmp);resource=home/'resources';resource.mkdir();home.joinpath('config').mkdir();r=helper('resources').stage(ROOT,resource,model)
  env.update(HOME=str(home),USERPROFILE=str(home),XDG_CONFIG_HOME=str(home/'config'),CLAUDE_CONFIG_DIR=str(home/'config'),HARNESS_ROOT=str(resource),ANTHROPIC_API_KEY=key,ANTHROPIC_BASE_URL=url,ANTHROPIC_MODEL=model,ANTHROPIC_DEFAULT_HAIKU_MODEL=model,ANTHROPIC_DEFAULT_SONNET_MODEL=model,ANTHROPIC_DEFAULT_OPUS_MODEL=model,CLAUDE_CODE_SUBAGENT_MODEL=model,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',DISABLE_AUTOUPDATER='1',DISABLE_TELEMETRY='1',DISABLE_ERROR_REPORTING='1',CLAUDE_CODE_ENTRYPOINT='sdk-cli',CLAUDE_CODE_ENABLE_TELEMETRY='0')
  if output is not None:env['CLAUDE_CODE_MAX_OUTPUT_TOKENS']=str(output)
  if thinking is not None:env['MAX_THINKING_TOKENS']=str(thinking)
  settings=resource/'settings.json';mcp=resource/'.mcp.json'
  if not mcp.exists():mcp.write_text('{"mcpServers":{}}')
  if (resource/'.lsp.json').is_file() and json.loads((resource/'.lsp.json').read_text()):env['ENABLE_LSP_TOOL']='1'
  instructions=(resource/'CLAUDE.md').read_text() if (resource/'CLAUDE.md').is_file() else ''
  argv=command(selected,resource,settings,mcp,instructions,model=model,max_turns=turns)
  with (workdir/'trace.jsonl').open('w',buffering=1) as trace,(workdir/'claude.stderr.log').open('w') as err:
   def record(v):trace.write(json.dumps(v,ensure_ascii=False)+'\n')
   record({'harness_identity':{'harness':'claude-code','agent_backend':'claude-native-print','agent_model':model,'runtime':selected,'candidate_resources':r,'settings_sha256':hashlib.sha256(settings.read_bytes()).hexdigest(),'limits':{'timeout_s':timeout,'max_turns':turns,'max_output_tokens':output,'max_thinking_tokens':thinking}},'task_id':task.get('task_id')})
   events=ClaudeTrace(record);proc=subprocess.Popen(argv,cwd=workdir,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=err,text=True,encoding='utf-8',errors='replace',start_new_session=True)
   try:out,_=proc.communicate(prompt,timeout=timeout)
   except subprocess.TimeoutExpired:
    try:os.killpg(proc.pid,signal.SIGKILL)
    except ProcessLookupError:pass
    out,_=proc.communicate();events.feed(out);record({'error':'claude timed out','timeout_s':timeout});return 1
   events.feed(out)
   if proc.returncode:record({'error':'native Claude failed','exit_code':proc.returncode});return proc.returncode
   result=events.result
   if events.extension_errors:record({'error':'native Claude extensions failed to load','extension_errors':events.extension_errors});return 1
   if not isinstance(result,dict) or result.get('is_error') or result.get('subtype')!='success':record({'error':'native Claude ended without a successful result','native_subtype':result.get('subtype') if isinstance(result,dict) else None});return 1
   try:
    file_result=file_submission(workdir,task)
    if file_result:record(file_result)
    else:
     current=_answer_stamp(answer)
     if current is not None and current!=before and current.strip():record({'submitted':True,'answer':current.decode('utf-8','replace'),'answer_source':'artifact'})
     else:
      text=result.get('result')
      if not isinstance(text,str) or not text.strip():raise ValueError('Claude produced no final message or answer artifact')
      answer.write_text(text);record({'submitted':True,'answer':text,'answer_source':'final_message'})
   except ValueError as e:record({'error':str(e)});return 1
 return 0

def main():
 p=argparse.ArgumentParser();p.add_argument('--task',type=Path,required=True);p.add_argument('--workdir',type=Path,required=True);a=p.parse_args();return run(json.loads(a.task.read_bytes()),a.workdir)
if __name__=='__main__':raise SystemExit(main())
