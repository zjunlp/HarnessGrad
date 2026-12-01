"""Normalize fixed native CLI controls into qualification evidence.

The native controls own their deterministic providers/tools; no real task model
or experiment credentials are passed. Marker appearance in source is insufficient:
the owner's probe must establish every native effect on the unedited baseline,
edited candidate, and relocated candidate.
"""
from __future__ import annotations
import argparse,hashlib,json,os,subprocess,sys
from pathlib import Path
ROOT=Path(__file__).resolve().parents[3]

def main():
 p=argparse.ArgumentParser();p.add_argument('--owner',choices=['codex','claude','opencode','dsh','dsh-services','openclaw'],required=True);p.add_argument('--candidate',type=Path,required=True);p.add_argument('--phase',choices=['baseline','candidate'],required=True);p.add_argument('--receipt',type=Path,required=True);p.add_argument('--native',type=Path,required=True);p.add_argument('--control',type=Path);p.add_argument('--legacy-baseline',action='store_true');p.add_argument('--runtime-root',type=Path);p.add_argument('--profile',default='1');p.add_argument('--bundle',action='store_true');p.add_argument('--sandbox',action='store_true');a=p.parse_args()
 root=a.receipt.parent;raw=root/'native-receipt.json';before=a.phase=='baseline'
 if a.owner in ('codex','claude'):
  script=a.control or ROOT/('tests/quality/test_codex_surfaces.py' if a.owner=='codex' else 'tests/quality/test_claude_surfaces.py');marker='HG_INITIAL' if before else 'HG_EDITED';cmd=[sys.executable,str(script),'--candidate',str(a.candidate),'--marker',marker,'--receipt',str(raw),'--native',str(a.native)]
 elif a.owner=='opencode':
  script=a.control or ROOT/'tests/fixtures/opencode_surfaces/qualify.py';marker='BEFORE' if before else 'AFTER';cmd=[sys.executable,str(script),'verify','--candidate',str(a.candidate),'--native',str(a.native),'--output',str(root/'native-effect'),'--expected',marker]
 if a.owner=='opencode':cmd+=['--profile',a.profile]
 if a.owner in ('dsh','dsh-services'):
  script=a.control or ROOT/('tests/quality/test_dsh_surfaces.py' if a.owner=='dsh' else 'tests/quality/test_dsh_native_services.py');marker='HG_INITIAL' if before else 'HG_EDITED'
  cmd=[sys.executable,str(script),'--candidate',str(a.candidate),'--marker',marker,'--receipt',str(raw),'--node',str(a.native),'--runtime-root' if a.owner=='dsh' else '--runtime',str(a.runtime_root)]
 if a.owner=='openclaw':
  script=a.control or ROOT/'tests/quality/test_openclaw_surfaces.py';marker='HG_INITIAL' if before else 'HG_EDITED';cmd=[sys.executable,str(script),'--candidate',str(a.candidate),'--prefix',marker,'--output',str(root/'native-effect')]
 if a.owner in ('dsh','dsh-services') and a.sandbox:cmd+=['--sandbox']
 if a.owner=='openclaw' and a.bundle:cmd+=['--bundle']
 if a.owner=='opencode' and before and a.legacy_baseline:cmd+=['--scope','legacy11']
 with (root/'control.stdout.log').open('xb') as out,(root/'control.stderr.log').open('xb') as err:
  proc=subprocess.run(cmd,cwd=ROOT,env=os.environ.copy(),stdin=subprocess.DEVNULL,stdout=out,stderr=err,timeout=900)
 if a.owner in ('opencode','openclaw'):raw=root/'native-effect/receipt.json'
 obj=json.loads(raw.read_bytes()) if raw.is_file() else {}
 rows=obj.get('effects')
 if a.owner=='openclaw':rows=obj.get('checks')
 if a.owner in ('dsh','dsh-services'):
  checks=obj.get('checks',[])
  if a.owner=='dsh':
   names={'instruction-request':'instructions','native-style-section':'output_style','plugin-tool-execution':'plugin_tool','native-skill-body':'skills','native-hook-execution':'hooks','native-settings-read':'settings','native-command-execution':'commands','native-in-process-subagent-persona-and-result':'subagents','profile-config-effect':'profile'}
   rows={names.get(k,k):proc.returncode==0 and obj.get('status')=='verified' for k in checks}
  else:rows={'mcp':proc.returncode==0 and obj.get('status') in ('verified','passed'),'lsp':proc.returncode==0 and obj.get('status') in ('verified','passed')}
 if not isinstance(rows,dict):rows={}
 forbidden='_AFTER' if a.owner=='opencode' else 'HG_EDITED'
 # A source path or precomputed marker field is not provider evidence. Inspect
 # the actual native request capture and independent tool event receipts.
 captured=json.dumps(obj.get('requests',[])) if a.owner in ('codex','claude') else ''
 if a.owner in ('opencode','openclaw'):
  request_file=root/('native-effect/provider-requests.json' if a.owner=='opencode' else 'native-effect/requests.json')
  captured=request_file.read_text() if request_file.exists() else ''
 if a.owner in ('dsh','dsh-services'):
  work=Path(obj.get('work',root/'native-receipt-work'))
  captured='\n'.join(p.read_text(errors='replace') for p in work.rglob('*request*.json') if p.is_file())
  if not captured:captured=json.dumps(obj.get('native',{}))
 absent=forbidden not in captured
 if a.owner=='opencode' and before and a.legacy_baseline:
  rows['subagent']=absent and 'HG_SURFACE_SUBAGENT_AFTER' not in captured
 identity={'cli_sha256':hashlib.sha256((a.runtime_root/'apps/cli/lib/bin.js').read_bytes()).hexdigest() if a.runtime_root else None,'executable':str(a.native),'executable_sha256':hashlib.sha256(a.native.read_bytes()).hexdigest(),'control_sha256':hashlib.sha256(script.read_bytes()).hexdigest(),'control':str(script),'native_version':obj.get('native_version')}
 evidence=[{'native_receipt':str(raw),'sha256':hashlib.sha256(raw.read_bytes()).hexdigest() if raw.is_file() else None,'phase':a.phase}]
 surfaces={k:{'status':('absent' if before else 'passed') if v is True and proc.returncode==0 and (absent or not before) else 'failed','evidence':evidence} for k,v in rows.items()}
 result={'execution_kind':'native','scope':'actual native Harness with deterministic local provider and authored MCP/LSP/tool controls','runtime':identity,'surfaces':surfaces,'native_exit_code':proc.returncode,'candidate_marker_absent_in_baseline_requests':absent if before else None,'paid_task_calls':0}
 a.receipt.write_text(json.dumps(result,indent=2));print(json.dumps({'exit_code':proc.returncode,'effects':{k:v['status'] for k,v in surfaces.items()}}));return 0 if proc.returncode==0 and surfaces and all(v['status']!='failed' for v in surfaces.values()) else 1
if __name__=='__main__':raise SystemExit(main())
