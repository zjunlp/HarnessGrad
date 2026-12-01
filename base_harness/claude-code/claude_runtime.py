"""Content-bound official native Claude Code installation; no ambient CLI lookup."""
from __future__ import annotations
import hashlib,json,os,re,stat,subprocess,tempfile
from pathlib import Path
RECORD='_claude_runtime'
REMEDY='prepare this Harness with tools/configure_claude_harness.py'

def validate_binding(path,*,forbidden=()):
 path=Path(path)
 if not path.is_absolute() or not path.exists():raise ValueError('Claude binding must be an existing absolute path')
 for p in (path,path.resolve()):
  if p.is_relative_to('/tmp'):raise ValueError('Claude binding cannot use hidden /tmp')
  if any(p.is_relative_to(Path(x).resolve()) or (path.is_dir() and Path(x).resolve().is_relative_to(p)) for x in forbidden):raise ValueError('Claude binding overlaps platform')
  if path.is_dir() and (len(p.parts)<3 or p in map(Path,('/usr','/usr/local','/bin','/lib','/lib64','/etc','/proc','/sys','/run','/home','/var/tmp')) or p==Path.home() or Path.home().is_relative_to(p)):raise ValueError('Claude needs a dedicated runtime directory')

def digest(p):
 with Path(p).open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()

def _path(p,forbidden=()):
 if not p.is_absolute() or p.resolve()!=p or not p.is_file():raise ValueError('Claude runtime needs an owned absolute regular file')
 if p.is_relative_to('/tmp'):raise ValueError('Claude runtime cannot use hidden /tmp')
 if any(p.is_relative_to(Path(x).resolve()) for x in forbidden):raise ValueError('Claude runtime overlaps platform or candidate')
 if any(c in str(p) for c in (',','\n','\r')):raise ValueError('Claude runtime cannot be expressed as a bind mount')

def installation(binary,*,forbidden=(),version=None):
 binary=Path(binary).expanduser().resolve(strict=True);_path(binary,forbidden)
 if not os.access(binary,os.X_OK):raise ValueError('Claude executable is not executable')
 with binary.open('rb') as f:header=f.read(20)
 if header[:5]!=b'\x7fELF\x02' or header[18:20] not in (b'>\0',b'\xb7\0'):raise ValueError('Claude binding currently supports native Linux x64/arm64 ELF releases')
 files=[binary];metadata=binary.parent/'package.json'
 if not metadata.is_file():metadata=binary.parent.parent/'package.json'
 package_version=None
 if metadata.is_file():
  _path(metadata,forbidden);p=json.loads(metadata.read_text());name=p.get('name','')
  if name=='@anthropic-ai/claude-code' or name.startswith('@anthropic-ai/claude-code-linux-'):
   package_version=p.get('version');files.append(metadata)
 if version is None:
  with tempfile.TemporaryDirectory(prefix='hg-claude-version-') as tmp:
   env={'PATH':os.defpath,'HOME':tmp,'CLAUDE_CONFIG_DIR':tmp,'DISABLE_AUTOUPDATER':'1','CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC':'1'}
   r=subprocess.run([str(binary),'--version'],input='',env=env,capture_output=True,text=True,encoding='utf-8',errors='strict',timeout=30)
   match=re.fullmatch(r'(\d+\.\d+\.\d+) \(Claude Code\)',r.stdout.strip())
   if r.returncode or not match:raise ValueError('Native Claude Code version probe failed')
   version=match.group(1)
 if package_version and package_version!=version:raise ValueError('Claude package metadata and native version differ')
 return {'schema':1,'kind':'native-linux','argv':[str(binary)],'version':version,'runtime_paths':[str(p) for p in files],
         'files':[{'path':str(p),'sha256':digest(p),'mode':stat.S_IMODE(p.stat().st_mode)} for p in files]}

def resolve(harness,env,*,forbidden=()):
 harness=Path(harness);m=json.loads((harness/'harness.json').read_text());r=m.get(RECORD)
 if not isinstance(r,dict) or r.get('schema')!=1 or m.get('runtime_paths')!=r.get('runtime_paths'):raise ValueError('Claude Code runtime is unprepared; '+REMEDY)
 if not isinstance(r.get('version'),str) or not re.fullmatch(r'\d+\.\d+\.\d+',r['version']):raise ValueError('Invalid Claude runtime version')
 for k in ('NODE_OPTIONS','NODE_PATH','LD_PRELOAD','LD_AUDIT','LD_LIBRARY_PATH'):
  if env.get(k):raise ValueError('Claude Code forbids ambient startup injection '+k)
 argv=r.get('argv')
 if not isinstance(argv,list) or len(argv)!=1:raise ValueError('Invalid Claude runtime argv')
 if installation(Path(argv[0]),forbidden=(*forbidden,harness),version=r.get('version'))!=r:raise ValueError('Claude runtime content or mode changed; '+REMEDY)
 override=env.get('HG_AGENT_CLAUDE')
 if override and Path(override).expanduser().resolve()!=Path(argv[0]):raise ValueError('Claude runtime override differs from bound executable')
 return r
