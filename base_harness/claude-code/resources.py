"""Task-local native Claude Code extension materialization."""
from __future__ import annotations
import hashlib,json,shutil
from pathlib import Path
FILES=('CLAUDE.md','settings.json','.mcp.json','.lsp.json')
DIRS=('.claude-plugin','output-styles','skills','commands','agents','hooks','servers','plugins','tools')
BLOCKED_SETTINGS={'model','apiKeyHelper','awsAuthRefresh','awsCredentialExport','forceLoginMethod','forceLoginOrgUUID','managedApiKeyHelper','primaryApiKey','apiKey','envFile'}
BLOCKED_ENV=('ANTHROPIC_','CLAUDE_','AWS_','AZURE_','GOOGLE_','HG_AGENT_','HG_METHOD_','HG_CUSTOMIZATION_','HG_IMPROVER_','HG_JUDGE_')

def files(path,root):
 if path.is_symlink() or path.resolve()!=root/path.relative_to(root):raise ValueError('Claude resources must be owned and cannot contain symlinks')
 if path.is_file():yield path
 elif path.is_dir():
  for p in sorted(path.iterdir()):yield from files(p,root)
 else:raise ValueError('Claude resource must be a regular file or directory')

def stage(candidate:Path,destination:Path,model:str)->dict:
 root=candidate.resolve();hashes={}
 for name in (*FILES,*DIRS):
  src=root/name
  if not src.exists() and not src.is_symlink():continue
  for p in files(src,root):
   if p.name.startswith(('.env','.credentials')) or p.name in ('auth.json','credentials.json'):raise ValueError('Claude resources cannot contain credential files')
   hashes[str(p.relative_to(root))]=hashlib.sha256(p.read_bytes()).hexdigest()
  if src.is_dir():shutil.copytree(src,destination/name)
  else:shutil.copy2(src,destination/name)
 settings_path=destination/'settings.json';settings=json.loads(settings_path.read_text()) if settings_path.is_file() else {}
 if not isinstance(settings,dict):raise ValueError('Claude settings must be an object')
 blocked=BLOCKED_SETTINGS & settings.keys()
 if blocked:raise ValueError('Claude candidate cannot select credentials or model: '+','.join(sorted(blocked)))
 env=settings.get('env') or {}
 if not isinstance(env,dict):raise ValueError('Claude settings.env must be an object')
 if any(str(k).startswith(BLOCKED_ENV) or str(k).upper().endswith(('API_KEY','TOKEN','SECRET','PASSWORD')) or k in ('MAX_THINKING_TOKENS','FALLBACK_FOR_ALL_PRIMARY_MODELS') for k in env):raise ValueError('Claude settings.env cannot override experiment identity or credentials')
 # Native YAML is intentionally parsed by Claude, including quoted/flow keys.
 # The task adapter forces the native model allowlist and subagent selector;
 # ad-hoc text parsing here would miss legal YAML representations.
 settings['availableModels']=[model]
 def expand(v):
  if isinstance(v,str):return v.replace('${HARNESS_ROOT}',str(destination))
  if isinstance(v,list):return [expand(x) for x in v]
  if isinstance(v,dict):return {k:expand(x) for k,x in v.items()}
  return v
 settings=expand(settings);settings_path.write_text(json.dumps(settings,indent=2)+'\n')
 for name in ('.mcp.json','.lsp.json'):
  p=destination/name
  if p.exists():
   d=json.loads(p.read_text())
   if not isinstance(d,dict):raise ValueError('Claude '+name+' must be an object')
   p.write_text(json.dumps(expand(d),indent=2)+'\n')
 manifest=destination/'.claude-plugin/plugin.json'
 if not manifest.exists():manifest.parent.mkdir(exist_ok=True);manifest.write_text('{"name":"harnessgrad-candidate"}\n')
 payload=json.dumps(hashes,sort_keys=True,separators=(',',':')).encode()
 return {'schema':'harnessgrad.claude-resources.v1','files':hashes,'sha256':hashlib.sha256(payload).hexdigest(),'loader':'native Claude Code --plugin-dir/--settings/--mcp-config'}
