"""Candidate extensions must reach the native DSH loader and actual model/tool wire."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import threading

import pytest

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / 'base_harness/deepseek-harness'


def surfaces():
    spec = importlib.util.spec_from_file_location('dsh_surface_test', SOURCE / 'dsh_surfaces.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_stage_native_resources_and_reject_aliases(tmp_path):
    candidate = tmp_path / 'candidate'; candidate.mkdir()
    (candidate/'AGENTS.md').write_text('candidate instruction')
    (candidate/'plugins').mkdir(); (candidate/'plugins/proof.mjs').write_text('export const name="proof"')
    (candidate/'skills').mkdir(); (candidate/'skills/proof.md').write_text('skill body')
    (candidate/'settings.json').write_text('{"agent-presets":{"default":"minimal"}}')
    receipt = surfaces().stage(candidate, tmp_path/'home')
    assert (tmp_path/'home/AGENTS.md').read_text() == 'candidate instruction'
    assert (tmp_path/'home/profiles/headless/plugins/proof.mjs').read_text().startswith('export')
    assert (tmp_path/'home/skills/proof.md').read_text() == 'skill body'
    assert json.loads((tmp_path/'home/settings.yaml').read_text())['agent-presets']['default'] == 'minimal'
    assert len(receipt['files']) == 4 and len(receipt['sha256']) == 64
    (candidate/'plugins/escape.mjs').symlink_to(tmp_path/'outside')
    with pytest.raises(ValueError, match='symlink'):
        surfaces().stage(candidate,tmp_path/'another-home')
    assert not (tmp_path/'another-home/AGENTS.md').exists()


def test_model_settings_cannot_override_platform_selection(tmp_path):
    for key in surfaces().PROTECTED_SETTINGS:
        candidate=tmp_path/key;candidate.mkdir();(candidate/'settings.json').write_text(json.dumps({key:{}}))
        with pytest.raises(ValueError,match='connection identity'):
            surfaces().stage(candidate,tmp_path/(key+'-home'))


def _candidate_fixture(candidate,marker="HG_INITIAL"):
    shutil.copytree(SOURCE,candidate)
    (candidate/'AGENTS.md').write_text('HG_DSH_INSTRUCTIONS: preserve the qualification instruction marker.\n')
    (candidate/'skills/surface-proof').mkdir(parents=True)
    (candidate/'skills/surface-proof/SKILL.md').write_text('---\nname: surface-proof\ndescription: Qualification proof skill.\n---\nHG_DSH_SKILL\n')
    (candidate/'settings.json').write_text(json.dumps({'hg-proof':{'message':'HG_DSH_SETTINGS'}}))
    (candidate/'agents').mkdir()
    (candidate/'agents/proof.md').write_text('HG_DSH_CHILD_PERSONA: You are the qualification child. Return the child result.')
    (candidate/'commands').mkdir()
    (candidate/'commands/proof.mjs').write_text("import {writeFileSync} from 'node:fs'; export function register(ctx){ctx.commands.register({definitionId:'hg/surface-proof',name:'surface-proof',description:'Native qualification command',handler:()=>{writeFileSync('command-proof.txt','HG_DSH_COMMAND');return {kind:'success',text:'HG_DSH_COMMAND'};}})}")
    (candidate/'plugins').mkdir()
    (candidate/'output-styles').mkdir()
    (candidate/'output-styles/proof.md').write_text('HG_DSH_STYLE')
    (candidate/'hooks').mkdir()
    (candidate/'hooks/proof.py').write_text('from pathlib import Path\nPath("hook-proof.txt").write_text("HG_DSH_HOOK")\n')
    (candidate/'hooks/hooks.json').write_text(json.dumps({'SessionStart':[{'hooks':[{'type':'command','command':'python3 "${CLAUDE_PLUGIN_ROOT}/hooks/proof.py"'}]}]}))
    (candidate/'plugins/proof.mjs').write_text('''import { readFileSync,writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineTool } from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';
import * as subagentTool from '@deepseek-ai/dsh-tool-subagent';
import { register as registerCommand } from '../commands/proof.mjs';
export const name='hg-surface-proof';
export const Config=z.object({marker:z.string().required()});
export const inject=['tools','systemPrompt','settings','commands','subagents','sessionProjections'];
export function apply(ctx,config) {
  registerCommand(ctx);
  ctx.plugin(subagentTool,{provider:'spawn',toolName:'surface_subagent',enableRunInBackground:false,persona:readFileSync(new URL('../agents/proof.md',import.meta.url),'utf8'),maxDepth:1});
  const settings=ctx.settings.register('hg-proof',z.object({message:z.string().required()}),{base:{message:'unconfigured'}});
  const style=readFileSync(new URL('../output-styles/proof.md',import.meta.url),'utf8');
  ctx.systemPrompt.section({name:'hg-style',order:1999,text:style});
  ctx.tools.register(defineTool({name:'surface_proof',description:'Record native candidate plugin execution.',parameters:{},
    output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
    async execute(_args,exec){writeFileSync('profile-proof.txt',config.marker);writeFileSync('plugin-proof.txt','HG_DSH_PLUGIN');writeFileSync('settings-proof.txt',settings.get().message);await ctx.commands.execute(exec.agent,'/surface-proof',[],exec.signal);return 'HG_DSH_PLUGIN';}}));
}
''')
    (candidate/'cordis.patch.yml').write_text('''- insert:
    - id: hg-surface-proof
      name: ./plugins/proof.mjs
      inject: [tools, systemPrompt, settings, commands, subagents, sessionProjections]
      config:
        marker: HG_INITIAL
    - id: hg-hook-proof
      name: '@deepseek-ai/dsh-hooks-claude-code'
      inject: [shell, sessionProjections]
      config:
        configPath: !!js dshHomePath('profiles/headless/hooks/hooks.json')
        pluginRoot: !!js dshHomePath('profiles/headless')
''')
    prefixes=('HG_DSH_INSTRUCTIONS','HG_DSH_STYLE','HG_DSH_SKILL','HG_DSH_HOOK','HG_DSH_PLUGIN','HG_DSH_SETTINGS','HG_DSH_COMMAND','HG_DSH_CHILD_PERSONA')
    for path in [candidate/'AGENTS.md',candidate/'settings.json',candidate/'cordis.patch.yml',*[p for dirname in ('plugins','hooks','skills','commands','agents','output-styles') for p in (candidate/dirname).rglob('*') if p.is_file()]]:
        text=path.read_text()
        for prefix in prefixes:text=text.replace(prefix,prefix+' '+marker)
        path.write_text(text.replace('marker: HG_INITIAL','marker: '+marker))


def _native_runtime():
    runtime = os.environ.get('HG_TEST_DSH_ROOT')
    node = os.environ.get('HG_TEST_DSH_NODE')
    if not runtime or not node:
        pytest.skip('set HG_TEST_DSH_ROOT and HG_TEST_DSH_NODE for the real native CLI effect control')
    assert Path(runtime,'apps/cli/lib/bin.js').is_file() or Path(runtime,'node_modules/@deepseek-ai/dsh/lib/bin.js').is_file()
    assert Path(node).is_file()
    return Path(runtime),Path(node)


def test_native_candidate_instructions_skill_plugin_style_and_hook(tmp_path):
    runtime,node = _native_runtime()
    marker=os.environ.get('HG_TEST_DSH_MARKER','HG_INITIAL')
    supplied = os.environ.get('HG_TEST_DSH_CANDIDATE')
    candidate=Path(supplied).resolve() if supplied else tmp_path/'candidate'
    if not supplied:_candidate_fixture(candidate,marker)
    direct = os.environ.get('HG_TEST_DSH_DIRECT') == '1'
    if not direct and (runtime/'node_modules/@deepseek-ai/dsh/lib/bin.js').is_file():
        from tools.harness_setup.configure_dsh_harness import configure
        version=json.loads((runtime/'node_modules/@deepseek-ai/dsh/package.json').read_text())['version']
        configure(candidate,runtime,str(node),npm_version=version)
    work=tmp_path/'task';work.mkdir();home=tmp_path/'home';home.mkdir()
    (tmp_path/'task.json').write_text(json.dumps({'task_id':'synthetic/dsh-surface-proof','instruction':'Exercise the available qualification tools and return HG_DSH_FINISHED.'}))
    requests=[]
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_):pass
        def do_POST(self):
            body=json.loads(self.rfile.read(int(self.headers['Content-Length'])));requests.append(body)
            child=lambda request: 'HG_DSH_CHILD_PERSONA' in ' '.join(str(m.get('content','')) for m in request.get('messages',[]) if m.get('role')=='system')
            main_count=sum(bool(x.get('tools')) and not child(x) for x in requests)
            if not body.get('tools'):
                delta={'role':'assistant','content':'Surface qualification'};finish='stop'
            elif child(body):
                delta={'role':'assistant','content':'HG_DSH_CHILD_RESULT'};finish='stop'
            elif main_count==1:
                delta={'role':'assistant','tool_calls':[{'index':0,'id':'proof1','type':'function','function':{'name':'surface_proof','arguments':'{}'}}]};finish='tool_calls'
            elif main_count==2:
                delta={'role':'assistant','tool_calls':[{'index':0,'id':'proof2','type':'function','function':{'name':'skill','arguments':'{"name":"surface-proof"}'}}]};finish='tool_calls'
            elif main_count==3:
                delta={'role':'assistant','tool_calls':[{'index':0,'id':'proof3','type':'function','function':{'name':'surface_subagent','arguments':json.dumps({'description':'qualification child','prompt':'Return HG_DSH_CHILD_RESULT'})}}]};finish='tool_calls'
            else:delta={'role':'assistant','content':'HG_DSH_FINISHED'};finish='stop'
            if body.get('stream'):
                payload='data: '+json.dumps({'id':'surface','object':'chat.completion.chunk','created':1,'model':body['model'],'choices':[{'index':0,'delta':delta,'finish_reason':None}]})+'\n\n'
                payload+='data: '+json.dumps({'id':'surface','object':'chat.completion.chunk','created':1,'model':body['model'],'choices':[{'index':0,'delta':{},'finish_reason':finish}],'usage':{'prompt_tokens':10,'completion_tokens':2,'total_tokens':12}})+'\n\ndata: [DONE]\n\n'
                self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Content-Length',str(len(payload.encode())));self.end_headers();self.wfile.write(payload.encode())
            else:
                msg={k:v for k,v in delta.items() if k!='tool_calls'}
                if 'tool_calls' in delta:msg['tool_calls']=[{k:v for k,v in x.items() if k!='index'} for x in delta['tool_calls']]
                payload=json.dumps({'id':'surface','object':'chat.completion','created':1,'model':body['model'],'choices':[{'index':0,'message':msg,'finish_reason':finish}],'usage':{'prompt_tokens':10,'completion_tokens':2,'total_tokens':12}}).encode()
                self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(payload)));self.end_headers();self.wfile.write(payload)
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    env={k:v for k,v in os.environ.items() if not k.startswith(('HG_','DSH_','OPENAI_','DEEPSEEK_')) and k.lower() not in ('http_proxy','https_proxy','all_proxy')}
    env.update(HOME=str(home),HG_AGENT_DSH_ROOT=str(runtime),HG_AGENT_NODE=str(node),HG_AGENT_MODEL='dsh-surface-stub',HG_AGENT_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1',HG_AGENT_API_KEY='offline-fixture',HG_AGENT_DSH_TIMEOUT_S='180',DSH_PERMISSION_MODE='danger-full-access',TMPDIR=str(tmp_path/'tmp'))
    argv=[os.environ.get('HG_TEST_PYTHON') or __import__('sys').executable,str(candidate/'agent.py'),'--task',str(tmp_path/'task.json'),'--workdir',str(work)]
    if direct:
        # A separate native-loader functional control, not a platform runtime
        # admission claim. The ordinary branch above verifies the full adapter.
        spec=importlib.util.spec_from_file_location('dsh_native_effect',candidate/'agent.py');adapter=importlib.util.module_from_spec(spec);spec.loader.exec_module(adapter)
        env.update(DSH_HOME=str(home/'.dsh'),NARB_DISABLE_NATIVE_CACHE='1',DSH_TELEMETRY_DISABLED='1',DEEPSEEK_API_KEY='offline-fixture')
        (tmp_path/'tmp').mkdir(exist_ok=True)
        receipt=adapter._stage_surfaces(home);(tmp_path/'native-surfaces.json').write_text(json.dumps(receipt,indent=2))
        patch=adapter._model_patch(env,home)
        cli=runtime/('node_modules/@deepseek-ai/dsh/lib/bin.js' if (runtime/'node_modules/@deepseek-ai/dsh/lib/bin.js').exists() else 'apps/cli/lib/bin.js')
        if 'node_modules' not in cli.relative_to(runtime).parts:adapter._install_profile(home,runtime)
        argv=[str(node),str(cli),'--patch',str(patch),'--profile','headless','Exercise the qualification tools.']
    scope='native-cli-functional-control' if direct else ('prepared-task-adapter-control' if '_dsh_runtime' in json.loads((candidate/'harness.json').read_text()) else 'adapter-native-functional-control')
    if os.environ.get('HG_TEST_DSH_SANDBOX')=='1':
        assert not direct, 'sandbox qualification uses the prepared task adapter'
        manifest=json.loads((candidate/'harness.json').read_text());assert '_dsh_runtime' in manifest
        import sys
        sys.path.insert(0,str(ROOT))
        from eval.containers import sandbox
        (tmp_path/'tmp').mkdir(exist_ok=True)
        argv=sandbox.command(argv,platform=ROOT,work_root=candidate,repo=candidate,task_dir=work,env=env,state_dirs=(home,tmp_path/'tmp'),visible_paths=(tmp_path/'task.json',),runtime_paths=tuple(Path(x) for x in manifest['runtime_paths']))
        scope='prepared-task-adapter-sandbox-control'
    (tmp_path/'native-command.json').write_text(json.dumps({'argv':argv,'scope':scope,'runtime':str(runtime),'node':str(node)},indent=2))
    try:
        with subprocess.Popen(argv,env=env,cwd=work,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,start_new_session=os.name=='posix') as proc:
            try:
                stdout,stderr=proc.communicate(timeout=600)
            except subprocess.TimeoutExpired:
                if os.name=='posix':os.killpg(proc.pid,signal.SIGTERM)
                else:proc.terminate()
                try:stdout,stderr=proc.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    if os.name=='posix':os.killpg(proc.pid,signal.SIGKILL)
                    else:proc.kill()
                    stdout,stderr=proc.communicate()
                (tmp_path/'native.stdout').write_text(stdout)
                (tmp_path/'native.stderr').write_text(stderr)
                raise
            result=subprocess.CompletedProcess(argv,proc.returncode,stdout,stderr)
    finally:
        server.shutdown();server.server_close();thread.join()
        (tmp_path/'provider-requests.json').write_text(json.dumps(requests,indent=2))
    (tmp_path/'native.stdout').write_text(result.stdout);(tmp_path/'native.stderr').write_text(result.stderr)
    assert result.returncode==0,result.stderr[-7000:]
    is_child=lambda request: 'HG_DSH_CHILD_PERSONA' in ' '.join(str(m.get('content','')) for m in request.get('messages',[]) if m.get('role')=='system')
    main_requests=[r for r in requests if r.get('tools') and not is_child(r)]
    child_requests=[r for r in requests if r.get('tools') and is_child(r)]
    assert len(child_requests)==1
    assert len(main_requests)==4,{'requests':len(requests),'stderr':result.stderr[-7000:]}
    first=json.dumps(main_requests[0],ensure_ascii=False)
    assert 'HG_DSH_INSTRUCTIONS '+marker in first
    assert 'HG_DSH_STYLE '+marker in first
    assert any(t['function']['name']=='surface_proof' for t in main_requests[0]['tools'])
    assert (work/'plugin-proof.txt').read_text()=='HG_DSH_PLUGIN '+marker
    assert (work/'settings-proof.txt').read_text()=='HG_DSH_SETTINGS '+marker
    assert (work/'command-proof.txt').read_text()=='HG_DSH_COMMAND '+marker
    assert 'HG_DSH_CHILD_PERSONA '+marker in json.dumps(child_requests[0])
    assert (work/'profile-proof.txt').read_text()==marker
    assert 'HG_DSH_CHILD_RESULT' in json.dumps(main_requests[-1],ensure_ascii=False)
    assert (work/'hook-proof.txt').read_text()=='HG_DSH_HOOK '+marker
    assert 'HG_DSH_SKILL '+marker in json.dumps(main_requests[-1],ensure_ascii=False)
    if direct:
        assert 'HG_DSH_FINISHED' in result.stdout
        receipt=json.loads((tmp_path/'native-surfaces.json').read_text())
    else:
        assert 'HG_DSH_FINISHED' in (work/'answer.txt').read_text()
        trace=[json.loads(line) for line in (work/'trace.jsonl').read_text().splitlines()]
        receipt=next(x['candidate_surfaces'] for x in trace if 'candidate_surfaces' in x)
    assert any(x['path']=='plugins/proof.mjs' for x in receipt['files'])
    assert all(x['model']=='dsh-surface-stub' for x in requests)
    proof={'status':'verified','scope':scope,'model':'dsh-surface-stub','provider_requests':len(requests),'surfaces_sha256':receipt['sha256'],'plugin_effect_sha256':hashlib.sha256((work/'plugin-proof.txt').read_bytes()).hexdigest(),'hook_effect_sha256':hashlib.sha256((work/'hook-proof.txt').read_bytes()).hexdigest()}
    (tmp_path/'effect-proof.json').write_text(json.dumps(proof,indent=2))


def _main():
    """Generate or verify a candidate without invoking a real model API."""
    import argparse
    import sys
    parser=argparse.ArgumentParser(description=__doc__)
    action=parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--seed',type=Path)
    action.add_argument('--candidate',type=Path)
    parser.add_argument('--marker',required=True)
    parser.add_argument('--receipt',type=Path)
    parser.add_argument('--work-root',type=Path)
    parser.add_argument('--runtime-root',type=Path,default=os.environ.get('HG_TEST_DSH_ROOT'))
    parser.add_argument('--node',type=Path,default=os.environ.get('HG_TEST_DSH_NODE'))
    parser.add_argument('--direct-native',action='store_true',help='Only native-loader functional control; full adapter admission not claimed')
    parser.add_argument('--sandbox',action='store_true',help='Run the prepared adapter through the production native sandbox wrapper')
    args=parser.parse_args()
    if args.seed:
        _candidate_fixture(args.seed.resolve(),args.marker)
        print(json.dumps({'status':'seeded','candidate':str(args.seed.resolve()),'marker':args.marker}));return 0
    if not args.receipt or not args.runtime_root or not args.node:parser.error('--candidate requires --receipt, --runtime-root and --node')
    work=args.work_root or args.receipt.with_name(args.receipt.stem+'-work')
    work.mkdir(parents=True,exist_ok=False)
    os.environ.update(HG_TEST_DSH_ROOT=str(args.runtime_root.resolve()),HG_TEST_DSH_NODE=str(args.node.resolve()),HG_TEST_DSH_CANDIDATE=str(args.candidate.resolve()),HG_TEST_DSH_MARKER=args.marker)
    if args.sandbox:os.environ['HG_TEST_DSH_SANDBOX']='1'
    else:os.environ.pop('HG_TEST_DSH_SANDBOX',None)
    if args.direct_native:os.environ['HG_TEST_DSH_DIRECT']='1'
    else:os.environ.pop('HG_TEST_DSH_DIRECT',None)
    try:
        test_native_candidate_instructions_skill_plugin_style_and_hook(work)
        native=json.loads((work/'effect-proof.json').read_text())
        data={'status':'verified','marker':args.marker,'candidate':str(args.candidate.resolve()),'work':str(work.resolve()),'checks':['instruction-request','native-style-section','plugin-tool-execution','native-skill-body','native-hook-execution','native-settings-read','native-command-execution','native-in-process-subagent-persona-and-result','profile-config-effect'],'native':native}
    except BaseException as error:
        data={'status':'failed','marker':args.marker,'candidate':str(args.candidate.resolve()),'work':str(work.resolve()),'error':type(error).__name__,'detail':str(error)[-5000:]}
        args.receipt.parent.mkdir(parents=True,exist_ok=True);args.receipt.write_text(json.dumps(data,indent=2));raise
    args.receipt.parent.mkdir(parents=True,exist_ok=True);args.receipt.write_text(json.dumps(data,indent=2));print(json.dumps(data));return 0


if __name__=='__main__':
    raise SystemExit(_main())
